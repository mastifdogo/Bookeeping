// Ledger: a lightweight double-entry accounting server.
//
//   ledger                      run the HTTP server (configuration: src/config.ts)
//   ledger user add <name>      create a user (prompts for a password)
//   ledger user passwd <name>   set a new password (ends their sessions)
//   ledger user disable <name>  block logins (ends their sessions)
//   ledger user enable <name>
//   ledger user list
//   ledger update run           install a release if requested or due (root; see updater.ts)
//
// Pass --password-stdin to add/passwd to read the password from stdin.

import { fileOldHandoffs } from "./module-files.ts";
import { sweepRootSessions } from "./root.ts";
import { runBackupCommand } from "./backup.ts";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { newApp } from "./app.ts";
import { loadConfig, parseListenAddr } from "./config.ts";
import { connectDB } from "./db.ts";
import { createHandler } from "./http.ts";
import { docwikiSweep } from "./docwiki.ts";
import { log } from "./log.ts";
import { runUserCommand } from "./cli.ts";
import { installedServerVersion, installedVersion, updateDirs } from "./update.ts";
import { runUpdateCommand } from "./updater.ts";

/** Where the program lives: the bundle's directory (lib/ledger), or src/ in a checkout. */
const programDir = path.dirname(fileURLToPath(import.meta.url));

/** The built frontend: "web" next to the server bundle, or frontend/build in a checkout. */
function defaultWebDir(): string {
	return path.basename(programDir) === "src" ? path.join(programDir, "..", "..", "frontend", "build") : path.join(programDir, "web");
}

async function serve(): Promise<void> {
	const cfg = loadConfig(defaultWebDir());
	const db = await connectDB(cfg);

	try {
		mkdirSync(cfg.csvDir, { recursive: true, mode: 0o750 });
	} catch (err) {
		log.warn("CSV directory is not available; exports will fail", { dir: cfg.csvDir, err: (err as Error).message });
	}

	const app = newApp(db, { ...cfg, version: installedVersion(programDir), programDir });
	await app.modules.loadAll(app);
	// Files handed between modules before 0.27.0 move into Documents; not awaited, the server starts meanwhile.
	void fileOldHandoffs(app);
	try {
		const r = await db.query<{ n: bigint }>(`SELECT count(*) AS n FROM users WHERE is_active`);
		if (r.rows[0]!.n === 0n) log.warn("no active users: create one with `ledger user add <name>` to log in");
	} catch {
		// reported by /health and on first use
	}

	const server = createServer(
		{
			headersTimeout: 10_000,
			requestTimeout: 30_000, // whole request, including an upload body
			keepAliveTimeout: 120_000,
		},
		createHandler(app),
	);
	const { host, port } = parseListenAddr(cfg.httpAddr);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen({ host, port }, () => {
			server.off("error", reject);
			resolve();
		});
	});
	log.info("listening", { addr: cfg.httpAddr, csv_dir: cfg.csvDir });

	// Root sessions that ended without leaving root mode (a login that timed out): reversed if they left the books broken.
	const sweep = () => sweepRootSessions(app).catch((err: Error) => log.warn("root: checking abandoned root sessions failed", { err: err.message }));
	void sweep();
	setInterval(sweep, 10 * 60_000).unref();

	// Documents copied to DocWiki (Settings → DocWiki), when it is set up to copy them automatically.
	const docwiki = () => docwikiSweep(app).catch((err: Error) => log.warn("docwiki: copying documents failed", { err: err.message }));
	setTimeout(docwiki, 60_000).unref();
	setInterval(docwiki, 10 * 60_000).unref();

	let stopping = false;
	const shutdown = () => {
		if (stopping) return;
		stopping = true;
		log.info("shutting down");
		const force = setTimeout(() => server.closeAllConnections(), 15_000);
		force.unref();
		server.close(() => {
			clearTimeout(force);
			void db.end().finally(() => process.exit(0));
		});
		server.closeIdleConnections();
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
	// A promise nobody awaited that fails (a module's timer, say) would otherwise stop the whole
	// server. It is a bug in whatever dropped it, and is logged as one; the books stay up.
	process.on("unhandledRejection", (reason) => {
		log.error("unhandled rejection (a promise failed with nothing waiting for it)", { err: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason) });
	});
}

async function main(): Promise<void> {
	const major = Number(process.versions.node.split(".")[0]);
	if (major < 22) {
		process.stderr.write(`ledger needs Node.js 22 or newer (this is ${process.version})\n`);
		process.exit(1);
	}
	process.title = "ledger";
	const [, , command, ...args] = process.argv;
	if (command === "update") {
		try {
			await runUpdateCommand(args, installedVersion(programDir), updateDirs(), installedServerVersion(programDir));
		} catch (err) {
			process.stderr.write(`error: ${(err as Error).message}\n`);
			process.exitCode = 1;
		}
		return;
	}
	if (command === "backup") {
		try {
			await runBackupCommand(args);
		} catch (err) {
			process.stderr.write(`error: ${(err as Error).message}\n`);
			process.exitCode = 1;
		}
		return;
	}
	if (command === "user") {
		try {
			await runUserCommand(args);
		} catch (err) {
			process.stderr.write(`error: ${(err as Error).message}\n`);
			process.exitCode = 1;
		}
		return;
	}
	try {
		await serve();
	} catch (err) {
		log.error("fatal", { err: (err as Error).message });
		process.exit(1);
	}
}

void main();
