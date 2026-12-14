import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile, access } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import {
	DEFAULT_SCHEDULE,
	dueSlot,
	isNewer,
	lastScheduledTime,
	nextScheduledTime,
	githubTokenPending,
	readStatus,
	requestGithubToken,
	requestRunNow,
	validateSchedule,
	writeSchedule,
	type UpdateSchedule,
} from "../src/update.ts";
import { runUpdater, takeGithubToken, webOps, type SystemOps } from "../src/updater.ts";
import { installedServerVersion, installedVersion } from "../src/update.ts";
import { chooseUpdateRepo } from "../src/updater.ts";
import { fakeGitHub } from "./fake-github.ts";

const sched = (over: Partial<UpdateSchedule> = {}): UpdateSchedule => ({ ...DEFAULT_SCHEDULE, enabled: true, ...over });

test("validateSchedule", () => {
	assert.deepEqual(validateSchedule({ enabled: true, days: [3, 1], time: "23:59", timezone: "America/Winnipeg", reboot: "after_update" }), {
		enabled: true,
		days: [1, 3],
		time: "23:59",
		timezone: "America/Winnipeg",
		reboot: "after_update",
		on_startup: false,
	});
	assert.equal(validateSchedule({ ...DEFAULT_SCHEDULE, on_startup: true }).on_startup, true);
	for (const bad of [
		{ ...DEFAULT_SCHEDULE, days: [] },
		{ ...DEFAULT_SCHEDULE, on_startup: "yes" },
		{ ...DEFAULT_SCHEDULE, days: [7] },
		{ ...DEFAULT_SCHEDULE, days: [1, 1] },
		{ ...DEFAULT_SCHEDULE, days: [1.5] },
		{ ...DEFAULT_SCHEDULE, time: "24:00" },
		{ ...DEFAULT_SCHEDULE, time: "3:30" },
		{ ...DEFAULT_SCHEDULE, timezone: "Mars/Olympus" },
		{ ...DEFAULT_SCHEDULE, timezone: "../../etc" },
		{ ...DEFAULT_SCHEDULE, reboot: "sometimes" },
		{ ...DEFAULT_SCHEDULE, enabled: "yes" },
		{ ...DEFAULT_SCHEDULE, extra: 1 },
		null,
	]) {
		assert.throws(() => validateSchedule(bad), Error, JSON.stringify(bad));
	}
});

test("isNewer", () => {
	assert.equal(isNewer("v0.6.0", "v0.5.9"), true);
	assert.equal(isNewer("v0.10.0", "v0.9.0"), true);
	assert.equal(isNewer("v0.6.0", "v0.6.0"), false);
	assert.equal(isNewer("v0.5.0", "v0.6.0"), false);
	assert.equal(isNewer("v0.6.0", "v0.6.0-rc.1"), true);
	assert.equal(isNewer("v0.6.0-rc.1", "v0.6.0"), false);
	assert.equal(isNewer("v0.6.0", "dev"), true); // unknown installed version
	assert.equal(isNewer("v0.6.0", "v0.5.0-3-gabc123"), true);
	assert.equal(isNewer("garbage", "v0.1.0"), false);
});

test("schedule slots honour the time zone and DST", () => {
	// Chicago is UTC-5 in summer (CDT) and UTC-6 in winter (CST). (Not Winnipeg:
	// time zone data from 2026 keeps Manitoba on CDT all year.)
	const s = sched({ days: [0], time: "03:30", timezone: "America/Chicago" }); // Sundays 03:30
	// Saturday 2026-10-24 12:00 UTC -> previous slot Sunday 2026-10-18 03:30 CDT = 08:30 UTC.
	assert.equal(new Date(lastScheduledTime(s, Date.parse("2026-10-24T12:00:00Z"))!).toISOString(), "2026-10-18T08:30:00.000Z");
	assert.equal(new Date(nextScheduledTime(s, Date.parse("2026-10-24T12:00:00Z"))!).toISOString(), "2026-10-25T08:30:00.000Z");
	// After DST ends (2026-11-01), 03:30 CST = 09:30 UTC.
	assert.equal(new Date(nextScheduledTime(s, Date.parse("2026-11-03T00:00:00Z"))!).toISOString(), "2026-11-08T09:30:00.000Z");
	assert.equal(nextScheduledTime({ ...s, enabled: false }, Date.now()), null);
});

