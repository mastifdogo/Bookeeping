// DocWiki: the owner's self-hosted document archive (mastifdogo/DMS), which
// OCRs scans and makes them searchable. Ledger copies its documents there
// (receipts, bills, statements, invoices), set up once under Settings →
// DocWiki: DocWiki's address, a token made for Ledger on the DocWiki machine
// (`docwiki api-token create ledger`) and DocWiki's root certificate.
//
// DocWiki answers only over HTTPS, with a certificate from a certificate
// authority of its own. Its root is trusted in addition to the system's, and
// the check is never skipped: the token and the documents would otherwise go
// to whoever answers. The token is kept with the other integrations (outside
// the database and the backups) and is only ever sent to the address it was
// saved for.
//
// Each organization's documents table has a docwiki_copies row per document
// dealt with; those without one are waiting. A copy runs every few minutes
// while "copy new documents automatically" is on, and when an admin presses
// Copy now. DocWiki takes PDFs and pictures; other files (CSV statements,
// saved emails) are skipped. Nothing is ever deleted from DocWiki.

import { randomBytes, X509Certificate } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { rootCertificates } from "node:tls";
import path from "node:path";
import type { App } from "./app.ts";
import { queryRows } from "./db.ts";
import { DOCUMENT_KINDS, readDocument, type DocumentKind } from "./documents.ts";
import { HttpError, ValidationError } from "./errors.ts";
import { moduleIdList, readIntegration, writeIntegration } from "./integrations.ts";
import { log } from "./log.ts";
import { forEachOrg } from "./orgs.ts";

export interface DocwikiConfig {
	/** https://dms.lan (no path). */
	url: string;
	token: string;
	/** DocWiki's root certificate (PEM); "" when its certificate is one the system already trusts. */
	ca_pem: string;
	/** Copy new documents every few minutes. */
	auto: boolean;
	/** Which kinds of document are copied. */
	kinds: DocumentKind[];
	/** Send copies as local_only: DocWiki then never passes them to Claude. */
	local_only: boolean;
	/** Modules allowed to send files to DocWiki themselves (ctx.docwiki). */
	allow_modules: string[];
	/** DocWiki refused the token; automatic copies stop until it is changed (20 refusals lock Ledger out for five minutes). */
	auth_failed: boolean;
}

export const DOCWIKI_DEFAULTS: DocwikiConfig = { url: "", token: "", ca_pem: "", auto: true, kinds: [...DOCUMENT_KINDS], local_only: false, allow_modules: [], auth_failed: false };

export const readDocwikiConfig = (dir: string) => readIntegration(dir, "docwiki", DOCWIKI_DEFAULTS);

export const docwikiConfigured = (c: DocwikiConfig) => c.url !== "" && c.token !== "";

/** What DocWiki accepts (it goes by the file name's extension), and the extension each is sent under. */
const DOCWIKI_TYPES: Record<string, string> = {
	"application/pdf": ".pdf",
	"image/jpeg": ".jpg",
	"image/png": ".png",
	"image/tiff": ".tif",
	"image/heic": ".heic",
	"image/heif": ".heif",
};

/** Tries a document gets before it is left as failed (a run that stops because DocWiki is away doesn't count). */
const MAX_ATTEMPTS = 3;
const UPLOAD_TIMEOUT_MS = 180_000;
const STATUS_TIMEOUT_MS = 15_000;
const BATCH = 25;

function certificateInfo(pem: string): { fingerprint: string; subject: string; not_after: string } | null {
	if (pem === "") return null;
	try {
		const c = new X509Certificate(pem);
		return { fingerprint: c.fingerprint256, subject: c.subject.replace(/\n/g, ", "), not_after: new Date(c.validTo).toISOString() };
	} catch {
		return null;
	}
}

export function publicDocwikiConfig(c: DocwikiConfig) {
	return {
		url: c.url,
		has_token: c.token !== "",
		configured: docwikiConfigured(c),
		ca: certificateInfo(c.ca_pem),
		auto: c.auto,
		kinds: c.kinds,
		local_only: c.local_only,
		allow_modules: c.allow_modules,
		auth_failed: c.auth_failed,
	};
}

