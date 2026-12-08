// A fake DocWiki (the document archive's /api/v1) over HTTPS, with a
// certificate authority of its own made for the test by openssl, as the real
// one has.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

export interface FakeDocwiki {
	/** https://localhost:<port> */
	base: string;
	/** The root certificate (PEM) the server's certificate is issued by. */
	ca: string;
	token: string;
	/** What arrived: file name, type, bytes and local_only. */
	uploads: { name: string; type: string; data: Buffer; local_only: boolean }[];
	/** Answer every upload with this status instead (e.g. 503 for a NAS away). */
	failUploads: number | null;
	requests: number;
}

function multipartParts(body: Buffer, contentType: string) {
	const boundary = /boundary=(.+)$/.exec(contentType)?.[1] ?? "";
	const parts: { name: string; filename?: string; type?: string; data: Buffer }[] = [];
	const sep = Buffer.from(`--${boundary}`);
	let i = body.indexOf(sep);
	while (i !== -1) {
		const next = body.indexOf(sep, i + sep.length);
		if (next === -1) break;
		const part = body.subarray(i + sep.length + 2, next - 2);
		const headEnd = part.indexOf("\r\n\r\n");
		const head = part.subarray(0, headEnd).toString();
		parts.push({
			name: /name="([^"]*)"/.exec(head)?.[1] ?? "",
			filename: /filename="([^"]*)"/.exec(head)?.[1],
			type: /Content-Type: (.+)/i.exec(head)?.[1]?.trim(),
			data: part.subarray(headEnd + 4),
		});
		i = next;
	}
	return parts;
}

/** null when openssl isn't installed (the test is then skipped). */
export async function fakeDocwiki(t: TestContext): Promise<FakeDocwiki | null> {
	const dir = await mkdtemp(path.join(tmpdir(), "docwiki-ca-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
	try {
		ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=DocWiki test root",
			"-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
		ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=localhost");
		await writeFile(path.join(dir, "ext.cnf"), "subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n");
		ssl("x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.crt", "-days", "2", "-extfile", "ext.cnf");
	} catch {
		return null;
	}
	const fake: FakeDocwiki = { base: "", ca: await readFile(path.join(dir, "ca.crt"), "utf8"), token: "dwk_test_token", uploads: [], failUploads: null, requests: 0 };
	const byHash = new Map<string, number>();
	const server = createServer({ key: await readFile(path.join(dir, "server.key")), cert: await readFile(path.join(dir, "server.crt")) }, (req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			fake.requests++;
			const json = (status: number, v: unknown) => {
				res.writeHead(status, { "Content-Type": "application/json" });
				res.end(JSON.stringify(v));
			};
			if (req.headers.authorization !== `Bearer ${fake.token}`) return json(401, { detail: "Invalid or missing token." });
			if (req.method === "GET" && req.url === "/api/v1/status") {
				return json(200, { version: "0.2.0", nas: { ok: true, reason: "" }, claude: { state: "ok" }, documents: { done: fake.uploads.length, pending: 0 }, needs_review: 0 });
			}
			if (req.method === "POST" && req.url === "/api/v1/documents") {
				if (fake.failUploads) return json(fake.failUploads, { detail: "NAS unavailable, nothing was saved: share not mounted" });
				const parts = multipartParts(Buffer.concat(chunks), req.headers["content-type"] ?? "");
				const file = parts.find((p) => p.name === "file");
				if (!file?.filename) return json(422, { detail: "file is required" });
				if (!/\.(pdf|jpe?g|png|tiff?|heic|heif)$/i.test(file.filename)) return json(415, { detail: "Unsupported file type." });
				const hash = createHash("sha256").update(file.data).digest("hex");
				const existing = byHash.get(hash);
				if (existing) return json(200, { duplicate: true, document: { id: existing, status: "done" } });
				fake.uploads.push({ name: file.filename, type: file.type ?? "", data: file.data, local_only: parts.find((p) => p.name === "local_only")?.data.toString() === "true" });
				const id = 100 + fake.uploads.length;
				byHash.set(hash, id);
				return json(201, { duplicate: false, document: { id, status: "pending" } });
			}
			json(404, { detail: "Not Found" });
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => new Promise((r) => server.close(r)));
	fake.base = `https://localhost:${(server.address() as AddressInfo).port}`;
	return fake;
}