test("Manitoba stays on UTC-5 all year (tzdata 2026e)", (t) => {
	// Ledger ships its own Node.js runtime; its time zone data must include
	// Manitoba's 2026 move to permanent UTC-5 (and northwestern Ontario's).
	if ((process.versions.tz ?? "") < "2026e") return t.skip(`this Node.js has tzdata ${process.versions.tz}`);
	for (const timezone of ["America/Winnipeg", "America/Rainy_River"]) {
		const s = sched({ days: [0], time: "03:30", timezone });
		// Sunday 2026-12-06 03:30 is UTC-5, not CST (UTC-6).
		assert.equal(new Date(nextScheduledTime(s, Date.parse("2026-12-01T00:00:00Z"))!).toISOString(), "2026-12-06T08:30:00.000Z", timezone);
	}
});

test("dueSlot runs each slot once, within the catch-up window", () => {
	const s = sched({ days: [0, 1, 2, 3, 4, 5, 6], time: "03:00", timezone: "UTC" });
	const slot = Date.parse("2026-10-24T03:00:00Z");
	assert.equal(dueSlot(s, slot - 60_000, null), null); // yesterday's slot is past the catch-up window
	assert.equal(dueSlot(s, slot + 60_000, null), slot);
	assert.equal(dueSlot(s, slot + 60_000, new Date(slot).toISOString()), null); // already ran
	assert.equal(dueSlot(s, slot + 5 * 3600_000, "2026-10-23T03:00:00.000Z"), slot); // late but in the window
	assert.equal(dueSlot(s, slot + 7 * 3600_000, "2026-10-23T03:00:00.000Z"), null); // missed: wait for the next one
	assert.equal(dueSlot({ ...s, enabled: false }, slot + 60_000, null), null);
});

// ---------------------------------------------------------------------------
// The updater against a fake GitHub
// ---------------------------------------------------------------------------

interface Fake {
	dirs: { config: string; status: string };
	cacheDir: string;
	apiBase: string;
	calls: string[];
	sys: SystemOps;
	/** `server`: the release also has its pages alone and an UPDATE.json saying they go with that server. */
	setLatest(tag: string, opts?: { corrupt?: boolean; server?: string; corruptWeb?: boolean }): Promise<void>;
	healthy: boolean;
	webHealthy: boolean;
	/** Like a private repository: nothing without the token GOOD_TOKEN, assets only through the API. */
	private: boolean;
	/** Requests that carried a token to the signed download address. */
	leaks: string[];
}

const GOOD_TOKEN = "github_pat_" + "a".repeat(40);