/** DocWiki's address as typed, without a trailing slash or /api/v1; null when it isn't an https:// address. */
export function docwikiUrl(v: string): string | null {
	const s = v.trim().replace(/\/+$/, "").replace(/\/api\/v1$/, "");
	if (!/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(s) && !/^https:\/\/\[[0-9A-Fa-f:.]+\](:\d{1,5})?$/.test(s)) return null;
	return s.toLowerCase();
}

/** Settings → DocWiki. `token` omitted or null keeps the saved one; it must be given again when the address changes. */
export function applyDocwikiChange(c: DocwikiConfig, v: unknown): DocwikiConfig {
	const err = new ValidationError();
	const o = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
	for (const k of Object.keys(o)) if (!["url", "token", "ca_pem", "auto", "kinds", "local_only", "allow_modules"].includes(k)) err.add(k, "unknown field");
	const next = structuredClone(c);
	if (o.url !== undefined) {
		if (typeof o.url !== "string") err.add("url", "must be a string");
		else if (o.url.trim() === "") Object.assign(next, { url: "", token: "", auth_failed: false });
		else {
			const url = docwikiUrl(o.url);
			if (url === null) {
				err.add("url", /^http:/i.test(o.url.trim())
					? "DocWiki answers only over https:// (an http://…:8080 address is from before its API 1.1)"
					: "must be DocWiki's https:// address, e.g. https://dms.lan");
			} else if (url !== c.url) {
				// The token only ever goes to the server it was saved for.
				Object.assign(next, { url, token: "", auth_failed: false });
			}
		}
	}
	if (o.token !== undefined && o.token !== null) {
		if (typeof o.token !== "string" || o.token.length > 300 || /\s/.test(o.token)) err.add("token", "is not a DocWiki token");
		else Object.assign(next, { token: o.token, auth_failed: false });
	}
	if (o.ca_pem !== undefined) {
		const pem = typeof o.ca_pem === "string" ? o.ca_pem.trim() : null;
		if (pem === null || pem.length > 20_000) err.add("ca_pem", "must be a certificate in PEM form");
		else if (pem === "") next.ca_pem = "";
		else {
			const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
			let cert: X509Certificate | null = null;
			try {
				cert = blocks.length === 1 ? new X509Certificate(blocks[0]!) : null;
			} catch {
				cert = null;
			}
			if (!cert) err.add("ca_pem", "must be one certificate in PEM form (the ca.crt DocWiki serves)");
			else if (!cert.ca) err.add("ca_pem", "is not a certificate authority: use DocWiki's root (ca.crt), not its server certificate");
			else next.ca_pem = blocks[0]! + "\n";
		}
	}
	if (o.auto !== undefined) {
		if (typeof o.auto !== "boolean") err.add("auto", "must be true or false");
		else next.auto = o.auto;
	}
	if (o.local_only !== undefined) {
		if (typeof o.local_only !== "boolean") err.add("local_only", "must be true or false");
		else next.local_only = o.local_only;
	}
	if (o.allow_modules !== undefined) {
		const list = moduleIdList(o.allow_modules);
		if (!list) err.add("allow_modules", "must be a list of module ids");
		else next.allow_modules = list;
	}
	if (o.kinds !== undefined) {
		if (!Array.isArray(o.kinds) || !o.kinds.every((k) => (DOCUMENT_KINDS as readonly unknown[]).includes(k))) err.add("kinds", `must list kinds of document: ${DOCUMENT_KINDS.join(", ")}`);
		else next.kinds = DOCUMENT_KINDS.filter((k) => (o.kinds as unknown[]).includes(k));
	}
	err.throwIfAny();
	return next;
}

// ---------------------------------------------------------------------------
// Talking to DocWiki

