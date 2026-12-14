// HTTPS. In a container Ledger listens on 127.0.0.1 only, and Caddy answers
// on ports 80 and 443 in front of it (deploy/ledger-tls, docs/DEPLOYMENT.md,
// "HTTPS"). Caddy's certificates come from a certificate authority made in
// the container at first boot; its public root is copied to
// /etc/caddy/ledger/root.crt, which is what devices trust. Ledger only reads
// it, to show its fingerprint on the Updates page.

import { readFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import type { IncomingMessage } from "node:http";

const ROOT_FILE = process.env.LEDGER_TLS_ROOT || "/etc/caddy/ledger/root.crt";
const ENV_FILE = process.env.LEDGER_ENV_FILE || "/etc/ledger/ledger.env";

export interface TlsInfo {
	/** SHA-256 of the root certificate, as `openssl x509 -fingerprint -sha256` prints it. */
	root_sha256: string;
	/** The names and addresses the certificate covers (TLS_NAMES). */
	names: string[];
}

/** Null when this server is not behind Ledger's Caddy (a development machine, an install of its own). */
export function tlsInfo(rootFile = ROOT_FILE, envFile = ENV_FILE): TlsInfo | null {
	let fingerprint: string;
	try {
		fingerprint = new X509Certificate(readFileSync(rootFile)).fingerprint256;
	} catch {
		return null;
	}
	// Read each time: `ledger-tls add-name` changes the names without restarting Ledger.
	let names = process.env.TLS_NAMES ?? "";
	try {
		const line = readFileSync(envFile, "utf8").split("\n").filter((l) => l.startsWith("TLS_NAMES=")).pop();
		if (line !== undefined) names = line.slice("TLS_NAMES=".length);
	} catch {
		// not readable: the names Ledger started with
	}
	return { root_sha256: fingerprint, names: names.split(",").map((n) => n.trim()).filter((n) => n !== "") };
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * The visitor's address. Behind Caddy every connection comes from 127.0.0.1,
 * and Caddy puts the visitor's address in X-Forwarded-For, replacing whatever
 * the visitor sent there. So that header counts only on a connection from
 * this machine, and only its last entry.
 */
export function clientAddress(req: IncomingMessage): string {
	const direct = req.socket.remoteAddress ?? "";
	if (!LOOPBACK.has(direct)) return direct;
	const header = req.headers["x-forwarded-for"];
	const value = Array.isArray(header) ? header[header.length - 1] : header;
	const last = value?.split(",").pop()?.trim() ?? "";
	return /^[0-9a-fA-F.:]{2,45}$/.test(last) ? last : direct;
}