async function fakeWorld(t: import("node:test").TestContext): Promise<Fake> {
	const root = await mkdtemp(path.join(tmpdir(), "ledger-update-"));
	const dirs = { config: path.join(root, "config"), status: path.join(root, "status") };
	const cacheDir = path.join(root, "cache");
	const assets = path.join(root, "assets");
	for (const d of [dirs.config, dirs.status, cacheDir, assets]) await mkdir(d, { recursive: true });
	let release: object = {};
	const server: Server = createServer(async (req, res) => {
		const auth = req.headers.authorization ?? "";
		if (fake.private && req.url?.startsWith("/repos/") && auth !== `Bearer ${GOOD_TOKEN}`) {
			res.writeHead(auth ? 401 : 404).end();
			return;
		}
		if (req.url?.startsWith("/repos/o/r/releases/assets/")) {
			// GitHub answers with a redirect to a signed address on another host.
			if (req.headers.accept !== "application/octet-stream") return void res.writeHead(415).end();
			res.writeHead(302, { Location: `/signed/${path.basename(req.url)}` }).end();
			return;
		}
		if (req.url?.startsWith("/signed/")) {
			if (auth) fake.leaks.push(req.url);
		} else if (fake.private && req.url !== "/repos/o/r/releases/latest") {
			res.writeHead(404).end();
			return;
		}
		if (req.url === "/repos/o/r/releases/latest") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(release));
			return;
		}
		const file = path.join(assets, path.basename(req.url ?? ""));
		try {
			res.writeHead(200);
			res.end(await readFile(file));
		} catch {
			res.writeHead(404).end();
		}
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	t.after(async () => {
		await new Promise((r) => server.close(r));
		await rm(root, { recursive: true, force: true });
	});

	const fake: Fake = {
		dirs,
		cacheDir,
		apiBase: base,
		calls: [],
		healthy: true,
		webHealthy: true,
		private: false,
		leaks: [],
		sys: {
			installWeb: async (dir, version) => {
				await access(path.join(dir, "web", "200.html"));
				fake.calls.push(`installWeb ${path.basename(dir)} ${version}`);
			},
			webHealthy: async () => (fake.calls.push("webHealth"), fake.webHealthy),
			rollbackWeb: async (version) => void fake.calls.push(`rollbackWeb ${version}`),
			backup: async () => void fake.calls.push("backup"),
			snapshot: async () => void fake.calls.push("snapshot"),
			install: async (dir) => {
				await access(path.join(dir, "deploy", "install.sh"));
				fake.calls.push("install " + path.basename(dir));
			},
			restart: async () => void fake.calls.push("restart"),
			healthy: async () => (fake.calls.push("health"), fake.healthy),
			rollback: async () => void fake.calls.push("rollback"),
			reboot: async () => void fake.calls.push("reboot"),
		},
		async setLatest(tag, opts = {}) {
			const name = `ledger-${tag}-linux-amd64`;
			const stage = path.join(root, "stage", name);
			for (const d of ["bin", "lib/ledger", "deploy"]) await mkdir(path.join(stage, d), { recursive: true });
			for (const f of ["bin/ledger", "lib/ledger/ledger.mjs", "lib/ledger/node", "deploy/install.sh"]) await writeFile(path.join(stage, f), "x");
			execFileSync("tar", ["-czf", path.join(assets, `${name}.tar.gz`), "-C", path.join(root, "stage"), name]);
			const sum = createHash("sha256").update(await readFile(path.join(assets, `${name}.tar.gz`))).digest("hex");
			let sums = `${opts.corrupt ? "0".repeat(64) : sum}  ${name}.tar.gz\n`;
			const more: { name: string; browser_download_url: string; url?: string }[] = [];
			if (opts.server) {
				const web = `ledger-web-${tag}`;
				await mkdir(path.join(root, "stage", web, "web", "_app"), { recursive: true });
				await writeFile(path.join(root, "stage", web, "web", "200.html"), "<html>");
				await writeFile(path.join(root, "stage", web, "VERSION"), tag + "\n");
				execFileSync("tar", ["-czf", path.join(assets, `${web}.tar.gz`), "-C", path.join(root, "stage"), web]);
				const webSum = createHash("sha256").update(await readFile(path.join(assets, `${web}.tar.gz`))).digest("hex");
				sums += `${opts.corruptWeb ? "0".repeat(64) : webSum}  ${web}.tar.gz\n`;
				await writeFile(path.join(assets, "UPDATE.json"), JSON.stringify({ version: tag, server: opts.server, web: `${web}.tar.gz` }));
				more.push({ name: `${web}.tar.gz`, browser_download_url: `${base}/${web}.tar.gz` }, { name: "UPDATE.json", browser_download_url: `${base}/UPDATE.json` });
				for (const m of more) m.url = `${base}/repos/o/r/releases/assets/${m.name}`;
			}
			await writeFile(path.join(assets, "SHA256SUMS"), sums);
			release = {
				tag_name: tag,
				assets: [
					{ name: `${name}.tar.gz`, browser_download_url: `${base}/${name}.tar.gz`, url: `${base}/repos/o/r/releases/assets/${name}.tar.gz` },
					{ name: "SHA256SUMS", browser_download_url: `${base}/SHA256SUMS`, url: `${base}/repos/o/r/releases/assets/SHA256SUMS` },
					...more,
				],
			};
		},
	};
	return fake;
}

const opts = (f: Fake, currentVersion: string, now: number) => ({
	dirs: f.dirs,
	cacheDir: f.cacheDir,
	repo: "o/r",
	apiBase: f.apiBase,
	arch: "amd64",
	currentVersion,
	now: () => now,
	sys: f.sys,
});

test("updater: nothing due, nothing done", async (t) => {
	const f = await fakeWorld(t);
	await f.setLatest("v0.7.0");
	const out = await runUpdater(opts(f, "v0.6.0", Date.now()));
	assert.equal(out.ran, false);
	assert.deepEqual(f.calls, []);
	assert.equal(await readStatus(f.dirs), null);
});