const CERT_ERRORS = new Set([
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"UNABLE_TO_GET_ISSUER_CERT",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"CERT_HAS_EXPIRED",
	"CERT_NOT_YET_VALID",
	"CERT_SIGNATURE_FAILURE",
	"CERT_UNTRUSTED",
	"CERT_REJECTED",
	"ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** A request DocWiki refused, or one that got no answer (status 0). */
export class DocwikiError extends Error {
	readonly status: number;
	readonly certificate: boolean;
	constructor(status: number, message: string, certificate = false) {
		super(message);
		this.status = status;
		this.certificate = certificate;
	}
	/** The same request may work later: DocWiki or its NAS away, or the network. */
	get retryLater(): boolean {
		return !this.certificate && (this.status === 0 || this.status === 429 || this.status >= 500);
	}
	get tokenRefused(): boolean {
		return this.status === 401 || this.status === 403;
	}
}

/** Extra roots to trust: the system's and DocWiki's own. */
function trust(c: DocwikiConfig): string[] | undefined {
	return c.ca_pem ? [...rootCertificates, c.ca_pem] : undefined;
}

function call(c: DocwikiConfig, method: string, apiPath: string, body: { data: Buffer; type: string } | null, timeoutMs: number): Promise<{ status: number; json: any }> {
	const url = new URL(c.url + "/api/v1" + apiPath);
	return new Promise((resolve, reject) => {
		const req = httpsRequest(
			url,
			{
				method,
				ca: trust(c),
				timeout: timeoutMs,
				headers: {
					Authorization: `Bearer ${c.token}`,
					Accept: "application/json",
					"User-Agent": "Ledger",
					...(body ? { "Content-Type": body.type, "Content-Length": String(body.data.length) } : {}),
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				let size = 0;
				res.on("data", (b: Buffer) => {
					size += b.length;
					if (size <= 4 * 1024 * 1024) chunks.push(b);
				});
				res.on("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					let json: any = null;
					try {
						json = JSON.parse(text);
					} catch {
						json = null;
					}
					const status = res.statusCode ?? 0;
					if (status >= 200 && status < 300) return resolve({ status, json });
					const detail = typeof json?.detail === "string" ? json.detail : json?.detail ? JSON.stringify(json.detail) : text.slice(0, 200) || res.statusMessage || "";
					reject(new DocwikiError(status, explain(status, detail)));
				});
				res.on("error", (e) => reject(new DocwikiError(0, `DocWiki unreachable: ${e.message}`)));
			},
		);
		req.on("timeout", () => req.destroy(new Error(`no answer within ${Math.round(timeoutMs / 1000)} seconds`)));
		req.on("error", (e: NodeJS.ErrnoException) => {
			if (e.code && CERT_ERRORS.has(e.code)) {
				const why = e.code === "ERR_TLS_CERT_ALTNAME_INVALID"
					? `DocWiki's certificate doesn't cover ${url.hostname}: on the DocWiki machine run \`docwiki tls add-name ${url.hostname}\`, or use a name it covers`
					: e.code === "CERT_HAS_EXPIRED" || e.code === "CERT_NOT_YET_VALID"
						? "DocWiki's certificate is out of date for this server's clock: check the clock on both machines"
						: "certificate not trusted: install DocWiki's root from /ca.crt and check its fingerprint (DocWiki may have been rebuilt with a new root)";
				return reject(new DocwikiError(0, why, true));
			}
			reject(new DocwikiError(0, `DocWiki unreachable: ${e.message}`));
		});
		if (body) req.end(body.data);
		else req.end();
	});
}

function explain(status: number, detail: string): string {
	if (status === 401) return "DocWiki refused the token: create a new one on the DocWiki machine with `docwiki api-token create ledger` and save it here";
	if (status === 403) return `DocWiki refused the token for this (${detail || "forbidden"}): a token made with --read-only cannot upload; create one without it`;
	if (status === 429) return "DocWiki is refusing this server for a few minutes after too many bad tokens";
	if (status === 503) return `DocWiki can't take files right now${detail ? ` (${detail})` : ""}; it will be tried again later`;
	return `DocWiki answered ${status}${detail ? `: ${detail}` : ""}`;
}

export interface DocwikiStatus {
	version: string;
	nas_ok: boolean;
	nas_reason: string;
	documents: Record<string, number>;
	/** Fingerprint of DocWiki's root as DocWiki reports it, when it does. */
	root_sha256: string | null;
}

/** GET /status: checks the address, the certificate and the token. */
export async function docwikiStatus(c: DocwikiConfig): Promise<DocwikiStatus> {
	if (!docwikiConfigured(c)) throw new HttpError(409, "enter DocWiki's address and a token first", "conflict");
	try {
		const { json } = await call(c, "GET", "/status", null, STATUS_TIMEOUT_MS);
		return {
			version: String(json?.version ?? ""),
			nas_ok: json?.nas?.ok !== false,
			nas_reason: String(json?.nas?.reason ?? ""),
			documents: json?.documents && typeof json.documents === "object" ? json.documents : {},
			root_sha256: typeof json?.tls?.root_sha256 === "string" ? json.tls.root_sha256 : null,
		};
	} catch (e) {
		if (e instanceof DocwikiError) throw new HttpError(502, e.message, "bad_gateway");
		throw e;
	}
}

function multipart(file: { name: string; type: string; data: Buffer }, fields: Record<string, string>): { data: Buffer; type: string } {
	const boundary = "----ledger" + randomBytes(12).toString("hex");
	const quote = (s: string) => s.replace(/["\\\r\n]/g, "_");
	const parts: Buffer[] = [];
	for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
	parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${quote(file.name)}"\r\nContent-Type: ${file.type}\r\n\r\n`));
	parts.push(file.data, Buffer.from(`\r\n--${boundary}--\r\n`));
	return { data: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

/** The name a document is sent under: its own, with the extension DocWiki goes by. */
export function uploadName(filename: string, contentType: string): string {
	const ext = DOCWIKI_TYPES[contentType] ?? "";
	const stem = path.parse(filename).name.replace(/[\x00-\x1f/\\]/g, "").trim().slice(0, 150) || "document";
	return stem + ext;
}

/** Uploads one file → DocWiki's id for it, and whether DocWiki had it already. Throws DocwikiError. */
async function upload(c: DocwikiConfig, file: { filename: string; content_type: string; data: Buffer }, localOnly: boolean): Promise<{ id: number; duplicate: boolean }> {
	const form = multipart({ name: uploadName(file.filename, file.content_type), type: file.content_type, data: file.data }, localOnly ? { local_only: "true" } : {});
	const { json } = await call(c, "POST", "/documents", form, UPLOAD_TIMEOUT_MS);
	const id = Number(json?.document?.id);
	if (!Number.isSafeInteger(id) || id <= 0) throw new DocwikiError(502, "DocWiki's answer named no document");
	return { id, duplicate: json?.duplicate === true };
}

/** Whether DocWiki takes files of this media type. */
export const docwikiTakes = (contentType: string) => Object.hasOwn(DOCWIKI_TYPES, contentType);

// ---------------------------------------------------------------------------
// Copying

export interface DocwikiRun {
	trigger: "manual" | "automatic";
	started_at: string;
	finished_at: string | null;
	copied: number;
	/** Already in DocWiki (the same file): counted as copied. */
	duplicates: number;
	skipped: number;
	failed: number;
	/** Why the run stopped early, when it did. */
	error: string | null;
}

export interface DocwikiState {
	running: Promise<DocwikiRun> | null;
	last: DocwikiRun | null;
}

interface Waiting {
	id: bigint;
	filename: string;
	content_type: string;
}

class StopRun extends Error {}

async function record(app: App, id: bigint, status: "copied" | "skipped" | "failed", o: { docwiki_id?: number | null; duplicate?: boolean; detail?: string } = {}) {
	await app.db.query(
		`INSERT INTO docwiki_copies (document_id, status, docwiki_id, duplicate, detail)
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (document_id) DO UPDATE SET status = EXCLUDED.status, docwiki_id = EXCLUDED.docwiki_id, duplicate = EXCLUDED.duplicate,
		   detail = EXCLUDED.detail, attempts = docwiki_copies.attempts + 1, updated_at = now()`,
		[id, status, o.docwiki_id ?? null, o.duplicate ?? false, (o.detail ?? "").slice(0, 500)],
	);
}

/** Copies the current organization's waiting documents. Throws StopRun (with the reason) when DocWiki can't take more now. */
async function copyOrg(app: App, c: DocwikiConfig, run: DocwikiRun): Promise<void> {
	const tried = new Set<bigint>();
	for (;;) {
		const batch = (
			await queryRows<Waiting>(
				app.db,
				`SELECT d.id, d.filename, d.content_type
				   FROM documents d LEFT JOIN docwiki_copies w ON w.document_id = d.id
				  WHERE d.kind = ANY($1::text[]) AND (w.document_id IS NULL OR (w.status = 'failed' AND w.attempts < $2))
				  ORDER BY d.id LIMIT $3`,
				[c.kinds, MAX_ATTEMPTS, BATCH + tried.size],
			)
		).filter((d) => !tried.has(d.id));
		if (batch.length === 0) return;
		for (const d of batch) {
			tried.add(d.id);
			if (!DOCWIKI_TYPES[d.content_type]) {
				await record(app, d.id, "skipped", { detail: `DocWiki doesn't take ${d.content_type} files` });
				run.skipped++;
				continue;
			}
			let data: Buffer;
			try {
				data = await readDocument(app, d.id);
			} catch (e) {
				await record(app, d.id, "failed", { detail: (e as Error).message });
				run.failed++;
				continue;
			}
			try {
				const { id: docwikiId, duplicate } = await upload(c, { filename: d.filename, content_type: d.content_type, data }, c.local_only);
				await record(app, d.id, "copied", { docwiki_id: docwikiId, duplicate });
				run.copied++;
				if (duplicate) run.duplicates++;
			} catch (e) {
				if (!(e instanceof DocwikiError)) throw e;
				if (e.certificate || e.tokenRefused || e.retryLater) throw new StopRun(e.message, { cause: e });
				if (e.status === 413 || e.status === 415 || e.status === 400) {
					await record(app, d.id, "skipped", { detail: e.message });
					run.skipped++;
				} else {
					await record(app, d.id, "failed", { detail: e.message });
					run.failed++;
				}
			}
		}
	}
}

/**
 * Copies every organization's waiting documents to DocWiki. Only one copy
 * runs at a time; asking while one runs returns that one.
 */
export function startDocwikiCopy(app: App, trigger: DocwikiRun["trigger"]): Promise<DocwikiRun> {
	const state = app.docwiki;
	if (state.running) return state.running;
	const run: DocwikiRun = { trigger, started_at: new Date().toISOString(), finished_at: null, copied: 0, duplicates: 0, skipped: 0, failed: 0, error: null };
	state.last = run;
	state.running = (async () => {
		const dir = app.integrations.dir;
		try {
			const c = await readDocwikiConfig(dir);
			if (!docwikiConfigured(c)) throw new StopRun("DocWiki isn't set up");
			if (c.kinds.length > 0) await forEachOrg(app, () => copyOrg(app, c, run));
		} catch (e) {
			run.error = e instanceof Error ? e.message : String(e);
			const cause = e instanceof StopRun ? e.cause : null;
			if (cause instanceof DocwikiError && cause.tokenRefused) {
				// Stop automatic copies with a bad token before DocWiki locks this server out.
				const cur = await readDocwikiConfig(dir);
				if (!cur.auth_failed) await writeIntegration(dir, "docwiki", { ...cur, auth_failed: true }).catch(() => {});
			}
			if (!(e instanceof StopRun)) log.error("docwiki: copying documents failed", { err: run.error });
		} finally {
			run.finished_at = new Date().toISOString();
			state.running = null;
		}
		if (run.copied || run.skipped || run.failed || run.error) {
			log.info("docwiki: copied documents", { trigger, copied: run.copied, duplicates: run.duplicates, skipped: run.skipped, failed: run.failed, error: run.error });
		}
		return run;
	})();
	return state.running;
}

/** The timer's turn: copies only when set up, automatic copies are on, and the token wasn't refused. */
export async function docwikiSweep(app: App): Promise<void> {
	const c = await readDocwikiConfig(app.integrations.dir);
	if (!docwikiConfigured(c) || !c.auto || c.auth_failed) return;
	await startDocwikiCopy(app, "automatic");
}

/** The current organization's documents: copied, skipped, failed and waiting, and the latest problems. */
export async function docwikiCounts(app: App, c: DocwikiConfig) {
	const rows = await queryRows<{ status: string | null; n: bigint }>(
		app.db,
		`SELECT CASE WHEN w.status = 'failed' AND w.attempts < $2 THEN NULL ELSE w.status END AS status, count(*) AS n
		   FROM documents d LEFT JOIN docwiki_copies w ON w.document_id = d.id
		  WHERE d.kind = ANY($1::text[]) OR w.document_id IS NOT NULL
		  GROUP BY 1`,
		[c.kinds, MAX_ATTEMPTS],
	);
	const n = (s: string | null) => Number(rows.find((r) => r.status === s)?.n ?? 0);
	const problems = await queryRows<{ document_id: bigint; title: string; status: string; detail: string; updated_at: Date }>(
		app.db,
		`SELECT w.document_id, d.title, w.status, w.detail, w.updated_at
		   FROM docwiki_copies w JOIN documents d ON d.id = w.document_id
		  WHERE w.status <> 'copied' ORDER BY w.updated_at DESC LIMIT 20`,
	);
	return {
		copied: n("copied"),
		skipped: n("skipped"),
		failed: n("failed"),
		waiting: n(null),
		problems: problems.map((p) => ({ document_id: Number(p.document_id), title: p.title, status: p.status, detail: p.detail, at: p.updated_at.toISOString() })),
	};
}

/** Lets the failed and skipped documents of the current organization be tried again. */
export async function retryDocwiki(app: App): Promise<number> {
	const r = await app.db.query(`DELETE FROM docwiki_copies WHERE status <> 'copied'`);
	return r.rowCount ?? 0;
}


// ---------------------------------------------------------------------------
// For modules: ctx.docwiki

const MAX_MODULE_FILE_BYTES = 100 * 1024 * 1024;

/**
 * What a module can do with DocWiki: send a file straight to it (a scan that
 * isn't for the books, say), with the address, token and certificate set
 * under Settings → DocWiki. An admin must allow the module there. Nothing is
 * kept in Ledger: the module decides whether it keeps its own copy.
 */
export function docwikiFor(app: App, moduleId: string) {
	const ready = async () => {
		const c = await readDocwikiConfig(app.integrations.dir);
		if (!docwikiConfigured(c)) throw new HttpError(409, "DocWiki isn't set up; an admin can connect it under Settings → DocWiki", "conflict");
		if (!c.allow_modules.includes(moduleId)) throw new HttpError(403, "this module isn't allowed to send files to DocWiki; an admin can allow it under Settings → DocWiki", "forbidden");
		return c;
	};
	return {
		/** { configured, allowed, url, types } for this module. */
		async status() {
			const c = await readDocwikiConfig(app.integrations.dir);
			return { configured: docwikiConfigured(c), allowed: c.allow_modules.includes(moduleId), url: c.url, types: Object.keys(DOCWIKI_TYPES) };
		},
		/**
		 * Sends one file (PDF, JPEG, PNG, TIFF, HEIC) → { id, duplicate, url }, url being the
		 * document's page in DocWiki. local_only: true keeps it away from Claude there (it is also
		 * sent that way when Settings → DocWiki says so). Errors carry a status: 409 not set up, 403
		 * not allowed, 422 a type DocWiki doesn't take, 413 too large, 503 try again later (DocWiki or
		 * its NAS away), 502 any other refusal (the certificate, the token).
		 */
		async send(file: { filename: string; data: Buffer; content_type: string; local_only?: boolean }) {
			if (!file || typeof file.filename !== "string" || file.filename.trim() === "" || file.filename.length > 255) throw new HttpError(422, "docwiki.send needs a filename", "validation_failed");
			if (!Buffer.isBuffer(file.data) || file.data.length === 0) throw new HttpError(422, "docwiki.send needs the file's bytes as a Buffer", "validation_failed");
			if (file.data.length > MAX_MODULE_FILE_BYTES) throw new HttpError(413, "the file is too large for DocWiki", "payload_too_large");
			const type = String(file.content_type ?? "").toLowerCase().split(";")[0]!.trim();
			if (!docwikiTakes(type)) throw new HttpError(422, `DocWiki doesn't take ${type || "these"} files (only PDFs and pictures)`, "validation_failed");
			const c = await ready();
			try {
				const r = await upload(c, { filename: file.filename, content_type: type, data: file.data }, c.local_only || file.local_only === true);
				log.info("docwiki: a module sent a file", { module: moduleId, docwiki_id: r.id, duplicate: r.duplicate });
				return { ...r, url: `${c.url}/documents/${r.id}` };
			} catch (e) {
				if (!(e instanceof DocwikiError)) throw e;
				if (e.status === 413) throw new HttpError(413, e.message, "payload_too_large");
				if (e.status === 415 || e.status === 400 || e.status === 422) throw new HttpError(422, e.message, "validation_failed");
				if (e.retryLater) throw new HttpError(503, e.message, "unavailable");
				throw new HttpError(502, e.message, "bad_gateway");
			}
		},
	};
}