test("updater: scheduled run installs, then reboots", async (t) => {
	const f = await fakeWorld(t);
	await f.setLatest("v0.7.0");
	const s = sched({ days: [0, 1, 2, 3, 4, 5, 6], time: "03:00", timezone: "UTC", reboot: "always" });
	await writeSchedule(f.dirs, s);
	const now = Date.parse("2026-10-24T03:02:00Z");
	const out = await runUpdater(opts(f, "v0.6.0", now));
	assert.deepEqual(out, { ran: true, installed: "v0.7.0", rebooted: true });
	assert.deepEqual(f.calls, ["backup", "snapshot", "install ledger-v0.7.0-linux-amd64", "restart", "health", "reboot"]);
	const st = (await readStatus(f.dirs))!;
	assert.equal(st.state, "ok");
	assert.equal(st.installed_version, "v0.7.0");
	// status.json takes the status directory's group, so the app can read it.
	assert.equal((await stat(path.join(f.dirs.status, "status.json"))).gid, (await stat(f.dirs.status)).gid);
	assert.equal(st.last_scheduled_for, "2026-10-24T03:00:00.000Z");
	// The same slot does not run twice.
	f.calls.length = 0;
	assert.equal((await runUpdater(opts(f, "v0.7.0", now + 5 * 60_000))).ran, false);
});

test("updater: up to date; reboot policy decides", async (t) => {
	const f = await fakeWorld(t);
	await f.setLatest("v0.6.0");
	const s = sched({ days: [6], time: "03:00", timezone: "UTC", reboot: "after_update" });
	await writeSchedule(f.dirs, s);
	let out = await runUpdater(opts(f, "v0.6.0", Date.parse("2026-10-24T03:01:00Z"))); // a Saturday
	assert.deepEqual(out, { ran: true, installed: null, rebooted: false });
	assert.match((await readStatus(f.dirs))!.message, /Up to date/);

	await writeSchedule(f.dirs, { ...s, reboot: "always" });
	out = await runUpdater(opts(f, "v0.6.0", Date.parse("2026-10-31T03:01:00Z")));
	assert.deepEqual(out, { ran: true, installed: null, rebooted: true });

	// A manual check does not reboot when nothing was installed, even with "always".
	f.calls.length = 0;
	await writeFile(path.join(f.dirs.config, "run-now"), "x");
	out = await runUpdater(opts(f, "v0.6.0", Date.parse("2026-11-01T12:00:00Z")));
	assert.deepEqual(out, { ran: true, installed: null, rebooted: false });
	await assert.rejects(access(path.join(f.dirs.config, "run-now")), Error, "request file removed");
	assert.equal((await readStatus(f.dirs))!.trigger, "manual");
});

test("updater: checks once after the container starts, when asked to", async (t) => {
	const f = await fakeWorld(t);
	await f.setLatest("v0.7.0");
	const marker = path.join(f.cacheDir, "run", "booted");
	const at = Date.parse("2026-11-11T12:00:00Z"); // no slot due
	// Off: the first run after boot only notes the boot.
	await writeSchedule(f.dirs, sched({ enabled: false, on_startup: false }));
	let out = await runUpdater({ ...opts(f, "v0.6.0", at), bootMarker: marker });
	assert.equal(out.ran, false);
	await access(marker);
	// On, but not the first run since the start: nothing.
	await writeSchedule(f.dirs, sched({ enabled: false, on_startup: true, reboot: "always" }));
	assert.equal((await runUpdater({ ...opts(f, "v0.6.0", at), bootMarker: marker })).ran, false);
	// A new boot (/run emptied): checks and installs.
	await rm(marker);
	out = await runUpdater({ ...opts(f, "v0.6.0", at), bootMarker: marker });
	assert.deepEqual(out, { ran: true, installed: "v0.7.0", rebooted: true }); // "always" finishes an install with a reboot
	assert.equal((await readStatus(f.dirs))!.trigger, "startup");
	// After that reboot, nothing new: no reboot loop.
	await rm(marker);
	f.calls.length = 0;
	out = await runUpdater({ ...opts(f, "v0.7.0", at), bootMarker: marker });
	assert.deepEqual(out, { ran: true, installed: null, rebooted: false });
	assert.ok(!f.calls.includes("reboot"));
	assert.equal((await runUpdater({ ...opts(f, "v0.7.0", at), bootMarker: marker })).ran, false);
});

test("updater: Reboot now reboots, after any other request", async (t) => {
	const f = await fakeWorld(t);
	await f.setLatest("v0.7.0");
	await writeSchedule(f.dirs, sched({ enabled: false, reboot: "never" }));
	await writeFile(path.join(f.dirs.config, "reboot-now"), "x");
	let out = await runUpdater(opts(f, "v0.7.0", Date.now()));
	assert.deepEqual(out, { ran: false, installed: null, rebooted: true });
	assert.deepEqual(f.calls, ["reboot"]);
	await assert.rejects(access(path.join(f.dirs.config, "reboot-now")), Error, "request file removed");
	assert.equal(await readStatus(f.dirs), null, "the update status is left alone");

	// Once: the next run does nothing.
	f.calls.length = 0;
	out = await runUpdater(opts(f, "v0.7.0", Date.now()));
	assert.deepEqual(out, { ran: false, installed: null, rebooted: false });

	// With a check waiting: install first, then reboot even with "never".
	await writeFile(path.join(f.dirs.config, "run-now"), "x");
	await writeFile(path.join(f.dirs.config, "reboot-now"), "x");
	out = await runUpdater(opts(f, "v0.6.0", Date.now()));
	assert.deepEqual(out, { ran: true, installed: "v0.7.0", rebooted: true });
	assert.deepEqual(f.calls, ["backup", "snapshot", "install ledger-v0.7.0-linux-amd64", "restart", "health", "reboot"]);
	assert.match((await readStatus(f.dirs))!.message, /Rebooting the container/);

	// A failed update still reboots when asked.
	f.calls.length = 0;
	await f.setLatest("v0.8.0", { corrupt: true });
	await writeFile(path.join(f.dirs.config, "run-now"), "x");
	await writeFile(path.join(f.dirs.config, "reboot-now"), "x");
	out = await runUpdater(opts(f, "v0.7.0", Date.now()));
	assert.deepEqual(out, { ran: true, installed: null, rebooted: true });
	assert.deepEqual(f.calls, ["reboot"]);
});

test("updater: a release that only changes the pages replaces just the pages, with no backup, restart or reboot", async (t) => {
	const f = await fakeWorld(t);
	await f.setLatest("v0.7.2", { server: "v0.7.0" });
	await writeSchedule(f.dirs, sched({ days: [0, 1, 2, 3, 4, 5, 6], time: "03:00", timezone: "UTC", reboot: "after_update" }));
	const now = Date.parse("2026-10-24T03:02:00Z");
	// Installed: the pages of v0.7.1 on the server of v0.7.0, which is the server v0.7.2 goes with.
	const out = await runUpdater({ ...opts(f, "v0.7.1", now), serverVersion: "v0.7.0" });
	assert.deepEqual(out, { ran: true, installed: "v0.7.2", rebooted: false });
	assert.deepEqual(f.calls, ["installWeb ledger-web-v0.7.2 v0.7.2", "webHealth"]);
	const st = (await readStatus(f.dirs))!;
	assert.deepEqual([st.state, st.installed_version], ["ok", "v0.7.2"]);
	assert.match(st.message, /only the pages changed, so nothing was restarted/);

	// Another server than the one installed, or an install that doesn't say which server it has: the full update.
	for (const serverVersion of ["v0.6.0", undefined]) {
		f.calls.length = 0;
		await rm(path.join(f.dirs.status, "status.json"), { force: true });
		await writeFile(path.join(f.dirs.config, "run-now"), "");
		await runUpdater({ ...opts(f, "v0.6.0", now), serverVersion });
		assert.deepEqual(f.calls, ["backup", "snapshot", "install ledger-v0.7.2-linux-amd64", "restart", "health", "reboot"]);
	}

	// Pages that can't be served are put back, and nothing else was touched.
	f.calls.length = 0;
	f.webHealthy = false;
	await writeFile(path.join(f.dirs.config, "run-now"), "");
	const bad = await runUpdater({ ...opts(f, "v0.7.1", now), serverVersion: "v0.7.0" });
	assert.equal(bad.installed, null);
	assert.deepEqual(f.calls, ["installWeb ledger-web-v0.7.2 v0.7.2", "webHealth", "rollbackWeb v0.7.1"]);
	assert.match((await readStatus(f.dirs))!.message, /could not be served; put back v0.7.1/);

	// A bad checksum on the pages installs nothing.
	f.calls.length = 0;
	f.webHealthy = true;
	await f.setLatest("v0.7.2", { server: "v0.7.0", corruptWeb: true });
	await writeFile(path.join(f.dirs.config, "run-now"), "");
	await runUpdater({ ...opts(f, "v0.7.1", now), serverVersion: "v0.7.0" });
	assert.deepEqual(f.calls, []);
	assert.match((await readStatus(f.dirs))!.message, /checksum mismatch for ledger-web-v0.7.2.tar.gz/);
});

test("updater: bad checksum installs nothing", async (t) => {
	const f = await fakeWorld(t);
	await f.setLatest("v0.7.0", { corrupt: true });
	await writeFile(path.join(f.dirs.config, "run-now"), "x");
	const out = await runUpdater(opts(f, "v0.6.0", Date.now()));
	assert.deepEqual(out, { ran: true, installed: null, rebooted: false });
	assert.deepEqual(f.calls, []);
	const st = (await readStatus(f.dirs))!;
	assert.equal(st.state, "error");
	assert.match(st.message, /checksum mismatch/);
});

test("updater: a release that fails its health check is rolled back", async (t) => {
	const f = await fakeWorld(t);
	await f.setLatest("v0.7.0");
	f.healthy = false;
	await writeFile(path.join(f.dirs.config, "run-now"), "x");
	const out = await runUpdater(opts(f, "v0.6.0", Date.now()));
	assert.deepEqual(out, { ran: true, installed: null, rebooted: false });
	assert.deepEqual(f.calls, ["backup", "snapshot", "install ledger-v0.7.0-linux-amd64", "restart", "health", "rollback", "restart"]);
	assert.match((await readStatus(f.dirs))!.message, /did not start correctly; restored v0.6.0/);
});

test("updater: an invalid schedule file is ignored", async (t) => {
	const f = await fakeWorld(t);
	await f.setLatest("v0.7.0");
	await writeFile(path.join(f.dirs.config, "schedule.json"), '{"enabled":true,"days":[0,1,2,3,4,5,6],"time":"03:00","timezone":"$(reboot)","reboot":"always"}');
	const out = await runUpdater(opts(f, "v0.6.0", Date.parse("2026-10-24T03:01:00Z")));
	assert.equal(out.ran, false);
});

test("updater: posts the outcome to the dashboard", async (t) => {
	const f = await fakeWorld(t);
	const notices: { title: string; level: string }[] = [];
	const notify = async (n: { title: string; level: string }) => {
		notices.push({ title: n.title, level: n.level });
	};
	await f.setLatest("v0.7.0");
	await writeFile(path.join(f.dirs.config, "run-now"), "x");
	await runUpdater({ ...opts(f, "v0.6.0", Date.now()), notify });
	assert.deepEqual(notices, [{ title: "Ledger updated to v0.7.0", level: "success" }]);

	// Up to date: nothing to say. A failure is posted; a failing notify is ignored.
	notices.length = 0;
	await writeFile(path.join(f.dirs.config, "run-now"), "x");
	await runUpdater({ ...opts(f, "v0.7.0", Date.now()), notify });
	assert.deepEqual(notices, []);
	await f.setLatest("v0.8.0", { corrupt: true });
	await writeFile(path.join(f.dirs.config, "run-now"), "x");
	await runUpdater({ ...opts(f, "v0.7.0", Date.now()), notify });
	assert.deepEqual(notices, [{ title: "Update failed", level: "danger" }]);
	await writeFile(path.join(f.dirs.config, "run-now"), "x");
	const out = await runUpdater({ ...opts(f, "v0.7.0", Date.now()), notify: () => Promise.reject(new Error("no db")) });
	assert.equal(out.ran, true);
});

test("updates follow a renamed repository, never a different one", async (t) => {
	const gh = await fakeGitHub(t);
	gh.repo("me/ledger");
	gh.repo("someone/else");
	gh.rename("me/ledger", "me/bookkeeping");
	assert.equal(await chooseUpdateRepo("me/ledger", null, gh.base), "me/ledger");
	assert.equal(await chooseUpdateRepo("me/ledger", "me/bookkeeping", gh.base), "me/bookkeeping");
	assert.equal(await chooseUpdateRepo("me/ledger", "someone/else", gh.base), "me/ledger"); // a different repository: ignored
	assert.equal(await chooseUpdateRepo("me/ledger", "nobody/missing", gh.base), "me/ledger"); // can't check: ignored
});

test("the PostgreSQL upgrade: after a backup, once per Ledger version, recorded and reported", async (t) => {
	const { maybeUpgradePostgres, PG_UPGRADE_FILE } = await import("../src/updater.ts");
	const dir = await mkdtemp(path.join(tmpdir(), "ledger-pg-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const script = path.join(dir, "pg-upgrade.sh");
	await writeFile(script, "#!/bin/sh\n");
	const calls: string[] = [];
	const notices: string[] = [];
	const make = (check: number, run: { code: number; out: string }, backupFails = false) => ({
		script,
		statusDir: dir,
		currentVersion: "0.17.0",
		backup: async () => {
			calls.push("backup");
			if (backupFails) throw new Error("the database backup failed");
		},
		exec: async (_s: string, args: string[]) => {
			calls.push(args[0] ?? "upgrade");
			return args[0] === "--check" ? { code: check, out: "" } : run;
		},
		notify: async (n: { title: string }) => void notices.push(n.title),
	});
	const record = async () => JSON.parse(await readFile(path.join(dir, PG_UPGRADE_FILE), "utf8"));

	// Already on the right version: nothing happens, not even a backup.
	assert.equal(await maybeUpgradePostgres(make(0, { code: 0, out: "" })), "none");
	assert.deepEqual(calls, ["--check"]);
	// No script installed (an old layout): nothing.
	assert.equal(await maybeUpgradePostgres({ ...make(10, { code: 0, out: "" }), script: path.join(dir, "missing.sh") }), "none");

	// The backup fails: the upgrade doesn't start, and isn't retried by this version.
	calls.length = 0;
	assert.equal(await maybeUpgradePostgres(make(10, { code: 0, out: "" }, true)), "failed");
	assert.deepEqual(calls, ["--check", "backup"]);
	assert.match((await record()).message, /not upgraded: the database backup failed/);
	assert.deepEqual(notices, ["The database upgrade to PostgreSQL 18 did not go through"]);
	calls.length = 0;
	assert.equal(await maybeUpgradePostgres(make(10, { code: 0, out: "" })), "skipped");
	assert.deepEqual(calls, ["--check"]);
	// A newer Ledger tries again; so does the manual command.
	assert.equal(await maybeUpgradePostgres({ ...make(10, { code: 1, out: "pg-upgrade: not enough free disk space\n" }), currentVersion: "0.17.1" }), "failed");
	assert.equal((await record()).message, "not enough free disk space");
	calls.length = 0;
	notices.length = 0;
	assert.equal(await maybeUpgradePostgres({ ...make(10, { code: 0, out: "pg-upgrade: done: Ledger now runs on PostgreSQL 18.\n" }), currentVersion: "0.17.1", force: true }), "done");
	assert.deepEqual(calls, ["--check", "backup", "upgrade"]);
	assert.deepEqual([(await record()).ok, (await record()).ledger_version], [true, "0.17.1"]);
	assert.deepEqual(notices, ["Database upgraded to PostgreSQL 18"]);

	// Turned off in ledger.env.
	process.env.LEDGER_PG_UPGRADE = "off";
	t.after(() => delete process.env.LEDGER_PG_UPGRADE);
	calls.length = 0;
	assert.equal(await maybeUpgradePostgres(make(10, { code: 0, out: "" })), "none");
	assert.deepEqual(calls, []);
});

test("the pages are replaced on disk and can be put back; the server version stays", async (t) => {
	const root = await mkdtemp(path.join(tmpdir(), "ledger-web-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const lib = path.join(root, "lib");
	await mkdir(path.join(lib, "web", "_app"), { recursive: true });
	await writeFile(path.join(lib, "web", "200.html"), "old");
	await writeFile(path.join(lib, "VERSION"), "v0.7.0\n");
	// An install from before releases said which server they have: the server is the installed version.
	assert.equal(installedServerVersion(lib), "v0.7.0");
	await writeFile(path.join(lib, "SERVER_VERSION"), "v0.7.0\n");
	const rel = path.join(root, "ledger-web-v0.7.1");
	await mkdir(path.join(rel, "web", "_app"), { recursive: true });
	await writeFile(path.join(rel, "web", "200.html"), "new");
	await writeFile(path.join(rel, "web", "_app", "a.js"), "js");

	const ops = webOps(lib);
	await ops.installWeb(rel, "v0.7.1");
	assert.deepEqual([await readFile(path.join(lib, "web", "200.html"), "utf8"), await readFile(path.join(lib, "web.previous", "200.html"), "utf8")], ["new", "old"]);
	assert.deepEqual([installedVersion(lib), installedServerVersion(lib)], ["v0.7.1", "v0.7.0"]);
	await access(path.join(lib, "web", "_app", "a.js"));

	await ops.rollbackWeb("v0.7.0");
	assert.equal(await readFile(path.join(lib, "web", "200.html"), "utf8"), "old");
	assert.equal(installedVersion(lib), "v0.7.0");
	// Nothing left to put back a second time.
	await assert.rejects(ops.rollbackWeb("v0.7.0"));
});

// ---------------------------------------------------------------------------
// A private repository: the token from the Updates page
// ---------------------------------------------------------------------------

async function withTokenFile(t: import("node:test").TestContext, apiBase: string): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), "ledger-token-"));
	const file = path.join(dir, "etc", "github-token");
	const before = { file: process.env.LEDGER_GITHUB_TOKEN_FILE, api: process.env.LEDGER_UPDATE_API, env: process.env.LEDGER_GITHUB_TOKEN };
	process.env.LEDGER_GITHUB_TOKEN_FILE = file;
	process.env.LEDGER_UPDATE_API = apiBase;
	delete process.env.LEDGER_GITHUB_TOKEN;
	t.after(async () => {
		for (const [k, v] of [["LEDGER_GITHUB_TOKEN_FILE", before.file], ["LEDGER_UPDATE_API", before.api], ["LEDGER_GITHUB_TOKEN", before.env]] as const) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		await rm(dir, { recursive: true, force: true });
	});
	return file;
}

test("updater: a private repository asks for a token, then installs with the one saved on the page", async (t) => {
	const f = await fakeWorld(t);
	const tokenFile = await withTokenFile(t, f.apiBase);
	f.private = true;
	await f.setLatest("v0.7.0", { server: "v0.6.0" });

	await requestRunNow(f.dirs);
	await runUpdater(opts(f, "v0.6.0", Date.now()));
	let st = (await readStatus(f.dirs))!;
	assert.equal(st.state, "error");
	assert.match(st.message, /private: save a read-only GitHub token on the Updates page/);
	assert.equal(st.github_token, "none");

	await requestGithubToken(f.dirs, GOOD_TOKEN);
	assert.equal(await githubTokenPending(f.dirs), true);
	assert.equal((await stat(path.join(f.dirs.config, "github-token"))).mode & 0o777, 0o600);
	const out = await runUpdater(opts(f, "v0.6.0", Date.now()));
	assert.equal(out.installed, "v0.7.0");
	assert.equal(await githubTokenPending(f.dirs), false);
	assert.equal((await readFile(tokenFile, "utf8")).trim(), GOOD_TOKEN);
	assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
	st = (await readStatus(f.dirs))!;
	assert.equal(st.github_token, "saved");
	assert.match(st.message, /^GitHub token saved\. Installed v0\.7\.0/);
	assert.doesNotMatch(await readFile(path.join(f.dirs.status, "status.json"), "utf8"), new RegExp(GOOD_TOKEN));
	// The token went to the API only, never to the signed download address it redirects to.
	assert.deepEqual(f.leaks, []);

	await requestGithubToken(f.dirs, "clear");
	await runUpdater(opts(f, "v0.7.0", Date.now()));
	await assert.rejects(stat(tokenFile));
	st = (await readStatus(f.dirs))!;
	assert.equal(st.github_token, "none");
	assert.match(st.message, /^GitHub token removed\./);
});

test("updater: a refused token says so; something that isn't a token, or a link, is not kept", async (t) => {
	const f = await fakeWorld(t);
	const tokenFile = await withTokenFile(t, f.apiBase);
	f.private = true;
	await f.setLatest("v0.7.0");

	await requestGithubToken(f.dirs, "ghp_" + "b".repeat(36));
	await runUpdater(opts(f, "v0.6.0", Date.now()));
	assert.match((await readStatus(f.dirs))!.message, /refused the saved GitHub token/);

	for (const junk of ["not a token", "short", "github_pat_aaaaaaaaaaaaaaaaaaaaaaaa;id"]) {
		await rm(tokenFile, { force: true });
		await requestGithubToken(f.dirs, junk);
		await runUpdater(opts(f, "v0.6.0", Date.now()));
		await assert.rejects(stat(tokenFile));
		assert.match((await readStatus(f.dirs))!.message, /was not saved/);
	}

	const secret = path.join(f.cacheDir, "secret");
	await writeFile(secret, GOOD_TOKEN + "\n");
	await symlink(secret, path.join(f.dirs.config, "github-token"));
	assert.equal(await takeGithubToken(f.dirs, tokenFile), "That GitHub token was not saved: it doesn't look like one. ");
	await assert.rejects(stat(tokenFile));
	assert.equal(await githubTokenPending(f.dirs), false);
});
