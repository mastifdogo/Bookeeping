import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import pg from "pg";
import path from "node:path";
import { expectStatus, multipartBody, sessionFrom, setupTestApp, type TestApp } from "./harness.ts";
import { insertJournalEntry, lockAccounts } from "../src/ledger.ts";
import { GENERAL_LEDGER_HEADER, MAX_FILE_BYTES } from "../src/files.ts";
import { readCsv } from "../src/csv.ts";
import { createUser, login, setUserActive, SESSION_COOKIE } from "../src/auth.ts";
import { LOGIN_MAX_FAILURES, LOGIN_MAX_FAILURES_PER_USER, LoginLimiter } from "../src/limiter.ts";
import { ModuleHost } from "../src/module-host.ts";
import { startReconciliation } from "../src/statement-reading.ts";
import { fileOldHandoffs } from "../src/module-files.ts";
import { fakeGitHub } from "./fake-github.ts";
import { today } from "../src/date.ts";
import { postItem } from "../src/dashboard.ts";
import { BACKUPS_OFF, backupFolder, fetchShareBackup, localCopy, noticeBackupsOff, orgBackupDir, readBackupStatus, readConfig, readOrgConfig, runBackup, writeConfig } from "../src/backup.ts";
import { startFakeNfs } from "./fake-nfs.ts";
import { fakeAi, fakeGmail, fakeMail } from "./fake-services.ts";
import { fakeDocwiki } from "./fake-docwiki.ts";
import { addDocument } from "../src/documents.ts";
import { docwikiSweep } from "../src/docwiki.ts";

type Line = { account_code: string; debit_cents: number; credit_cents: number; memo?: string };
const dr = (code: string, cents: number): Line => ({ account_code: code, debit_cents: cents, credit_cents: 0 });
const cr = (code: string, cents: number): Line => ({ account_code: code, debit_cents: 0, credit_cents: cents });
const entry = (date: string, description: string, ...lines: Line[]) => ({ entry_date: date, description, lines });

async function createAccount(ta: TestApp, code: string, name: string, type: string, currency: string): Promise<void> {
	expectStatus(await ta.call("POST", "/accounts", { code, name, type, currency }), 201);
}

const readRecords = (text: string) => [...readCsv(text)].map((r) => r.fields);

test("ledger end to end", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, countRows } = ta;

	await createAccount(ta, "1000", "Bank CAD", "asset", "CAD");
	await createAccount(ta, "1010", "Bank USD", "asset", "USD");
	await createAccount(ta, "1900", "FX clearing CAD", "asset", "CAD");
	await createAccount(ta, "1910", "FX clearing USD", "asset", "USD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	await createAccount(ta, "6100", "=Supplies", "expense", "CAD"); // formula-looking name
	await createAccount(ta, "9000", "Old account", "expense", "CAD");

	expectStatus(await call("POST", "/accounts", { code: "1000", name: "Dup", type: "asset", currency: "CAD" }), 409);
	expectStatus(await call("POST", "/accounts", { code: "2000", name: "Euro", type: "asset", currency: "EUR" }), 422);
	expectStatus(await call("PATCH", "/accounts/9000", { is_active: false }), 200);
	expectStatus(await call("PATCH", "/accounts/9000", { code: "9001" }), 200); // renumbering is allowed
	expectStatus(await call("PATCH", "/accounts/9001", { code: "9000" }), 200);
	expectStatus(await call("GET", "/accounts/nope"), 404);

	let r = await call("GET", "/currencies");
	expectStatus(r, 200);
	assert.ok(r.text.includes('"CAD"') && r.text.includes('"USD"'), r.text);

	// --- Balanced entries post successfully -------------------------------
	r = await call("POST", "/journal-entries", entry("2026-09-15", "Cash sale", dr("1000", 150000), { ...cr("4000", 150000), memo: "Invoice 1 — café ☕" }));
	expectStatus(r, 201);
	const sale = r.json();
	assert.deepEqual(sale.totals, [{ currency: "CAD", amount_cents: 150000 }]);
	assert.equal(sale.lines.length, 2);
	assert.equal(sale.lines[1].credit_cents, 150000);
	assert.equal(sale.lines[1].account_code, "4000");
	assert.equal(sale.lines[1].currency, "CAD");

	r = await call("POST", "/journal-entries", entry("2026-10-02", "Supplies", { ...dr("6100", 4599), memo: "+paper" }, cr("1000", 4599)));
	expectStatus(r, 201);
	const purchase = r.json();

	// Convert CAD 1,370.00 to USD 1,000.00 through the FX clearing accounts.
	r = await call("POST", "/journal-entries", entry("2026-10-03", "Buy USD", dr("1900", 137000), cr("1000", 137000), dr("1010", 100000), cr("1910", 100000)));
	expectStatus(r, 201);
	assert.deepEqual(r.json().totals, [
		{ currency: "CAD", amount_cents: 137000 },
		{ currency: "USD", amount_cents: 100000 },
	]);

	const entriesBefore = await countRows("journal_entries");
	const linesBefore = await countRows("transactions");

	// --- Rejected entries leave no trace ----------------------------------
	const rejected: [string, unknown, number][] = [
		["unbalanced", entry("2026-10-03", "Bad", dr("1000", 100), cr("4000", 99)), 422],
		["balanced overall but not per currency", entry("2026-10-03", "Bad", dr("1000", 100), cr("1010", 100)), 422],
		["single line", entry("2026-10-03", "Bad", dr("1000", 100)), 422],
		["inactive account", entry("2026-10-03", "Bad", dr("9000", 100), cr("1000", 100)), 422],
		["unknown account", entry("2026-10-03", "Bad", dr("7777", 100), cr("1000", 100)), 422],
		[
			"account id instead of code",
			{ entry_date: "2026-10-03", description: "Bad", lines: [{ account_id: 1, debit_cents: 1, credit_cents: 0 }, { account_id: 2, debit_cents: 0, credit_cents: 1 }] },
			400,
		],
		[
			"float amount",
			{ entry_date: "2026-10-03", description: "Bad", lines: [{ account_code: "1000", debit_cents: 1.5, credit_cents: 0 }, { account_code: "4000", debit_cents: 0, credit_cents: 1.5 }] },
			400,
		],
		["unknown field", { entry_date: "2026-10-03", description: "Bad", status: "draft", lines: [dr("1000", 1), cr("4000", 1)] }, 400],
	];
	for (const [name, body, want] of rejected) {
		await t.test("reject " + name, async () => expectStatus(await call("POST", "/journal-entries", body), want));
	}
	assert.equal(await countRows("journal_entries"), entriesBefore, "rejected entries changed the ledger");
	assert.equal(await countRows("transactions"), linesBefore, "rejected entries changed the ledger");

	// Resolve accounts for the direct-insert tests below (bypassing the API).
	const accounts = await lockAccounts(app.db, ["1000", "1010", "4000"]);

	// --- Atomicity: a failing line rolls back the header ------------------
	await t.test("rollback on failing line", async () => {
		const tx = await app.db.connect();
		try {
			await tx.query("BEGIN");
			const bad = new Map([
				["1000", accounts.get("1000")!],
				["ghost", { id: 424242n, currency: "CAD" as const, active: true }],
			]);
			await assert.rejects(
				insertJournalEntry(tx, { entry_date: "2026-10-04", description: "Partial", reference: "", lines: [{ account_code: "1000", debit_cents: 5n, credit_cents: 0n, memo: "" }, { account_code: "ghost", debit_cents: 0n, credit_cents: 5n, memo: "" }] }, bad, null, null, null),
			);
			await tx.query("ROLLBACK");
		} finally {
			tx.release();
		}
		assert.equal(await countRows("journal_entries"), entriesBefore, "header survived a failed line");
	});

	// --- Database rejects unbalanced commits even without the app checks ---
	const sneaky: Record<string, [string, bigint][]> = {
		unbalanced: [["1000", 1000n], ["4000", -1n]],
		"cross-currency mix": [["1000", 1000n], ["1010", -1000n]],
	};
	for (const [name, lines] of Object.entries(sneaky)) {
		await t.test("db rejects " + name, async () => {
			const tx = await app.db.connect();
			try {
				await tx.query("BEGIN");
				await insertJournalEntry(
					tx,
					{
						entry_date: "2026-10-04",
						description: "Sneaky",
						reference: "",
						lines: lines.map(([code, amt]) => ({ account_code: code, debit_cents: amt > 0n ? amt : 0n, credit_cents: amt < 0n ? -amt : 0n, memo: "" })),
					},
					accounts,
					null,
					null,
					null,
				);
				await assert.rejects(tx.query("COMMIT"), /unbalanced/);
			} finally {
				tx.release();
			}
			assert.equal(await countRows("journal_entries"), entriesBefore, "unbalanced entry was committed");
		});
	}

	// --- Immutability ------------------------------------------------------
	await t.test("posted rows are immutable", async () => {
		for (const stmt of [
			"UPDATE transactions SET amount = amount * 2",
			"DELETE FROM transactions",
			"UPDATE journal_entries SET description = 'changed'",
			"DELETE FROM journal_entries",
			"TRUNCATE transactions CASCADE",
			"UPDATE accounts SET currency = 'USD' WHERE code = '1000'",
		]) {
			await assert.rejects(app.db.query(stmt), Error, stmt);
		}
		// Appending balanced lines to an already-posted entry is also refused.
		await assert.rejects(
			app.db.query(
				`INSERT INTO transactions (journal_entry_id, account_id, currency, line_number, amount)
				 VALUES ($1, $2, 'CAD', 10, 1), ($1, $3, 'CAD', 11, -1)`,
				[sale.id, accounts.get("1000")!.id, accounts.get("4000")!.id],
			),
			/already posted/,
		);
	});

	// --- Reversal ----------------------------------------------------------
	r = await call("POST", `/journal-entries/${purchase.id}/reverse`, { entry_date: "2026-10-05" });
	expectStatus(r, 201);
	const rev = r.json();
	assert.equal(rev.reverses_id, purchase.id);
	assert.equal(rev.lines[0].credit_cents, 4599);
	assert.equal(rev.lines[1].debit_cents, 4599);
	expectStatus(await call("POST", `/journal-entries/${purchase.id}/reverse`), 409);
	expectStatus(await call("POST", `/journal-entries/${rev.id}/reverse`), 409);

	r = await call("GET", `/journal-entries/${purchase.id}`);
	expectStatus(r, 200);
	assert.equal(r.json().reversed_by_id, rev.id);

	// --- Reports -----------------------------------------------------------
	r = await call("GET", "/reports/trial-balance?as_of=2026-12-31");
	expectStatus(r, 200);
	assert.deepEqual(r.json().totals, [
		{ currency: "CAD", debit_cents: 150000, credit_cents: 150000 },
		{ currency: "USD", debit_cents: 100000, credit_cents: 100000 },
	]);
	r = await call("GET", "/reports/trial-balance?as_of=2026-12-31&currency=usd");
	expectStatus(r, 200);
	let tb = r.json();
	assert.equal(tb.rows.length, 2);
	assert.equal(tb.totals.length, 1);
	assert.equal(tb.totals[0].currency, "USD");

	r = await call("GET", "/accounts/1000/ledger?from=2026-10-01");
	expectStatus(r, 200);
	const led = r.json();
	assert.equal(led.account.currency, "CAD");
	assert.equal(led.opening_balance_cents, 150000);
	assert.equal(led.lines.length, 3);
	assert.equal(led.lines[0].running_balance_cents, 150000 - 4599);
	assert.equal(led.closing_balance_cents, 150000 - 137000);

	r = await call("GET", "/journal-entries?limit=2&account_code=1000");
	expectStatus(r, 200);
	const page = r.json();
	assert.equal(page.data.length, 2);
	assert.equal(page.data[0].id, rev.id);

	// --- General Ledger CSV export ----------------------------------------
	r = await call("POST", "/exports/general-ledger");
	expectStatus(r, 201);
	const exp = r.json();
	const raw = await readFile(path.join(app.csvDir, exp.filename));
	assert.ok(raw[0] !== 0xef, "export must be UTF-8 without BOM");
	const text = raw.toString("utf8");
	const records = readRecords(text);
	assert.deepEqual(records[0], GENERAL_LEDGER_HEADER);
	assert.equal(exp.row_count, 10);
	assert.equal(records.length, 11);
	// Account 1000 rows come first: +1500.00, -45.99, -1370.00, +45.99.
	const wantRunning = ["1500.00", "1454.01", "84.01", "130.00"];
	for (const [i, rec] of records.slice(1, 5).entries()) {
		assert.equal(rec[0], "1000");
		assert.equal(rec[3], "CAD");
		assert.equal(rec[13], wantRunning[i]);
	}
	assert.ok(text.includes("Invoice 1 — café ☕"), "UTF-8 memo not preserved");
	assert.ok(text.includes("'=Supplies") && text.includes("'+paper"), "formula-looking text was not neutralised");

	// Date-filtered export emits opening balances; currency filter applies.
	r = await call("POST", "/exports/general-ledger", { from: "2026-10-01", currency: "CAD" });
	expectStatus(r, 201);
	const exp2 = r.json();
	const text2 = await readFile(path.join(app.csvDir, exp2.filename), "utf8");
	const recs2 = readRecords(text2);
	assert.equal(recs2[1]![9], "Opening balance");
	assert.equal(recs2[1]![13], "1500.00");
	assert.equal(recs2[1]![11], "");
	assert.ok(!text2.includes(",USD,"), "CAD-only export contains USD rows");
	expectStatus(await call("POST", "/exports/general-ledger", { currency: "EUR" }), 422);
	expectStatus(await call("POST", "/exports/general-ledger", { from: "2026-10-02", to: "2026-10-01" }), 422);

	assert.deepEqual((await readdir(app.csvDir)).filter((f) => f.endsWith(".tmp")), [], "temp files left behind");

	// --- File listing and download ----------------------------------------
	r = await call("GET", "/files");
	expectStatus(r, 200);
	assert.equal(r.json().data.length, 2);
	r = await call("GET", "/files/" + exp.filename);
	expectStatus(r, 200);
	assert.ok(r.body.equals(raw), "downloaded file differs from export");
	assert.equal(r.headers["content-type"], "text/csv; charset=utf-8");
	assert.equal(r.headers["content-disposition"], `attachment; filename="${exp.filename}"`);
	for (const bad of ["..%2Fetc%2Fpasswd", "missing.csv", ".hidden.csv", "x.txt"]) {
		expectStatus(await call("GET", "/files/" + bad), 404);
	}
});

test("import journal entries", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, countRows } = ta;

	await createAccount(ta, "1000", "Bank CAD", "asset", "CAD");
	await createAccount(ta, "1010", "Bank USD", "asset", "USD");
	await createAccount(ta, "1900", "FX clearing CAD", "asset", "CAD");
	await createAccount(ta, "1910", "FX clearing USD", "asset", "USD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");

	const write = (name: string, content: string) => writeFile(path.join(app.csvDir, name), content, { mode: 0o600 });
	const importFile = (name: string) => call("POST", "/imports/journal-entries", { filename: name });

	const header = "entry_key,entry_date,description,reference,account_code,debit,credit,memo,currency\n";
	await write(
		"good.csv",
		header +
			"S1,2026-10-01,Sale,INV-1,1000,250.00,,,CAD\n" +
			"S1,,,,4000,,250.00,Widgets,\n" +
			"FX1,2026-10-02,Buy USD,,1900,137.00,,,\n" +
			"FX1,2026-10-02,Buy USD,,1000,,137.00,,\n" +
			"FX1,2026-10-02,Buy USD,,1010,100.00,,,USD\n" +
			"FX1,2026-10-02,Buy USD,,1910,,100.00,,USD\n",
	);

	let r = await importFile("good.csv");
	expectStatus(r, 201);
	const res = r.json();
	assert.equal(res.entries_imported, 2);
	assert.equal(res.lines_imported, 6);
	assert.equal(res.sha256.length, 64);
	const linked = await app.db.query(`SELECT min(import_id) AS id FROM journal_entries`);
	assert.equal(Number(linked.rows[0].id), res.import_id, "entries not linked to import");

	// Same content under another name is refused.
	await write("copy.csv", await readFile(path.join(app.csvDir, "good.csv"), "utf8"));
	r = await importFile("copy.csv");
	expectStatus(r, 409);
	assert.ok(r.text.includes("already imported"), r.text);

	const entries = await countRows("journal_entries");
	const lines = await countRows("transactions");

	// A file with one bad entry imports nothing.
	const cases: Record<string, string> = {
		"one bad entry": header + "A,2026-10-05,Good,,1000,1.00,,,\nA,,,,4000,,1.00,,\n" + "B,2026-10-05,Bad,,1000,1.00,,,\nB,,,,4000,,0.99,,\n",
		"unknown account": header + "A,2026-10-05,x,,1000,1.00,,,\nA,,,,7777,,1.00,,\n",
		"per-currency": header + "A,2026-10-05,x,,1000,1.00,,,\nA,,,,1010,,1.00,,\n",
		"currency mismatch": header + "A,2026-10-05,x,,1000,1.00,,,USD\nA,,,,4000,,1.00,,\n",
	};
	for (const [name, content] of Object.entries(cases)) {
		await t.test(name, async () => {
			const fn = name.replaceAll(" ", "_") + ".csv";
			await write(fn, content);
			const r = await importFile(fn);
			expectStatus(r, 422);
			assert.ok(r.text.includes('"row ') || r.text.includes("entry_key"), `errors should point at rows: ${r.text}`);
		});
	}
	assert.equal(await countRows("journal_entries"), entries, "failed imports changed the ledger");
	assert.equal(await countRows("transactions"), lines);
	assert.equal(await countRows("csv_imports"), 1);

	expectStatus(await importFile("missing.csv"), 404);
	expectStatus(await importFile("../etc/passwd"), 422);

	// Round-trip sanity: the imported amounts appear in the trial balance.
	r = await call("GET", "/reports/trial-balance?as_of=2026-12-31");
	expectStatus(r, 200);
	const tb = r.json();
	assert.equal(tb.totals.length, 2);
	assert.equal(tb.totals[0].debit_cents, 25000);
	assert.equal(tb.totals[1].debit_cents, 10000);
});

test("upload and request safety", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, request } = ta;
	await createAccount(ta, "1000", "Bank CAD", "asset", "CAD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");

	const cookie = `${SESSION_COOKIE}=${ta.token}`;
	const upload = (filename: string, content: Buffer, headers: Record<string, string> = {}) => {
		const { body, contentType } = multipartBody(filename, content);
		return request("POST", "/api/v1/files", { rawBody: body, cookie, headers: { "Content-Type": contentType, ...headers } });
	};
	const content = Buffer.from("entry_key,entry_date,description,account_code,debit,credit\nS1,2026-10-01,Sale,1000,5.00,\nS1,,,4000,,5.00\n");

	// Upload, then import the uploaded file.
	let r = await upload("sales.csv", content);
	expectStatus(r, 201);
	const f = r.json();
	assert.equal(f.filename, "sales.csv");
	assert.equal(f.size_bytes, content.length);
	assert.ok((await readFile(path.join(app.csvDir, "sales.csv"))).equals(content), "stored file differs from upload");
	assert.equal((await stat(path.join(app.csvDir, "sales.csv"))).mode & 0o777, 0o640);
	expectStatus(await call("POST", "/imports/journal-entries", { filename: "sales.csv" }), 201);

	// Never overwrite; reject bad names, binary content, empty and huge files.
	expectStatus(await upload("sales.csv", Buffer.from("x")), 409);
	expectStatus(await upload("evil.sh", content), 422);
	expectStatus(await upload(".hidden.csv", content), 422);
	// Path components are stripped: the file lands inside the CSV directory.
	expectStatus(await upload("../../escape.csv", content), 201);
	await stat(path.join(app.csvDir, "escape.csv"));
	expectStatus(await upload("bin.csv", Buffer.from([0xff, 0xfe, 0x00, 0x01])), 422);
	expectStatus(await upload("empty.csv", Buffer.alloc(0)), 422);
	r = await upload("huge.csv", Buffer.alloc(MAX_FILE_BYTES + 1, "a"));
	expectStatus(r, 413);
	assert.ok(r.text.includes("payload_too_large"), r.text);
	await assert.rejects(stat(path.join(path.dirname(app.csvDir), "escape.csv")), Error, "upload escaped the CSV directory");
	assert.deepEqual((await readdir(app.csvDir)).filter((f) => f.endsWith(".tmp")), [], "temp files left behind");
	expectStatus(await request("POST", "/api/v1/files", { rawBody: "x", cookie, headers: { "Content-Type": "text/plain" } }), 400);

	// Cross-site browser requests are refused.
	expectStatus(await upload("csrf.csv", content, { "Sec-Fetch-Site": "cross-site" }), 403);
	expectStatus(await upload("csrf2.csv", content, { Origin: "http://evil.example" }), 403);
	expectStatus(await upload("same.csv", content, { "Sec-Fetch-Site": "same-origin" }), 201);
	const port = new URL(`http://${(await request("GET", "/api/v1/health")).headers.host ?? "x"}`).port; // unused; Host is set by the client
	void port;

	// JSON endpoints require application/json (a text/plain form post is a
	// CORS "simple request" a malicious page could send).
	r = await request("POST", "/api/v1/accounts", {
		rawBody: '{"code":"5000","name":"X","type":"expense","currency":"CAD"}',
		cookie,
		headers: { "Content-Type": "text/plain" },
	});
	expectStatus(r, 415);
	expectStatus(await request("POST", "/api/v1/accounts", { rawBody: "x".repeat((1 << 20) + 1), cookie, headers: { "Content-Type": "application/json" } }), 413);
	expectStatus(await request("POST", "/api/v1/accounts", { rawBody: "", cookie, headers: { "Content-Type": "application/json" } }), 400);
	expectStatus(await request("POST", "/api/v1/accounts", { rawBody: "{} {}", cookie, headers: { "Content-Type": "application/json" } }), 400);

	// Non-API paths serve the frontend (or its placeholder); unknown API paths are JSON 404s.
	for (const [p, want] of [["/", 200], ["/journal/new", 200], ["/api/v2/nope", 404], ["/api/v1/nope", 404], ["/api/v1", 404]] as const) {
		const r = await request("GET", p);
		assert.equal(r.status, want, `GET ${p}`);
		if (p.startsWith("/api/")) assert.ok(r.text.includes('"not_found"'), `GET ${p}: expected JSON error, got ${r.text}`);
		assert.equal(r.headers["x-frame-options"], "SAMEORIGIN", `GET ${p}: missing security headers`);
		assert.equal(r.headers["content-security-policy"], "frame-ancestors 'self'", `GET ${p}: missing security headers`);
	}
	r = await request("DELETE", "/api/v1/accounts", { cookie });
	expectStatus(r, 405);
	r = await request("POST", "/", {});
	expectStatus(r, 405);
});

test("authentication", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, request } = ta;
	const raw = (method: string, p: string, body?: string, cookie?: string) =>
		request(method, "/api/v1" + p, { rawBody: body, cookie, headers: body ? { "Content-Type": "application/json" } : {} });

	// Health is public; everything else needs a session.
	expectStatus(await raw("GET", "/health"), 200);
	for (const p of ["/accounts", "/journal-entries", "/files", "/auth/me", "/reports/balance-sheet"]) {
		const r = await raw("GET", p);
		assert.equal(r.status, 401, `GET ${p} without session`);
		assert.ok(r.text.includes('"unauthorized"'));
	}
	expectStatus(await raw("GET", "/accounts", undefined, `${SESSION_COOKIE}=forged`), 401);

	// Bad credentials, including an unknown user, get the same vague 401.
	for (const body of ['{"username":"tester","password":"wrong password!"}', '{"username":"nobody","password":"whatever12345"}']) {
		const r = await raw("POST", "/auth/login", body);
		assert.equal(r.status, 401);
		assert.ok(r.text.includes("invalid username or password"), r.text);
	}

	// Good login: hardened cookie, and the session works.
	let r = await raw("POST", "/auth/login", '{"username":"  Tester ","password":"correct horse battery"}');
	expectStatus(r, 200);
	const c = sessionFrom(r);
	assert.deepEqual(c.attrs, ["Path=/", "Max-Age=604800", "HttpOnly", "SameSite=Strict"]);
	const cookie = `${SESSION_COOKIE}=${c.value}`;
	r = await raw("GET", "/auth/me", undefined, cookie);
	expectStatus(r, 200);
	assert.ok(r.text.includes('"username":"tester"'), r.text);
	assert.ok(!("id" in r.json()), "user id must not be exposed");
	assert.equal(r.json().organization.name, "Main books");
	assert.equal(r.json().server_admin, true);

	// Secure flag when behind a TLS-terminating proxy.
	r = await request("POST", "/api/v1/auth/login", {
		rawBody: '{"username":"tester","password":"correct horse battery"}',
		headers: { "Content-Type": "application/json", "X-Forwarded-Proto": "https" },
	});
	const other = sessionFrom(r);
	assert.ok(other.attrs.includes("Secure"), "expected Secure cookie behind https proxy");
	const otherCookie = `${SESSION_COOKIE}=${other.value}`;

	// Audit trail: entries record who posted them.
	const post = (p: string, body: unknown) => request("POST", "/api/v1" + p, { body, cookie });
	expectStatus(await post("/accounts", { code: "1000", name: "Bank CAD", type: "asset", currency: "CAD" }), 201);
	expectStatus(await post("/accounts", { code: "4000", name: "Sales", type: "revenue", currency: "CAD" }), 201);
	r = await post("/journal-entries", entry("2026-10-01", "Sale", dr("1000", 100), cr("4000", 100)));
	expectStatus(r, 201);
	assert.equal(r.json().created_by, "tester");

	// Password change: validates, keeps this session, ends the others.
	expectStatus(await raw("POST", "/auth/password", '{"current_password":"nope","new_password":"abc"}', cookie), 422);
	expectStatus(await raw("POST", "/auth/password", '{"current_password":"correct horse battery","new_password":"a much better passphrase"}', cookie), 204);
	expectStatus(await raw("GET", "/auth/me", undefined, cookie), 200);
	expectStatus(await raw("GET", "/auth/me", undefined, otherCookie), 401);

	// Logout ends the session server-side and clears the cookie.
	r = await raw("POST", "/auth/logout", undefined, cookie);
	expectStatus(r, 204);
	assert.equal(sessionFrom(r).header, `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
	expectStatus(await raw("GET", "/auth/me", undefined, cookie), 401);

	// Disabled users cannot log in and lose existing sessions.
	r = await raw("POST", "/auth/login", '{"username":"tester","password":"a much better passphrase"}');
	const c2 = `${SESSION_COOKIE}=${sessionFrom(r).value}`;
	await setUserActive(app, "tester", false);
	expectStatus(await raw("GET", "/auth/me", undefined, c2), 401);
	expectStatus(await raw("POST", "/auth/login", '{"username":"tester","password":"a much better passphrase"}'), 401);
	await setUserActive(app, "tester", true);

	// Users can't be deleted (audit trail), and passwords are not stored in clear.
	await assert.rejects(app.db.query(`DELETE FROM users`));
	const hash = (await app.db.query(`SELECT password_hash FROM users WHERE username = 'tester'`)).rows[0].password_hash as string;
	assert.match(hash, /^\$2[aby]\$12\$/);

	// Validation of new users.
	await assert.rejects(createUser(app, "Bad Name!", "long enough password"));
	await assert.rejects(createUser(app, "bob", "123"));
	await createUser(app, "pin", "1234"); // a 4-digit PIN is enough

	// Rate limiting: after repeated failures even the right password is refused.
	for (let i = 0; i < LOGIN_MAX_FAILURES; i++) {
		await raw("POST", "/auth/login", '{"username":"tester","password":"wrong wrong wrong"}');
	}
	expectStatus(await raw("POST", "/auth/login", '{"username":"tester","password":"a much better passphrase"}'), 429);

	// The per-username limit also holds when attempts come from many
	// addresses (simulated by clearing the per-address limiter).
	for (let i = LOGIN_MAX_FAILURES; i < LOGIN_MAX_FAILURES_PER_USER; i += LOGIN_MAX_FAILURES) {
		app.logins = new LoginLimiter();
		for (let j = 0; j < LOGIN_MAX_FAILURES; j++) {
			await raw("POST", "/auth/login", '{"username":"tester","password":"wrong wrong wrong"}');
		}
	}
	app.logins = new LoginLimiter();
	expectStatus(await raw("POST", "/auth/login", '{"username":"tester","password":"a much better passphrase"}'), 429);

	// A 4-digit PIN logs in (another user, so the limits above don't apply).
	expectStatus(await raw("POST", "/auth/login", '{"username":"pin","password":"1234"}'), 200);

	// Guesses sent all at once don't each slip under the limit: an attempt counts from when it starts.
	app.ipLogins = new LoginLimiter(1000);
	const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => raw("POST", "/auth/login", JSON.stringify({ username: "pin", password: String(5000 + i) }))));
	const checked = burst.filter((r) => r.status === 401).length;
	assert.ok(checked >= 1 && checked <= LOGIN_MAX_FAILURES, `${checked} of 40 simultaneous guesses were checked`);
	assert.equal(burst.filter((r) => r.status === 429).length, 40 - checked);
	// Something that can't be a username is refused without being kept or checked.
	const before = Date.now();
	expectStatus(await raw("POST", "/auth/login", JSON.stringify({ username: "x".repeat(200_000), password: "y" })), 401);
	expectStatus(await raw("POST", "/auth/login", JSON.stringify({ username: "pin", password: "9".repeat(5000) })), 401);
	assert.ok(Date.now() - before < 250, "no password hash was computed for them");
	// One address working through many usernames is stopped by the per-address limit, but not when that
	// address is this machine's own: behind a reverse proxy every client comes from 127.0.0.1, and a
	// shared limit there would let anyone lock everyone out. (These requests come from 127.0.0.1.)
	app.ipLogins = new LoginLimiter(3);
	for (const u of ["a1", "a2", "a3", "a4"]) expectStatus(await raw("POST", "/auth/login", JSON.stringify({ username: u, password: "wrong wrong" })), 401);
	const perAddress = new LoginLimiter(3);
	for (let i = 0; i < 3; i++) {
		assert.equal(perAddress.begin("203.0.113.9"), true);
		perAddress.end("203.0.113.9", "failed");
	}
	assert.equal(perAddress.begin("203.0.113.9"), false);
	assert.equal(perAddress.begin("203.0.113.10"), true);
});

test("hashes from the Go version keep working", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	// Written by golang.org/x/crypto/bcrypt (cost 12) for "correct horse battery".
	const goHash = "$2a$12$4nK2BHvfnf.Q0CwnKdjcPeBANQpCHG9oS0wNubF4F7BDtS2O9s/VG";
	await ta.app.db.query(`INSERT INTO users (username, password_hash) VALUES ('gouser', $1)`, [goHash]);
	const r = await ta.request("POST", "/api/v1/auth/login", { body: { username: "gouser", password: "correct horse battery" } });
	expectStatus(r, 200);
});

test("financial statements", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	await createAccount(ta, "1000", "Bank CAD", "asset", "CAD");
	await createAccount(ta, "1010", "Bank USD", "asset", "USD");
	await createAccount(ta, "1900", "FX clearing CAD", "asset", "CAD");
	await createAccount(ta, "1910", "FX clearing USD", "liability", "USD");
	await createAccount(ta, "2000", "Credit card", "liability", "CAD");
	await createAccount(ta, "3000", "Owner equity", "equity", "CAD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	await createAccount(ta, "4010", "Sales USD", "revenue", "USD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");

	const post = async (date: string, ...lines: Line[]) => expectStatus(await call("POST", "/journal-entries", entry(date, "x", ...lines)), 201);
	await post("2025-12-15", dr("1000", 1000000), cr("3000", 1000000)); // capital 10,000
	await post("2025-12-20", dr("1000", 50000), cr("4000", 50000)); // 2025 sale 500
	await post("2026-02-01", dr("1000", 120000), cr("4000", 120000)); // 2026 sale 1,200
	await post("2026-03-01", dr("6100", 30000), cr("2000", 30000)); // supplies on card 300
	await post("2026-04-01", dr("1010", 80000), cr("4010", 80000)); // USD sale 800
	await post("2026-05-01", dr("1900", 13700), cr("1000", 13700), dr("1910", 10000), cr("1010", 10000)); // swap

	let r = await call("GET", "/reports/balance-sheet?as_of=2026-12-31");
	expectStatus(r, 200);
	let bs = r.json();
	assert.equal(bs.currencies.length, 2);
	const [cad, usd] = bs.currencies;
	// CAD assets: bank 10000+500+1200-137 = 11563; clearing 137 => 11700.
	// Liabilities: card 300. Equity 10000 + net income (500+1200-300=1400) = 11400.
	assert.equal(cad.currency, "CAD");
	assert.equal(cad.total_assets_cents, 1170000);
	assert.equal(cad.total_liabilities_cents, 30000);
	assert.equal(cad.net_income_cents, 140000);
	assert.equal(cad.total_equity_cents, 1140000);
	assert.equal(cad.balanced, true);
	// USD: bank 800-100 = 700; clearing (a liability here) shows -100; equity = net income 800.
	assert.equal(usd.total_assets_cents, 70000);
	assert.equal(usd.total_liabilities_cents, -10000);
	assert.equal(usd.total_equity_cents, 80000);
	assert.equal(usd.balanced, true);

	// Balance sheet as of an earlier date.
	r = await call("GET", "/reports/balance-sheet?as_of=2025-12-31&currency=CAD");
	bs = r.json();
	assert.equal(bs.currencies.length, 1);
	assert.equal(bs.currencies[0].total_assets_cents, 1050000);
	assert.equal(bs.currencies[0].net_income_cents, 50000);

	// Income statement for 2026 only.
	r = await call("GET", "/reports/income-statement?from=2026-01-01&to=2026-12-31");
	expectStatus(r, 200);
	const is = r.json();
	assert.equal(is.currencies.length, 2);
	const c = is.currencies[0];
	assert.equal(c.total_revenue_cents, 120000);
	assert.equal(c.total_expenses_cents, 30000);
	assert.equal(c.net_income_cents, 90000);
	assert.equal(c.revenue.length, 1);
	assert.equal(c.revenue[0].account_code, "4000");
	assert.equal(c.expenses.length, 1);
	assert.equal(is.currencies[1].currency, "USD");
	assert.equal(is.currencies[1].net_income_cents, 80000);
	expectStatus(await call("GET", "/reports/income-statement?from=2026-02-01&to=2026-01-01"), 422);
});

test("update settings API", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;

	// Without the updater's directories the page explains it isn't set up.
	let r = await call("GET", "/system/update");
	expectStatus(r, 200);
	assert.equal(r.json().updater_installed, false);
	assert.equal(r.json().status, null);
	assert.equal(r.json().https, null);
	expectStatus(await call("POST", "/system/update/check"), 409);
	expectStatus(await call("POST", "/system/update/reboot"), 409);

	const root = await mkdtemp(path.join(tmpdir(), "ledger-upd-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	app.update = { config: path.join(root, "config"), status: path.join(root, "status") };
	await mkdir(app.update.config);
	await mkdir(app.update.status);

	r = await call("GET", "/system/update");
	assert.equal(r.json().updater_installed, true);
	assert.equal(r.json().schedule.enabled, false);
	assert.equal(r.json().next_run_at, null);

	const schedule = { enabled: true, days: [6, 0], time: "02:15", timezone: "America/Toronto", reboot: "after_update" };
	r = await call("PUT", "/system/update/schedule", schedule);
	expectStatus(r, 200);
	assert.deepEqual(r.json().schedule, { ...schedule, days: [0, 6], on_startup: false }); // schedules saved before 0.12.1 lack it
	r = await call("PUT", "/system/update/schedule", { ...schedule, on_startup: true });
	assert.equal(r.json().schedule.on_startup, true);
	expectStatus(await call("PUT", "/system/update/schedule", { ...schedule, on_startup: "yes" }), 422);
	r = await call("PUT", "/system/update/schedule", schedule);
	assert.ok(Date.parse(r.json().next_run_at) > Date.now());
	assert.deepEqual(JSON.parse(await readFile(path.join(app.update.config, "schedule.json"), "utf8")).days, [0, 6]);

	r = await call("PUT", "/system/update/schedule", { ...schedule, time: "25:00", timezone: "Nowhere/Land" });
	expectStatus(r, 422);
	assert.equal(r.json().error.details.length, 2);
	expectStatus(await call("PUT", "/system/update/schedule", { ...schedule, extra: true }), 422);

	expectStatus(await call("POST", "/system/update/check"), 202);
	await stat(path.join(app.update.config, "run-now"));
	expectStatus(await call("POST", "/system/update/reboot"), 202);
	await stat(path.join(app.update.config, "reboot-now"));

	// A run in progress blocks another request.
	await writeFile(path.join(app.update.status, "status.json"), JSON.stringify({ state: "running", started_at: new Date().toISOString(), message: "Downloading" }));
	r = await call("GET", "/system/update");
	assert.equal(r.json().status.state, "running");
	assert.equal(r.json().status.installed_version, null); // defaults filled in
	expectStatus(await call("POST", "/system/update/check"), 409);
	expectStatus(await call("POST", "/system/update/reboot"), 409);

	// Requires a session, like everything else.
	expectStatus(await ta.request("GET", "/api/v1/system/update"), 401);
});

test("modules: runtime, UI and management API", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, request } = ta;
	const cookie = `${SESSION_COOKIE}=${ta.token}`;
	const root = await mkdtemp(path.join(tmpdir(), "ledger-modrt-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const hello = path.join(import.meta.dirname, "fixtures", "hello-module");

	// Installed modules (what the root installer leaves behind): the fixture,
	// one that posts entries, and one that fails to load.
	const modules = path.join(root, "modules");
	await cp(hello, path.join(modules, "hello"), { recursive: true });
	await mkdir(path.join(modules, "poster"), { recursive: true });
	await writeFile(path.join(modules, "poster", "ledger-module.json"), JSON.stringify({ id: "poster", name: "Poster", version: "1.0.0", server: "server.mjs" }));
	await writeFile(
		path.join(modules, "poster", "server.mjs"),
		`export default function (ctx) {
			ctx.route("POST", "/sale/:amount", (req) => ctx.ledger.createJournalEntry({
				entry_date: "2026-10-01", description: "Sale via module",
				lines: [{ account_code: "1000", debit_cents: req.params.amount }, { account_code: "4000", credit_cents: Number(req.params.amount) }],
			}, req.user));
			ctx.route("GET", "/boom", () => { throw new ctx.HttpError(418, "teapot"); });
		}`,
	);
	await mkdir(path.join(modules, "configured"), { recursive: true });
	await writeFile(
		path.join(modules, "configured", "ledger-module.json"),
		JSON.stringify({
			id: "configured",
			name: "Configured",
			version: "1.0.0",
			server: "server.mjs",
			settings: {
				fields: [
					{ key: "api_key", label: "API key", type: "secret", required: true },
					{ key: "model", type: "select", options: ["small", { value: "large", label: "Large model" }], default: "small" },
					{ key: "max_tokens", type: "number", min: 1, max: 1000, default: 100 },
					{ key: "enabled", type: "boolean", default: true },
				],
			},
		}),
	);
	await writeFile(
		path.join(modules, "configured", "server.mjs"),
		`let seen = null;
		export default function (ctx) {
			ctx.settings.onChange((v) => { seen = v; });
			ctx.route("GET", "/values", async () => ({ now: await ctx.settings.get(), seen }));
			ctx.route("POST", "/bump", async () => { await ctx.settings.set({ max_tokens: 999 }); return ctx.settings.get(); });
		}`,
	);
	await mkdir(path.join(modules, "broken"), { recursive: true });
	await writeFile(path.join(modules, "broken", "ledger-module.json"), JSON.stringify({ id: "broken", name: "Broken", version: "1.0.0", server: "server.mjs" }));
	await writeFile(path.join(modules, "broken", "server.mjs"), `export default function () { throw new Error("cannot start"); }`);
	// The hello module's migration, as the installer would apply it.
	await app.db.query(`CREATE SCHEMA mod_hello; SET search_path = mod_hello; ${await readFile(path.join(hello, "migrations", "001_notes.sql"), "utf8")} RESET search_path;`);

	app.modules = new ModuleHost(modules);
	await app.modules.loadAll(app);
	assert.equal(app.modules.modules.get("broken")!.error, "cannot start");
	assert.equal(app.modules.modules.get("hello")!.error, null);

	let r0;
	// Module settings: declared fields, secrets never sent back, validated.
	let ms = await call("GET", "/modules/configured/settings");
	expectStatus(ms, 200);
	assert.deepEqual(ms.json().values, { api_key: null, model: "small", max_tokens: 100, enabled: true });
	assert.deepEqual(ms.json().secrets_set, { api_key: false });
	assert.equal(ms.json().fields[1].options[1].label, "Large model");
	expectStatus(await call("GET", "/modules/poster/settings"), 404); // declares none
	expectStatus(await call("PUT", "/modules/configured/settings", { values: { model: "large" } }), 422); // api_key required
	expectStatus(await call("PUT", "/modules/configured/settings", { values: { api_key: "sk-1", max_tokens: 5000 } }), 422);
	expectStatus(await call("PUT", "/modules/configured/settings", { values: { api_key: "sk-1", nope: 1 } }), 422);
	ms = await call("PUT", "/modules/configured/settings", { values: { api_key: "sk-1", model: "large", enabled: false } });
	expectStatus(ms, 200);
	assert.deepEqual(ms.json().values, { api_key: null, model: "large", max_tokens: 100, enabled: false });
	assert.deepEqual(ms.json().secrets_set, { api_key: true });
	let mv = (await call("GET", "/m/configured/values")).json();
	assert.equal(mv.now.api_key, "sk-1"); // the module sees the secret
	assert.equal(mv.seen.model, "large"); // and was told about the change
	// Leaving a secret out keeps it; null resets other fields to their default.
	await call("PUT", "/modules/configured/settings", { values: { model: null } });
	mv = (await call("GET", "/m/configured/values")).json();
	assert.deepEqual([mv.now.api_key, mv.now.model], ["sk-1", "small"]);
	assert.equal((await call("POST", "/m/configured/bump")).json().max_tokens, 999);
	r0 = await call("GET", "/modules");
	assert.deepEqual(
		r0.json().modules.filter((m: any) => m.has_settings).map((m: any) => m.id).sort(),
		["configured", "hello"],
	);

	// The fixture module's API.
	await createAccount(ta, "1000", "Bank CAD", "asset", "CAD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	let r = await call("GET", "/m/hello/summary");
	expectStatus(r, 200);
	assert.equal(r.json().accounts, 2);
	r = await call("GET", "/dashboard");
	assert.deepEqual(
		r.json().todos.map((i: any) => [i.source, i.source_name, i.key, i.closed_at === null]),
		[["hello", "Hello module", "first-note", true]],
	);
	r = await call("POST", "/m/hello/notes", { body: "First note" });
	expectStatus(r, 201);
	assert.equal(r.json().created_by, "tester");
	r = await call("GET", "/dashboard");
	assert.notEqual(r.json().todos[0].closed_at, null); // ticked off by the module
	assert.deepEqual(
		r.json().notifications.map((i: any) => [i.key, i.title, i.body, i.link]),
		[["latest-note", "tester wrote a note", "First note", "/apps/hello"]],
	);
	expectStatus(await call("POST", "/m/hello/notes", { body: "" }), 422);
	r = await call("GET", "/m/hello/notes");
	assert.equal(r.json().data.length, 1);
	expectStatus(await call("DELETE", `/m/hello/notes/${r.json().data[0].id}`), 204);
	expectStatus(await call("DELETE", "/m/hello/notes/999"), 404);
	expectStatus(await call("PUT", "/m/hello/notes"), 405);
	expectStatus(await call("GET", "/m/hello/nope"), 404);
	expectStatus(await call("GET", "/m/broken/anything"), 404);
	expectStatus(await request("GET", "/api/v1/m/hello/summary"), 401); // needs a session

	// Entries posted by a module are validated and attributed like any other.
	r = await call("POST", "/m/poster/sale/2500");
	expectStatus(r, 200);
	assert.equal(r.json().created_by, "tester");
	assert.equal(r.json().totals[0].amount_cents, 2500);
	expectStatus(await call("POST", "/m/poster/sale/0"), 422);
	r = await call("GET", "/m/poster/boom");
	expectStatus(r, 418);
	assert.equal(r.json().error.message, "teapot");

	// The UI: same origin, framable by Ledger only, login required.
	r = await request("GET", "/m/hello/", { cookie });
	expectStatus(r, 200);
	assert.match(r.text, /Hello from a module/);
	assert.match(r.text, /<script src="\/ledger-ui.js" defer><\/script>/); // resizable columns and fields, rate-tag form filling
	assert.equal(r.headers["x-frame-options"], "SAMEORIGIN");
	expectStatus(await request("GET", "/m/hello", { cookie }), 301);
	expectStatus(await request("GET", "/m/hello/some/client/route", { cookie }), 200); // index.html
	expectStatus(await request("GET", "/m/hello/missing.js", { cookie }), 404);
	expectStatus(await request("GET", "/m/hello/..%2F..%2Fledger-module.json", { cookie }), 404);
	expectStatus(await request("GET", "/m/hello/"), 401);
	expectStatus(await request("GET", "/m/poster/", { cookie }), 404); // no UI

	// Management API: preview and add through (fake) GitHub, then remove.
	r = await call("GET", "/modules");
	expectStatus(r, 200);
	assert.deepEqual(r.json().nav.map((n: any) => [n.id, n.label, n.icon, n.icon_path?.slice(0, 8), n.icon_fill, n.icon_url]), [
		["hello", "Hello", null, "M4 5h16v", false, null],
	]);
	assert.equal(r.json().installer_available, false);
	const names = r.json().modules.map((m: { id: string; state: string }) => `${m.id}:${m.state}`).sort();
	assert.deepEqual(names, ["broken:removing", "configured:removing", "hello:removing", "poster:removing"]); // installed but not on the wanted list

	const gh = await fakeGitHub(t);
	process.env.LEDGER_UPDATE_API = gh.base;
	t.after(() => delete process.env.LEDGER_UPDATE_API);
	await gh.publish("someone/ledger-hello", "v1.0.0", hello);
	r = await call("POST", "/modules/preview", { repo: "https://github.com/someone/ledger-hello" });
	expectStatus(r, 200);
	assert.equal(r.json().manifest.id, "hello");
	assert.equal(r.json().tag, "v1.0.0");
	expectStatus(await call("POST", "/modules/preview", { repo: "someone/nothing-here" }), 422);
	expectStatus(await call("POST", "/modules/preview", { repo: "not a repo" }), 422);
	expectStatus(await call("POST", "/modules", { repo: "someone/ledger-hello" }), 409); // updater not set up

	app.update = { config: path.join(root, "config"), status: path.join(root, "status") };
	await mkdir(app.update.config);
	await mkdir(app.update.status);
	r = await call("POST", "/modules", { repo: "someone/ledger-hello" });
	expectStatus(r, 202);
	assert.deepEqual(JSON.parse(await readFile(path.join(app.update.config, "modules.json"), "utf8")), [{ repo: "someone/ledger-hello", id: "hello" }]);
	await stat(path.join(app.update.config, "modules-run-now"));
	const added = r.json().modules.find((m: { repo: string }) => m.repo === "someone/ledger-hello");
	assert.equal(added.state, "running"); // matched to the installed copy by id

	// The repository was renamed on GitHub: point the module at the new name.
	gh.rename("someone/ledger-hello", "someone/hello-module");
	await gh.publish("someone/other", "v1.0.0", hello, async (stage) => {
		const m = JSON.parse(await readFile(path.join(stage, "ledger-module.json"), "utf8"));
		await writeFile(path.join(stage, "ledger-module.json"), JSON.stringify({ ...m, id: "other" }));
	});
	r = await call("PATCH", "/modules/hello", { repo: "https://github.com/someone/hello-module" });
	expectStatus(r, 202);
	assert.deepEqual(JSON.parse(await readFile(path.join(app.update.config, "modules.json"), "utf8")), [{ repo: "someone/hello-module", id: "hello" }]);
	r = await call("PATCH", "/modules/hello", { repo: "someone/other" }); // a different module
	expectStatus(r, 422);
	assert.equal(r.json().error.details[0].message, 'someone/other holds the module "other", not "hello"');
	expectStatus(await call("PATCH", "/modules/hello", { repo: "not a repo" }), 422);
	expectStatus(await call("PATCH", "/modules/nonexistent", { repo: "someone/hello-module" }), 404);

	// Ledger's own repository: only the same GitHub repository (renamed) is accepted.
	process.env.LEDGER_UPDATE_REPO = "mastifdogo/Bookeeping";
	t.after(() => delete process.env.LEDGER_UPDATE_REPO);
	gh.repo("mastifdogo/Bookeeping");
	gh.rename("mastifdogo/Bookeeping", "mastifdogo/ledger");
	r = await call("GET", "/system/update");
	assert.deepEqual(r.json().repo, { current: "mastifdogo/Bookeeping", installed: "mastifdogo/Bookeeping" });
	r = await call("PUT", "/system/update/repo", { repo: "github.com/mastifdogo/ledger" });
	expectStatus(r, 200);
	assert.deepEqual(r.json().repo, { current: "mastifdogo/ledger", installed: "mastifdogo/Bookeeping" });
	r = await call("PUT", "/system/update/repo", { repo: "someone/other" });
	expectStatus(r, 422);
	assert.match(r.text, /different repository/);
	r = await call("PUT", "/system/update/repo", { repo: "mastifdogo/Bookeeping" }); // back to the installed name (GitHub redirects)
	assert.equal(r.json().repo.current, "mastifdogo/ledger"); // GitHub's current spelling is kept

	r = await call("DELETE", "/modules/hello");
	expectStatus(r, 202);
	assert.deepEqual(JSON.parse(await readFile(path.join(app.update.config, "modules.json"), "utf8")), []);
	expectStatus(await call("DELETE", "/modules/nonexistent"), 404);
});

test("dashboard: summary, notifications and to-dos", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	const day = today();

	let r = await call("GET", "/dashboard");
	expectStatus(r, 200);
	assert.deepEqual(r.json(), { summary: { as_of: day, currencies: [] }, notifications: [], todos: [] });

	await createAccount(ta, "1000", "Bank", "asset", "CAD");
	await createAccount(ta, "2000", "Card", "liability", "CAD");
	await createAccount(ta, "3000", "Equity", "equity", "CAD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	await createAccount(ta, "6200", "Rent", "expense", "CAD");
	const post = async (...lines: Line[]) => expectStatus(await call("POST", "/journal-entries", entry(day, "x", ...lines)), 201);
	await post(dr("1000", 500000), cr("3000", 500000));
	await post(dr("1000", 120000), cr("4000", 120000));
	await post(dr("6100", 3000), cr("2000", 3000));
	await post(dr("6200", 90000), cr("1000", 90000));

	r = await call("GET", "/dashboard");
	const [cad] = r.json().summary.currencies;
	assert.equal(cad.currency, "CAD");
	assert.equal(cad.assets_cents, 530000);
	assert.equal(cad.liabilities_cents, 3000);
	assert.equal(cad.net_worth_cents, 527000);
	assert.equal(cad.month.revenue_cents, 120000);
	assert.equal(cad.month.expenses_cents, 93000);
	assert.equal(cad.month.net_income_cents, 27000);
	assert.equal(cad.year.net_income_cents, 27000);
	assert.equal(cad.year.from, day.slice(0, 4) + "-01-01");
	assert.deepEqual(
		cad.top_expenses.map((e: any) => [e.account_code, e.amount_cents]),
		[["6200", 90000], ["6100", 3000]],
	);

	// Posting (as a module would): the same key updates instead of duplicating.
	const n = await postItem(app, "ledger", "notification", { key: "k", title: "Hello", level: "warning", link: "/system" });
	await postItem(app, "ledger", "notification", { key: "k", title: "Hello", level: "warning", link: "/system" });
	await postItem(app, "ledger", "notification", { title: "No key, always new" });
	const later = await postItem(app, "ledger", "todo", { key: "b", title: "Later", due: "2099-01-01" });
	await postItem(app, "ledger", "todo", { key: "a", title: "Sooner", due: "2000-01-01" });
	await postItem(app, "ledger", "notification", { key: "old", title: "Gone", expiresAt: new Date(Date.now() - 1000) });
	r = await call("GET", "/dashboard");
	assert.deepEqual(r.json().notifications.map((i: any) => i.title).sort(), ["Hello", "No key, always new"]);
	assert.deepEqual(r.json().todos.map((i: any) => i.key), ["a", "b"]); // by due date

	// Bad input is a validation error.
	for (const bad of [{ title: "" }, { title: "x", level: "loud" }, { title: "x", link: "https://evil.example" }, { title: "x", link: "//evil.example" }]) {
		await assert.rejects(postItem(app, "ledger", "notification", bad), /validation failed/);
	}
	await assert.rejects(postItem(app, "ledger", "todo", { title: "no key" } as any), /key/);
	await assert.rejects(postItem(app, "ledger", "todo", { key: "x", title: "x", due: "soon" }), /due/);

	// Dismiss a notification; it shows again only if its text changes.
	r = await call("POST", `/dashboard/items/${n.id}/close`);
	expectStatus(r, 200);
	assert.equal(r.json().closed_by, "tester");
	expectStatus(await call("POST", `/dashboard/items/${n.id}/reopen`), 404); // to-dos only
	await postItem(app, "ledger", "notification", { key: "k", title: "Hello", level: "warning", link: "/system" });
	assert.equal((await call("GET", "/dashboard")).json().notifications.length, 1);
	await postItem(app, "ledger", "notification", { key: "k", title: "Hello again" });
	assert.equal((await call("GET", "/dashboard")).json().notifications.length, 2);

	// Complete and reopen a to-do; done ones stay listed, after the open ones.
	expectStatus(await call("POST", `/dashboard/items/${later.id}/close`), 200);
	r = await call("GET", "/dashboard");
	assert.deepEqual(r.json().todos.map((i: any) => [i.key, i.closed_at === null]), [["a", true], ["b", false]]);
	r = await call("POST", `/dashboard/items/${later.id}/reopen`);
	expectStatus(r, 200);
	assert.equal(r.json().closed_at, null);
	expectStatus(await call("POST", "/dashboard/items/999999/close"), 404);
	expectStatus(await call("POST", "/dashboard/items/abc/close"), 404);
	expectStatus(await ta.request("GET", "/api/v1/dashboard"), 401);
});

test("sidebar preferences are per user", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	let r = await call("GET", "/settings/sidebar");
	expectStatus(r, 200);
	assert.deepEqual(r.json(), { items: [] });

	const items = [
		{ id: "module:invoicing", hidden: false },
		{ id: "core:dashboard", hidden: false },
		{ id: "core:files", hidden: true },
	];
	r = await call("PUT", "/settings/sidebar", { items });
	expectStatus(r, 200);
	assert.deepEqual((await call("GET", "/settings/sidebar")).json(), { items });

	// Another user has their own.
	await createUser(ta.app, "other", "1234");
	const login = await ta.request("POST", "/api/v1/auth/login", { body: { username: "other", password: "1234" } });
	const cookie = sessionFrom(login).header.split(";")[0]!;
	assert.deepEqual((await ta.request("GET", "/api/v1/settings/sidebar", { cookie })).json(), { items: [] });

	for (const bad of [
		{ items: [{ id: "core:files" }, { id: "core:files" }] },
		{ items: [{ id: "elsewhere" }] },
		{ items: [{ id: "module:x", hidden: "yes" }] },
		{ items: "nope" },
	]) {
		expectStatus(await call("PUT", "/settings/sidebar", bad), 422);
	}
	expectStatus(await call("PUT", "/settings/sidebar", { items: [], extra: 1 }), 400);
	expectStatus(await call("PUT", "/settings/sidebar", { items: [{ id: "core:files", colour: "red" }] }), 400);
	expectStatus(await call("PUT", "/settings/sidebar", { items: [] }), 200);
	assert.deepEqual((await call("GET", "/settings/sidebar")).json(), { items: [] });
	expectStatus(await ta.request("GET", "/api/v1/settings/sidebar"), 401);
});

test("reconciliation", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "2000", "Visa", "liability", "CAD");
	await createAccount(ta, "3000", "Equity", "equity", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	const post = async (date: string, ...lines: Line[]) => {
		const r = await call("POST", "/journal-entries", entry(date, "x", ...lines));
		expectStatus(r, 201);
		return r.json();
	};
	await post("2026-09-01", dr("1000", 100000), cr("3000", 100000)); // +1000.00
	await post("2026-09-10", dr("6100", 2500), cr("1000", 2500)); // -25.00
	await post("2026-09-20", dr("6100", 4000), cr("2000", 4000)); // card +40.00 owed
	await post("2026-10-05", dr("6100", 1000), cr("1000", 1000)); // after the statement

	// Statement: Sept 30, balance 975.00.
	let r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-09-30", statement_balance_cents: 97500 });
	expectStatus(r, 201);
	let d = r.json();
	const id = d.reconciliation.id;
	assert.equal(d.reconciliation.status, "open");
	assert.equal(d.lines.length, 2); // the October line is after the statement
	assert.deepEqual(d.lines.map((l: any) => l.amount_cents), [100000, -2500]);
	assert.equal(d.difference_cents, 97500);
	expectStatus(await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-09-30", statement_balance_cents: 0 }), 409);

	// Tick the first line: not balanced yet, can't finish.
	const [l1, l2] = d.lines.map((l: any) => l.transaction_id);
	r = await call("POST", `/reconciliations/${id}/cleared`, { clear: [l1] });
	expectStatus(r, 200);
	assert.equal(r.json().difference_cents, -2500);
	expectStatus(await call("POST", `/reconciliations/${id}/finish`), 409);
	r = await call("POST", `/reconciliations/${id}/cleared`, { clear: [l2] });
	assert.equal(r.json().difference_cents, 0);
	assert.equal(r.json().cleared_balance_cents, 97500);
	// Lines of other accounts or after the statement date are refused.
	const visa = (await call("GET", "/accounts/2000/ledger")).json().lines[0].line_id;
	expectStatus(await call("POST", `/reconciliations/${id}/cleared`, { clear: [visa] }), 422);
	r = await call("POST", `/reconciliations/${id}/finish`);
	expectStatus(r, 200);
	assert.equal(r.json().reconciliation.status, "finished");
	assert.equal(r.json().reconciliation.finished_by, "tester");
	expectStatus(await call("POST", `/reconciliations/${id}/cleared`, { unclear: [l1] }), 409);
	expectStatus(await call("DELETE", `/reconciliations/${id}`), 409);

	// Next statement starts from the reconciled balance; cleared lines are gone.
	// An earlier date is asked about first (out_of_order), not taken as it is.
	r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-09-15", statement_balance_cents: 0 });
	expectStatus(r, 409);
	assert.equal(r.json().error.code, "out_of_order");
	r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-10-31", statement_balance_cents: 96500 });
	expectStatus(r, 201);
	d = r.json();
	// A month after the last statement: no gap warning.
	assert.deepEqual([d.previous_statement_date, d.gap_days, d.gap_warning], ["2026-09-30", 31, false]);
	assert.equal(d.opening_balance_cents, 97500);
	assert.equal(d.lines.length, 1);
	assert.equal(d.difference_cents, -1000);
	// Moved two months on, a statement may have been skipped: a warning.
	r = await call("PATCH", `/reconciliations/${d.reconciliation.id}`, { statement_date: "2026-11-30" });
	assert.deepEqual([r.json().previous_statement_date, r.json().gap_days, r.json().gap_warning], ["2026-09-30", 61, true]);
	// The earlier one can't be undone while this one is open; delete this one, then undo.
	expectStatus(await call("POST", `/reconciliations/${id}/undo`), 409);
	expectStatus(await call("DELETE", `/reconciliations/${d.reconciliation.id}`), 204);
	r = await call("POST", `/reconciliations/${id}/undo`);
	expectStatus(r, 200);
	assert.equal(r.json().reconciliation.status, "open");
	r = await call("PATCH", `/reconciliations/${id}`, { statement_date: "2026-09-05" });
	expectStatus(r, 422); // a cleared line is dated after it
	r = await call("PATCH", `/reconciliations/${id}`, { statement_balance_cents: 100000 });
	assert.equal(r.json().difference_cents, 2500);

	// Liability: natural sign (amount owed is positive).
	r = await call("POST", "/reconciliations", { account_code: "2000", statement_date: "2026-09-30", statement_balance_cents: 4000 });
	d = r.json();
	assert.equal(d.lines[0].amount_cents, 4000);
	r = await call("POST", `/reconciliations/${d.reconciliation.id}/cleared`, { clear: [d.lines[0].transaction_id] });
	assert.equal(r.json().difference_cents, 0);

	r = await call("GET", "/reconciliations?account_code=1000");
	assert.equal(r.json().data.length, 1);
	assert.equal((await call("GET", "/reconciliations")).json().data.length, 2);
	expectStatus(await call("GET", "/reconciliations/999"), 404);
	expectStatus(await call("POST", "/reconciliations", { account_code: "nope", statement_date: "2026-09-30", statement_balance_cents: 0 }), 422);
	expectStatus(await call("POST", "/reconciliations", { account_code: "1000" }), 422);
});

test("closing an account moves its lines to another account, keeps reconciled ones with a closing entry, and deactivates it", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "1010", "Old savings", "asset", "CAD");
	await createAccount(ta, "1020", "US account", "asset", "USD");
	await createAccount(ta, "3000", "Equity", "equity", "CAD");
	await createAccount(ta, "6100", "Gas", "expense", "CAD");
	await createAccount(ta, "6110", "Fuel", "expense", "CAD");
	const post = async (date: string, ...lines: Line[]) => expectStatus(await call("POST", "/journal-entries", entry(date, "x", ...lines)), 201);
	await post("2026-09-01", dr("1010", 50000), cr("3000", 50000));
	await post("2026-09-05", dr("6100", 4000), cr("1010", 4000));
	await post("2026-10-05", dr("6100", 3000), cr("1010", 3000));

	// Merging Gas into Fuel: every line moves, nothing is posted, Gas is inactive.
	let p = (await call("GET", "/accounts/6100/close")).json();
	assert.deepEqual([p.line_count, p.ticked_count, p.balance_cents, p.targets[0].code], [2, 0, 7000, "6110"]);
	assert.ok(!p.targets.some((x: any) => x.code === "1020" || x.code === "6100"));
	let r = await call("POST", "/accounts/6100/close", { to_account_code: "6110" });
	expectStatus(r, 200);
	assert.deepEqual([r.json().moved, r.json().kept, r.json().closing_entry_id], [2, 0, null]);
	assert.deepEqual([(await call("GET", "/accounts/6100")).json().balance_cents, (await call("GET", "/accounts/6100")).json().is_active], [0, false]);
	assert.equal((await call("GET", "/accounts/6110")).json().balance_cents, 7000);
	expectStatus(await call("POST", "/accounts/6100/close", { to_account_code: "6110" }), 409);

	// A bank account reconciled to September: the September lines stay, a closing entry moves their balance; October's lines move.
	r = await call("POST", "/reconciliations", { account_code: "1010", statement_date: "2026-09-30", statement_balance_cents: 46000 });
	const rec = r.json();
	await call("POST", `/reconciliations/${rec.reconciliation.id}/cleared`, { clear: rec.lines.map((l: any) => l.transaction_id) });
	// Not while it is in progress, not to another currency, not to an inactive account.
	expectStatus(await call("POST", "/accounts/1010/close", { to_account_code: "1000" }), 409);
	expectStatus(await call("POST", `/reconciliations/${rec.reconciliation.id}/finish`), 200);
	expectStatus(await call("POST", "/accounts/1010/close", { to_account_code: "1020" }), 422);
	expectStatus(await call("POST", "/accounts/1010/close", { to_account_code: "6100" }), 422);
	expectStatus(await call("POST", "/accounts/1010/close", { to_account_code: "1000", bogus: 1 }), 400);
	p = (await call("GET", "/accounts/1010/close")).json();
	assert.deepEqual([p.line_count, p.ticked_count, p.balance_cents, p.ticked_balance_cents], [3, 2, 43000, 46000]);
	r = await call("POST", "/accounts/1010/close", { to_account_code: "1000", entry_date: "2026-11-01" });
	expectStatus(r, 200);
	const done = r.json();
	assert.deepEqual([done.moved, done.kept], [1, 2]);
	const closing = (await call("GET", `/journal-entries/${done.closing_entry_id}`)).json();
	assert.deepEqual(closing.lines.map((l: any) => [l.account_code, l.debit_cents, l.credit_cents]), [["1010", 0, 46000], ["1000", 46000, 0]]);
	assert.equal(closing.entry_date, "2026-11-01");
	assert.equal((await call("GET", "/accounts/1010")).json().balance_cents, 0);
	assert.equal((await call("GET", "/accounts/1000")).json().balance_cents, 43000);
	// The reconciliation still holds.
	assert.equal((await call("GET", `/reconciliations/${rec.reconciliation.id}`)).json().difference_cents, 0);

	// Only deactivating: the lines stay.
	await post("2026-10-06", dr("6110", 100), cr("1000", 100));
	r = await call("POST", "/accounts/6110/close", {});
	expectStatus(r, 200);
	assert.equal(r.json().moved, 0);
	assert.equal((await call("GET", "/accounts/6110")).json().balance_cents, 7100);
});

test("bills: created, paid in parts, changed while unpaid, voided only when nothing is paid", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "1010", "US account", "asset", "USD");
	await createAccount(ta, "3000", "Equity", "equity", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	await createAccount(ta, "6200", "Repairs", "expense", "CAD");
	expectStatus(await call("POST", "/journal-entries", entry("2026-09-01", "Opening", dr("1000", 100000), cr("3000", 100000))), 201);
	const hydro = (await call("POST", "/entities", { name: "Hydro One", is_vendor: true })).json();
	const acme = (await call("POST", "/entities", { name: "Acme", is_customer: true })).json();
	const staples = (await call("POST", "/entities", { name: "Staples", is_vendor: true })).json();

	// Refused: not a vendor, no lines, a total of zero, an account payable as a line, a due date before the bill, another currency.
	const base = { entity_id: hydro.id, number: "INV-1", bill_date: "2026-10-01", due_date: "2026-10-31", lines: [{ account_code: "6100", amount_cents: 8000 }, { account_code: "6200", amount_cents: 2000, memo: "fuse" }] };
	expectStatus(await call("POST", "/bills", { ...base, entity_id: acme.id }), 422);
	expectStatus(await call("POST", "/bills", { ...base, lines: [] }), 422);
	expectStatus(await call("POST", "/bills", { ...base, lines: [{ account_code: "6100", amount_cents: 500 }, { account_code: "6200", amount_cents: -500 }] }), 422);
	expectStatus(await call("POST", "/bills", { ...base, due_date: "2026-09-01" }), 422);
	expectStatus(await call("POST", "/bills", { ...base, lines: [{ account_code: "1010", amount_cents: 500 }, { account_code: "6100", amount_cents: 500 }] }), 422);
	expectStatus(await call("POST", "/bills", { ...base, extra: 1 }), 400);

	let r = await call("POST", "/bills", base);
	expectStatus(r, 201);
	let b = r.json();
	assert.deepEqual([b.status, b.total_cents, b.paid_cents, b.left_cents, b.currency, b.vendor.name, b.description], ["open", 10000, 0, 10000, "CAD", "Hydro One", "Bill INV-1 - Hydro One"]);
	assert.deepEqual(b.lines.map((l: any) => [l.account_code, l.amount_cents, l.memo]), [["6100", 8000, ""], ["6200", 2000, "fuse"]]);
	const id = b.id;
	// The entry: the lines debited, Hydro's own account credited; tagged unpaid.
	let e = (await call("GET", `/journal-entries/${b.entry_id}`)).json();
	const own = e.lines.find((l: any) => l.credit_cents === 10000).account_code;
	assert.equal((await call("GET", `/accounts/${own}`)).json().balance_cents, -10000);
	assert.ok(e.tags.some((x: any) => x.tag === "unpaid"));
	// The same number for the same vendor is refused; another vendor may have it.
	expectStatus(await call("POST", "/bills", base), 409);
	expectStatus(await call("POST", "/bills", { ...base, entity_id: staples.id, number: "inv-1", due_date: null }), 201);

	// Changed while unpaid: amounts in place (same lines), then a line added (reposted).
	r = await call("PATCH", `/bills/${id}`, { lines: [{ account_code: "6100", amount_cents: 9000 }, { account_code: "6200", amount_cents: 2000, memo: "fuse" }], memo: "checked" });
	expectStatus(r, 200);
	b = r.json();
	assert.deepEqual([b.total_cents, b.memo, b.entry_id], [11000, "checked", e.id]);
	r = await call("PATCH", `/bills/${id}`, { lines: [{ account_code: "6100", amount_cents: 9000 }, { account_code: "6200", amount_cents: 2000 }, { account_code: "6200", amount_cents: 1000 }], reason: "late fee" });
	expectStatus(r, 200);
	b = r.json();
	assert.equal(b.total_cents, 12000);
	assert.notEqual(b.entry_id, e.id);
	assert.equal((await call("GET", `/journal-entries/${e.id}`)).json().reversed_by_id !== null, true);
	assert.equal((await call("GET", `/accounts/${own}`)).json().balance_cents, -12000);

	// Paid in parts: no more than is left, from a bank account in the bill's currency.
	expectStatus(await call("POST", `/bills/${id}/payments`, { account_code: "1000", entry_date: "2026-10-10", amount_cents: 20000 }), 422);
	expectStatus(await call("POST", `/bills/${id}/payments`, { account_code: "1010", entry_date: "2026-10-10", amount_cents: 1000 }), 422);
	r = await call("POST", `/bills/${id}/payments`, { account_code: "1000", entry_date: "2026-10-10", amount_cents: 5000 });
	expectStatus(r, 200);
	b = r.json();
	assert.deepEqual([b.status, b.paid_cents, b.left_cents, b.payments.length], ["partially_paid", 5000, 7000, 1]);
	assert.ok((await call("GET", `/journal-entries/${b.entry_id}`)).json().tags.some((x: any) => x.tag === "partially_paid"));
	// Now its lines, vendor and date can't change; its memo and due date can.
	expectStatus(await call("PATCH", `/bills/${id}`, { lines: [{ account_code: "6100", amount_cents: 12000 }] }), 409);
	expectStatus(await call("PATCH", `/bills/${id}`, { bill_date: "2026-10-02" }), 409);
	expectStatus(await call("PATCH", `/bills/${id}`, { due_date: "2026-11-15" }), 200);
	// And it can't be voided.
	expectStatus(await call("POST", `/bills/${id}/void`, { reason: "duplicate" }), 409);

	// An entry already in the books pays the rest.
	const pay = (await call("POST", "/journal-entries", { ...entry("2026-10-20", "Cheque 101", dr(own, 7000), cr("1000", 7000)), entity_id: hydro.id })).json();
	r = await call("POST", `/bills/${id}/payments`, { entry_id: pay.id });
	expectStatus(r, 200);
	b = r.json();
	assert.deepEqual([b.status, b.left_cents], ["paid", 0]);
	expectStatus(await call("POST", `/bills/${id}/payments`, { account_code: "1000", entry_date: "2026-10-21", amount_cents: 1 }), 409);
	assert.equal((await call("GET", `/accounts/${own}`)).json().balance_cents, 0);

	// Lists: by status and vendor.
	const list = async (q: string) => (await call("GET", `/bills?${q}`)).json().data.map((x: any) => x.id);
	assert.deepEqual(await list(`status=paid`), [id]);
	assert.equal((await list(`status=open`)).length, 1);
	assert.deepEqual(await list(`entity_id=${hydro.id}`), [id]);
	expectStatus(await call("GET", "/bills?status=nope"), 422);

	// Payments taken off: open again, and then it can be voided (the entry reversed).
	for (const p of b.payments) expectStatus(await call("DELETE", `/bills/${id}/payments/${p.entry_id}`), 200);
	b = (await call("GET", `/bills/${id}`)).json();
	assert.deepEqual([b.status, b.paid_cents], ["open", 0]);
	r = await call("POST", `/bills/${id}/void`, { reason: "duplicate" });
	expectStatus(r, 200);
	b = r.json();
	assert.deepEqual([b.status, b.void_reason, b.voided_by, b.left_cents], ["void", "duplicate", "tester", 0]);
	assert.equal((await call("GET", `/journal-entries/${b.void_entry_id}`)).json().reverses_id, b.entry_id);
	expectStatus(await call("POST", `/bills/${id}/payments`, { account_code: "1000", entry_date: "2026-10-21", amount_cents: 1 }), 409);
	expectStatus(await call("PATCH", `/bills/${id}`, { memo: "x" }), 409);
	expectStatus(await call("POST", `/bills/${id}/void`), 409);
	// Void, its number is free again.
	expectStatus(await call("POST", "/bills", base), 201);
	expectStatus(await call("GET", "/bills/999999"), 404);

	// Overdue: past its due date and not paid.
	r = await call("POST", "/bills", { entity_id: staples.id, bill_date: "2020-01-01", due_date: "2020-01-31", lines: [{ account_code: "6100", amount_cents: 100 }] });
	assert.equal(r.json().overdue, true);
	assert.ok((await list("status=overdue")).includes(r.json().id));
});

test("bills: a module enters, pays and voids bills with ctx.bills and hears every change", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "3000", "Equity", "equity", "CAD");
	await createAccount(ta, "6100", "Utilities", "expense", "CAD");
	expectStatus(await call("POST", "/journal-entries", entry("2026-09-01", "Opening", dr("1000", 100000), cr("3000", 100000))), 201);
	await loadModules(t, app, {
		autobills: {
			manifest: {},
			code: `export default function (ctx) {
				const heard = [];
				ctx.bills.onChange((c) => heard.push(c.action + ":" + (c.module_id ?? "person")));
				ctx.route("POST", "/run", async (req) => {
					const vendor = await ctx.entities.ensure("Hydro One", "vendor");
					const b = await ctx.bills.create({ entity_id: vendor.id, number: "H-77", bill_date: "2026-10-01", due_date: "2026-10-15",
						lines: [{ account_code: "6100", amount_cents: "12345" }] }, req.user);
					const half = await ctx.bills.pay(b.id, { account_code: "1000", entry_date: "2026-10-05", amount_cents: 5000 }, req.user);
					let refused = "";
					try { await ctx.bills.void(b.id, { reason: "test" }, req.user); } catch (err) { refused = err.message; }
					const open = await ctx.bills.list({ status: "open", entity_id: vendor.id });
					return { href: b.href, created_by: b.module_id, half: [half.status, half.left_cents], refused, open: open.map((x) => x.id) };
				});
				ctx.route("GET", "/heard", async () => heard);
			}`,
		},
	});
	let r = await call("POST", "/m/autobills/run", {});
	expectStatus(r, 200);
	const out = r.json();
	assert.match(out.href, /^\/bills\/\d+$/);
	assert.deepEqual([out.created_by, out.half, out.open.length], ["autobills", ["partially_paid", 7345], 1]);
	assert.match(out.refused, /payments/);
	// A person pays the rest on the Bills page: the module hears it too.
	const id = out.open[0];
	expectStatus(await call("POST", `/bills/${id}/payments`, { account_code: "1000", entry_date: "2026-10-09", amount_cents: 7345 }), 200);
	await new Promise((res) => setTimeout(res, 50));
	assert.deepEqual((await call("GET", "/m/autobills/heard")).json(), ["created:autobills", "paid:autobills", "paid:person"]);
});

test("reconciliation: a statement before the last one is reconciled once the date is confirmed", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "3000", "Equity", "equity", "CAD");
	const post = async (date: string, ...lines: Line[]) => expectStatus(await call("POST", "/journal-entries", entry(date, "x", ...lines)), 201);
	await post("2026-09-10", dr("1000", 50000), cr("3000", 50000));

	let r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-09-30", statement_balance_cents: 50000 });
	const sept = r.json().reconciliation.id;
	await call("POST", `/reconciliations/${sept}/cleared`, { clear: r.json().lines.map((l: any) => l.transaction_id) });
	expectStatus(await call("POST", `/reconciliations/${sept}/finish`), 200);

	// Entered late: an August line, reconciled after September.
	await post("2026-08-15", dr("1000", 2000), cr("3000", 2000));
	r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-08-31", statement_balance_cents: 2000 });
	expectStatus(r, 409);
	assert.equal(r.json().error.code, "out_of_order");
	r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-08-31", statement_balance_cents: 2000, out_of_order: true });
	expectStatus(r, 201);
	let d = r.json();
	// Its opening balance counts only statements up to its own date, not September's.
	assert.equal(d.opening_balance_cents, 0);
	assert.deepEqual(d.lines.map((l: any) => l.amount_cents), [2000]);
	const aug = d.reconciliation.id;
	// Keeping or confirming its date isn't asked about again; another earlier date is.
	expectStatus(await call("PATCH", `/reconciliations/${aug}`, { statement_balance_cents: 2000 }), 200);
	expectStatus(await call("PATCH", `/reconciliations/${aug}`, { statement_date: "2026-08-30" }), 409);
	expectStatus(await call("PATCH", `/reconciliations/${aug}`, { statement_date: "2026-08-30", out_of_order: true }), 200);
	r = await call("POST", `/reconciliations/${aug}/cleared`, { clear: [d.lines[0].transaction_id] });
	assert.equal(r.json().difference_cents, 0);
	expectStatus(await call("POST", `/reconciliations/${aug}/finish`), 200);
	// September's opening now includes August.
	assert.equal((await call("GET", `/reconciliations/${sept}`)).json().opening_balance_cents, 2000);
	// The one finished last can be undone, though September is later.
	r = await call("POST", `/reconciliations/${aug}/undo`);
	expectStatus(r, 200);
	assert.equal(r.json().reconciliation.status, "open");
});

test("reconciliation: a credit card can be finished with a bill for its balance, paid later with Pay bill", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "2100", "Visa", "liability", "CAD");
	await createAccount(ta, "3000", "Equity", "equity", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	expectStatus(await call("POST", "/journal-entries", entry("2026-09-01", "Opening", dr("1000", 100000), cr("3000", 100000))), 201);
	expectStatus(await call("POST", "/journal-entries", entry("2026-09-12", "Paper", dr("6100", 2500), cr("2100", 2500))), 201);
	const bank = (await call("POST", "/entities", { name: "Big Bank", is_vendor: true })).json();
	const customer = (await call("POST", "/entities", { name: "Acme", is_customer: true })).json();

	let r = await call("POST", "/reconciliations", { account_code: "2100", statement_date: "2026-09-30", statement_balance_cents: 2500 });
	const id = r.json().reconciliation.id;
	expectStatus(await call("POST", `/reconciliations/${id}/cleared`, { clear: r.json().lines.map((l: any) => l.transaction_id) }), 200);
	const bill = { entity_id: bank.id, entry_date: "2026-10-05", amount_cents: 2500 };
	// Refused, and nothing finished: a date on or before the statement, no amount, someone who isn't a vendor, an unknown field.
	expectStatus(await call("POST", `/reconciliations/${id}/finish`, { bill: { ...bill, entry_date: "2026-09-30" } }), 422);
	expectStatus(await call("POST", `/reconciliations/${id}/finish`, { bill: { ...bill, amount_cents: 0 } }), 422);
	expectStatus(await call("POST", `/reconciliations/${id}/finish`, { bill: { ...bill, entity_id: customer.id } }), 422);
	expectStatus(await call("POST", `/reconciliations/${id}/finish`, { bill: { ...bill, due: "2026-10-20" } }), 400);
	assert.equal((await call("GET", `/reconciliations/${id}`)).json().reconciliation.status, "open");

	r = await call("POST", `/reconciliations/${id}/finish`, { bill });
	expectStatus(r, 200);
	assert.equal(r.json().reconciliation.status, "finished");
	const e = (await call("GET", `/journal-entries/${r.json().bill_entry_id}`)).json();
	assert.deepEqual([e.entry_date, e.entity.id, e.description], ["2026-10-05", bank.id, "Visa statement of September 30, 2026 - Big Bank"]);
	// It is a bill like any other, on the Bills page.
	const made = (await call("GET", `/bills/${r.json().bill_id}`)).json();
	assert.deepEqual([made.entry_id, made.status, made.total_cents, made.vendor.id], [e.id, "open", 2500, bank.id]);
	// The card is cleared and the balance waits in the vendor's own account under accounts payable.
	assert.equal((await call("GET", "/accounts/2100")).json().balance_cents, 0);
	const own = e.lines.find((l: any) => l.account_code !== "2100");
	assert.equal(own.credit_cents, 2500);
	assert.equal((await call("GET", `/accounts/${own.account_code}`)).json().balance_cents, -2500);
	// Pay bill pays it from the bank.
	expectStatus(await call("POST", `/entities/${bank.id}/payments`, { role: "vendor", account_code: "1000", entry_date: "2026-10-06", amount_cents: 2500 }), 201);
	assert.equal((await call("GET", `/accounts/${own.account_code}`)).json().balance_cents, 0);

	// Only for a liability account: not a bank account.
	r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-09-30", statement_balance_cents: 100000 });
	const id2 = r.json().reconciliation.id;
	expectStatus(await call("POST", `/reconciliations/${id2}/cleared`, { clear: r.json().lines.map((l: any) => l.transaction_id) }), 200);
	r = await call("POST", `/reconciliations/${id2}/finish`, { bill });
	expectStatus(r, 422);
	assert.match(JSON.stringify(r.json()), /credit card or other liability/);
});

test("reconciliation: debits and credits, and finishing with a difference posts it to Unreconciled", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "3000", "Equity", "equity", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	expectStatus(await call("POST", "/journal-entries", entry("2026-09-01", "Opening", dr("1000", 100000), cr("3000", 100000))), 201);
	expectStatus(await call("POST", "/journal-entries", entry("2026-09-12", "Paper", dr("6100", 2500), cr("1000", 2500))), 201);
	expectStatus(await call("POST", "/journal-entries", entry("2026-09-20", "Cheque not cashed yet", dr("6100", 4000), cr("1000", 4000))), 201);

	// The statement says 965.00: the books are 10.00 short of it (a fee nobody entered).
	let r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-09-30", statement_balance_cents: 96500 });
	let d = r.json();
	const id = d.reconciliation.id;
	const [opening, paper] = d.lines.map((l: any) => l.transaction_id);
	r = await call("POST", `/reconciliations/${id}/cleared`, { clear: [opening, paper] });
	d = r.json();
	// Debits and credits, ticked and not.
	assert.deepEqual(d.totals, {
		cleared: { debit_count: 1, debit_cents: 100000, credit_count: 1, credit_cents: 2500 },
		uncleared: { debit_count: 0, debit_cents: 0, credit_count: 1, credit_cents: 4000 },
	});
	assert.equal(d.difference_cents, -1000);
	r = await call("POST", `/reconciliations/${id}/finish`);
	expectStatus(r, 409);
	assert.match(r.json().error.message, /post it to Unreconciled/);
	expectStatus(await call("POST", `/reconciliations/${id}/finish`, { post_difference: "yes" }), 400);

	// Finishing with post_difference posts the 10.00 against Ledger's own Unreconciled clearing account and ticks it.
	r = await call("POST", `/reconciliations/${id}/finish`, { post_difference: true });
	expectStatus(r, 200);
	d = r.json();
	assert.deepEqual([d.reconciliation.status, d.difference_cents, d.cleared_balance_cents], ["finished", 0, 96500]);
	const posted = d.lines.find((l: any) => l.description.startsWith("Reconciliation difference"));
	assert.deepEqual([posted.entry_date, posted.amount_cents, posted.cleared], ["2026-09-30", -1000, true]);
	assert.deepEqual(d.totals.cleared, { debit_count: 1, debit_cents: 100000, credit_count: 2, credit_cents: 3500 });
	// The cheque not on the statement isn't ticked: its line moves from the bank to Unreconciled, with a to-do and a danger notice.
	assert.equal(d.lines.find((l: any) => l.description === "Cheque not cashed yet"), undefined);
	const unrec = (await call("GET", "/accounts?include_inactive=true")).json().data.find((a: any) => a.module_id === "ledger");
	assert.deepEqual([unrec.code, unrec.name, unrec.kind, unrec.module_key, unrec.hidden, unrec.balance_cents], ["CLR-LEDGER-UNRECONCILED", "Unreconciled", "clearing", "unreconciled", true, 1000 - 4000]);
	assert.equal((await call("GET", "/accounts/1000")).json().balance_cents, 100000 - 2500 - 1000);
	const cheque = (await call("GET", "/journal-entries?limit=50")).json().data.find((e: any) => e.description === "Cheque not cashed yet");
	let je = (await call("GET", `/journal-entries/${cheque.id}`)).json();
	assert.deepEqual(je.lines.map((l: any) => [l.account_code, l.unreconciled ?? false]), [["6100", false], [unrec.code, true]]);
	assert.deepEqual(je.moves.map((m: any) => [m.line_number, m.from_code, m.to_code, m.reconciliation_id, m.changed_by]), [[2, "1000", unrec.code, id, "tester"]]);
	let dash = (await call("GET", "/dashboard")).json();
	const openTodos = () => dash.todos.filter((x: any) => x.source === "ledger" && x.key.startsWith("unreconciled-") && !x.closed_at);
	assert.equal(openTodos().length, 2);
	assert.ok(openTodos().every((x: any) => x.level === "danger"));
	assert.ok(openTodos().some((x: any) => x.link === `/journal/${cheque.id}` && /Moved from 1000 Chequing/.test(x.body)));
	const notice = () => dash.notifications.find((x: any) => x.source === "ledger" && x.key === "unreconciled");
	assert.equal(notice()?.level, "danger");
	assert.match(notice().title, /Danger: unreconciled transactions/);
	assert.deepEqual((await call("GET", "/unreconciled")).json().data, [{ code: unrec.code, name: "Unreconciled", currency: "CAD", balance_cents: -3000, line_count: 2 }]);
	// A line ticked on a reconciliation can't move, and only lines in Unreconciled can be moved this way.
	expectStatus(await call("PATCH", `/journal-entries/${cheque.id}/lines/1/account`, { account_code: "1000" }), 409);
	expectStatus(await call("PATCH", `/journal-entries/${cheque.id}/lines/2/account`, { account_code: "nope" }), 422);
	// The cheque clears in October: it moves back to the bank, and its to-do closes.
	r = await call("PATCH", `/journal-entries/${cheque.id}/lines/2/account`, { account_code: "1000", reason: "cashed in October" });
	expectStatus(r, 200);
	assert.deepEqual(r.json().lines.map((l: any) => l.account_code), ["6100", "1000"]);
	dash = (await call("GET", "/dashboard")).json();
	assert.equal(openTodos().length, 1);

	// Next statement: two lines the AI read aren't in the books and make up exactly the difference, so each gets its own entry.
	r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-10-31", statement_balance_cents: 91800 });
	d = r.json();
	const id2 = d.reconciliation.id;
	await call("POST", `/reconciliations/${id2}/cleared`, { clear: [d.lines[0].transaction_id] }); // the cheque cleared in October
	const reading = {
		read_at: "2026-11-01T00:00:00Z",
		model: "test",
		period_start: "2026-10-01",
		end_date: "2026-10-31",
		opening_balance_cents: 96500,
		closing_balance_cents: 91800,
		adds_up: true,
		lines: [
			{ date: "2026-10-03", description: "CHQ 12", amount_cents: -4000 },
			{ date: "2026-10-05", description: "SERVICE FEE", amount_cents: -500 },
			{ date: "2026-11-02", description: "NSF CHARGE", amount_cents: -200 },
		],
		matched: [[d.lines[0].transaction_id, 0]],
		unmatched: [1, 2],
	};
	await app.db.query(`UPDATE reconciliations SET reading = $2::jsonb WHERE id = $1`, [id2, JSON.stringify(reading)]);
	r = await call("POST", `/reconciliations/${id2}/finish`, { post_difference: true });
	expectStatus(r, 200);
	d = r.json();
	const mine = d.lines.filter((l: any) => l.description.startsWith("Not in the books"));
	// A line dated after the statement is posted on the statement date.
	assert.deepEqual(
		mine.map((l: any) => [l.entry_date, l.description, l.amount_cents, l.cleared]),
		[
			["2026-10-05", "Not in the books: SERVICE FEE", -500, true],
			["2026-10-31", "Not in the books: NSF CHARGE", -200, true],
		],
	);
	assert.equal((await call("GET", `/accounts/${unrec.code}`)).json().balance_cents, 1700);

	// Moving everything out of Unreconciled closes the to-dos and the notice.
	for (const e of (await call("GET", `/journal-entries?account_code=${unrec.code}&limit=50`)).json().data) {
		const n = e.lines.find((l: any) => l.account_code === unrec.code).line_number;
		expectStatus(await call("PATCH", `/journal-entries/${e.id}/lines/${n}/account`, { account_code: "6100" }), 200);
	}
	dash = (await call("GET", "/dashboard")).json();
	assert.deepEqual([openTodos().length, notice()], [0, undefined]);
	assert.deepEqual((await call("GET", "/unreconciled")).json().data, []);

	// Undoing a reconciliation brings back the lines it moved.
	expectStatus(await call("POST", "/journal-entries", entry("2026-11-10", "Cheque 13", dr("6100", 3000), cr("1000", 3000))), 201);
	r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-11-30", statement_balance_cents: 91800 });
	const id3 = r.json().reconciliation.id;
	expectStatus(await call("POST", `/reconciliations/${id3}/finish`), 200);
	assert.equal((await call("GET", `/accounts/${unrec.code}`)).json().balance_cents, -3000);
	r = await call("POST", `/reconciliations/${id3}/undo`);
	expectStatus(r, 200);
	assert.deepEqual(r.json().lines.map((l: any) => [l.description, l.cleared]), [["Cheque 13", false]]);
	assert.equal((await call("GET", `/accounts/${unrec.code}`)).json().balance_cents, 0);
	dash = (await call("GET", "/dashboard")).json();
	assert.equal(notice(), undefined);

	// An entry's date can change (logged with the old and new date), unless a line of it is ticked on a reconciliation.
	const c13 = (await call("GET", "/journal-entries?limit=50")).json().data.find((e: any) => e.description === "Cheque 13");
	r = await call("PATCH", `/journal-entries/${c13.id}/date`, { entry_date: "2026-11-12", reason: "dated the 12th" });
	expectStatus(r, 200);
	assert.equal(r.json().entry_date, "2026-11-12");
	assert.deepEqual(r.json().date_changes.map((x: any) => [x.old_date, x.new_date, x.reason, x.changed_by]), [["2026-11-10", "2026-11-12", "dated the 12th", "tester"]]);
	expectStatus(await call("PATCH", `/journal-entries/${c13.id}/date`, { entry_date: "2026-11-12" }), 422);
	expectStatus(await call("PATCH", `/journal-entries/${c13.id}/date`, { entry_date: "2026-02-30" }), 422);
	await call("POST", `/reconciliations/${id3}/cleared`, { clear: [r.json().lines.find((l: any) => l.account_code === "1000").id] });
	r = await call("PATCH", `/journal-entries/${c13.id}/date`, { entry_date: "2026-11-13" });
	expectStatus(r, 409);
	assert.match(r.json().error.message, /ticked on the reconciliation to 2026-11-30; untick it there/);

	// Accounts receivable (an asset) and accounts payable (a liability) are tagged like bank accounts.
	r = await call("POST", "/accounts", { code: "1250", name: "Trade debtors", type: "asset", currency: "CAD", description: "", kind: "receivable" });
	expectStatus(r, 201);
	assert.equal(r.json().kind, "receivable");
	expectStatus(await call("POST", "/accounts", { code: "2050", name: "Trade creditors", type: "liability", currency: "CAD", description: "", kind: "payable" }), 201);
	expectStatus(await call("POST", "/accounts", { code: "2051", name: "Wrong side", type: "liability", currency: "CAD", description: "", kind: "receivable" }), 422);
	expectStatus(await call("PATCH", "/accounts/1250", { kind: "payable" }), 422);

	// Clearing accounts are hidden unless shown; other accounts aren't.
	r = await call("POST", "/accounts", { code: "1950", name: "Transfers in transit", type: "asset", currency: "CAD", description: "", kind: "clearing" });
	assert.equal(r.json().hidden, true);
	assert.equal((await call("GET", "/accounts/1000")).json().hidden, false);
	r = await call("PATCH", "/accounts/1950", { hidden: false });
	expectStatus(r, 200);
	assert.equal(r.json().hidden, false);
	expectStatus(await call("PATCH", "/accounts/1950", { hidden: "no" }), 400);
});

/** A fake NFS server whose export /mnt/tank/backups is a local folder; Ledger is pointed at it for the test. */
async function fakeNfsExport(t: { after: (fn: () => unknown) => void }) {
	const top = await mkdtemp(path.join(tmpdir(), "ledger-nfs-"));
	const exp = path.join(top, "mnt", "tank", "backups");
	await mkdir(exp, { recursive: true });
	const srv = await startFakeNfs(top);
	const prev = process.env.LEDGER_NFS_PORT;
	process.env.LEDGER_NFS_PORT = String(srv.port);
	t.after(async () => {
		if (prev === undefined) delete process.env.LEDGER_NFS_PORT;
		else process.env.LEDGER_NFS_PORT = prev;
		await srv.close();
		await rm(top, { recursive: true, force: true });
	});
	const share = (directory: string, keep_days = 30) => ({ enabled: true, server: "127.0.0.1", share: "/mnt/tank/backups", directory, uid: 1000, gid: 1000, keep_days });
	return { exp, share };
}

test("backups: settings, the NFS export, and backups off without one", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	const nfs = await fakeNfsExport(t);

	// Not set up on this server until the state directory exists.
	let r = await call("GET", "/backups");
	expectStatus(r, 200);
	assert.equal(r.json().available, false);
	expectStatus(await call("POST", "/backups/run"), 409);
	await mkdir(app.backup.dir, { mode: 0o700 });

	// Before an export is set, backups are off: said on the page, and "Back up now" refuses.
	r = await call("GET", "/backups");
	assert.equal(r.json().config.share.enabled, false);
	r = await call("POST", "/backups/run");
	expectStatus(r, 409);
	assert.match(r.text, /Backups are off until a backup folder on the NAS is passed in/);

	const settings = {
		schedule: { enabled: true, days: [1, 3, 5], time: "01:15", timezone: "America/Winnipeg" },
		share: nfs.share("nightly", 7),
	};
	r = await call("PUT", "/backups/config", settings);
	expectStatus(r, 200);
	let info = r.json();
	assert.equal(info.available, true);
	assert.deepEqual(info.config.share, settings.share);
	assert.ok(info.next_run);
	// Invalid settings, and the destinations that are gone.
	for (const bad of [
		{ ...settings, share: { ...settings.share, share: "relative" } },
		{ ...settings, share: { ...settings.share, server: "bad host!" } },
		{ ...settings, share: { ...settings.share, directory: "../up" } },
		{ ...settings, share: { ...settings.share, mode: "folder", path: "/mnt/x" } },
		{ ...settings, share: { ...settings.share, password: "x" } },
		{ ...settings, schedule: { ...settings.schedule, days: [] } },
		{ ...settings, google: { enabled: false, client_id: "", keep_count: 5 } },
		{ ...settings, truenas: settings.share },
		{ extra: 1 },
	]) {
		expectStatus(await call("PUT", "/backups/config", bad), 422);
	}
	r = await call("POST", "/backups/share/test", settings.share);
	assert.equal(r.json().ok, true, r.text);
	r = await call("POST", "/backups/share/test", { ...settings.share, share: "/mnt/tank/missing" });
	assert.equal(r.json().ok, false);
	for (const gone of ["/backups/google/connect", "/backups/google/poll", "/backups/google/disconnect"]) expectStatus(await call("POST", gone), 404);

	// A backup to the export (pg_dump replaced by a stub file).
	const dump = async (f: string) => writeFile(f, "PGDMP fake dump");
	let out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", dump });
	assert.equal(out.status.state, "ok", out.status.message);
	// One folder per backup, named with its date and time in the schedule's time zone (and offset).
	// (Beside it, the settings' own backup: settings-<same stamp>/settings.json.)
	const dir = path.join(nfs.exp, "nightly");
	const everything = await readdir(dir);
	const folders = everything.filter((n) => n.startsWith("ledger-"));
	assert.equal(folders.length, 1, folders.join(", "));
	assert.deepEqual(everything.filter((n) => !n.startsWith("ledger-")), [folders[0]!.replace("ledger-", "settings-")]);
	assert.deepEqual(await readdir(path.join(dir, everything.find((n) => n.startsWith("settings-"))!)), ["settings.json"]);
	assert.match(folders[0]!, /^ledger-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-0[56]00$/); // America/Winnipeg
	assert.deepEqual((await readdir(path.join(dir, folders[0]!))).sort(), ["general-ledger.csv", "ledger.dump"]);
	assert.equal((await readdir(path.join(app.backup.dir, "tmp"))).length, 0); // the working copy is removed
	info = (await call("GET", "/backups")).json();
	assert.equal(info.status.state, "ok");
	assert.deepEqual(info.share_files.map((f: any) => f.name), folders);
	assert.equal(info.share_files[0].size_bytes, (await stat(path.join(dir, folders[0]!, "ledger.dump"))).size + (await stat(path.join(dir, folders[0]!, "general-ledger.csv"))).size);
	assert.ok(info.status.last_ok.share);
	// A scheduled run only happens when due.
	out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "scheduled", dump, now: () => Date.parse("2026-10-27T12:00:00Z") });
	assert.equal(out.ran, false); // a Tuesday
	out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "scheduled", dump, now: () => Date.parse("2026-10-28T06:20:00Z") });
	assert.equal(out.ran, true); // Wednesday 01:20 in Winnipeg
	assert.equal((await readBackupStatus(app.backup.dir)).last_scheduled_for, "2026-10-28T06:15:00.000Z");

	// The export's backups are offered for a restore, and one can be fetched back with the files it
	// carries: files/_documents (the file store; its name starts with an underscore) and a module's
	// folder. A name Ledger would never give a file (here with a quote and a semicolon) is left behind.
	r = await call("GET", "/backups/restorable");
	expectStatus(r, 200);
	assert.ok(r.json().backups.length >= 2 && r.json().backups.every((b: any) => b.source === "share"));
	const latest = folders[0]!;
	await mkdir(path.join(dir, latest, "files", "_documents", "receipts"), { recursive: true });
	await writeFile(path.join(dir, latest, "files", "_documents", "receipts", "12-hydro.pdf"), "%PDF-1.4 hydro");
	await mkdir(path.join(dir, latest, "files", "sales"), { recursive: true });
	await writeFile(path.join(dir, latest, "files", "sales", "export (1).csv"), "a,b");
	await writeFile(path.join(dir, latest, "files", "sales", 'x"; lcd etc; get passwd'), "nope");
	const fetched = path.join(app.backup.dir, "restore-test");
	await fetchShareBackup((await readConfig(app.backup.dir)).share, "", latest, fetched);
	assert.equal(await readFile(path.join(fetched, "ledger.dump"), "utf8"), "PGDMP fake dump");
	assert.equal(await readFile(path.join(fetched, "files", "_documents", "receipts", "12-hydro.pdf"), "utf8"), "%PDF-1.4 hydro");
	assert.deepEqual(await readdir(path.join(fetched, "files", "sales")), ["export (1).csv"]);
	await rm(fetched, { recursive: true });

	// The export can't be reached: an error, posted to the dashboard; the next good backup clears it.
	await writeConfig(app.backup.dir, { ...(await readConfig(app.backup.dir)), share: { ...settings.share, share: "/mnt/tank/missing" } });
	out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", dump });
	assert.equal(out.status.state, "error");
	assert.equal(out.ok, false);
	let dash = (await call("GET", "/dashboard")).json();
	assert.deepEqual(dash.notifications.map((n: any) => [n.key, n.level, n.link]), [["backup", "danger", "/settings/backups"]]);
	expectStatus(await call("PUT", "/backups/config", settings), 200);
	out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", dump });
	assert.equal(out.status.state, "ok");
	dash = (await call("GET", "/dashboard")).json();
	assert.deepEqual(dash.notifications, []); // cleared by the successful backup

	// Turned off: backups are off, said plainly; the dashboard notice comes once (not again while open).
	r = await call("PUT", "/backups/config", { ...settings, share: { ...settings.share, enabled: false } });
	expectStatus(r, 200);
	out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", dump });
	assert.equal(out.status.state, "error");
	assert.equal(out.status.message, BACKUPS_OFF);
	const db = new pg.Client({ connectionString: app.backup.databaseUrl });
	await db.connect();
	try {
		await noticeBackupsOff(db);
		await noticeBackupsOff(db);
	} finally {
		await db.end();
	}
	dash = (await call("GET", "/dashboard")).json();
	assert.deepEqual(dash.notifications.map((n: any) => [n.key, n.title, n.level]), [["backup", "Backups are off", "warning"]]);
	// Setting an export again takes the notice away.
	expectStatus(await call("PUT", "/backups/config", settings), 200);
	assert.deepEqual((await call("GET", "/dashboard")).json().notifications, []);
	expectStatus(await call("GET", "/backups"), 200);
	expectStatus(await ta.request("GET", "/api/v1/backups"), 401);
});

test("backups: with no NFS export, a local copy is kept for updates (the two newest)", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app } = ta;
	await mkdir(app.backup.dir, { mode: 0o700 });
	const dump = async (f: string) => writeFile(f, "PGDMP local");
	for (const day of ["01", "02", "03"]) await localCopy(app.backup.dir, app.backup.databaseUrl, Date.parse(`2026-11-${day}T10:00:00Z`), "UTC", dump);
	assert.deepEqual((await readdir(path.join(app.backup.dir, "local"))).sort(), ["ledger-2026-11-02_10-00-00+0000.dump", "ledger-2026-11-03_10-00-00+0000.dump"]);
});

test("backups: the backup folder the Proxmox host passes in", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await mkdir(app.backup.dir, { mode: 0o700 });
	const folder = await mkdtemp(path.join(tmpdir(), "ledger-backup-folder-"));
	const prev = { dir: process.env.BACKUP_DIR, check: process.env.BACKUP_DIR_MOUNT_CHECK };
	process.env.BACKUP_DIR = folder;
	t.after(async () => {
		for (const [k, v] of [["BACKUP_DIR", prev.dir], ["BACKUP_DIR_MOUNT_CHECK", prev.check]] as const) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		await rm(folder, { recursive: true, force: true });
	});

	// A folder that isn't a mount point is on the container's own disk: not a backup, never used.
	assert.equal(backupFolder(), null);
	let r = await call("GET", "/backups");
	assert.equal(r.json().config.share.enabled, false);
	process.env.BACKUP_DIR_MOUNT_CHECK = "0";
	assert.equal(backupFolder(), folder);

	// Mounted: backups are on with nothing set in the app, and go to <folder>/<directory>.
	r = await call("GET", "/backups");
	assert.equal(r.json().config.share.enabled, true);
	assert.equal(r.json().config.share.folder, folder);
	r = await call("POST", "/backups/share/test", { enabled: true, server: "", share: "", directory: "ledger-backups", uid: 990, gid: 990, keep_days: 30 });
	assert.equal(r.json().ok, true, r.text);
	assert.match(r.json().message, /is writable/);
	// Only the folder inside it and the days kept are settings; the NFS fields may stay empty.
	r = await call("PUT", "/backups/config", { share: { enabled: true, server: "", share: "", directory: "books", uid: 990, gid: 990, keep_days: 3 } });
	expectStatus(r, 200);
	assert.equal(r.json().config.share.directory, "books");
	expectStatus(await call("PUT", "/backups/config", { share: { enabled: true, server: "", share: "", directory: "../out", uid: 990, gid: 990, keep_days: 3 } }), 422);
	// The folder itself is found, never saved: unmounted, the saved settings say backups are off.
	const saved = JSON.parse(await readFile(path.join(app.backup.dir, "config.json"), "utf8"));
	assert.equal(saved.share.folder, undefined);
	assert.equal(saved.share.enabled, false);

	const dump = async (f: string) => writeFile(f, "PGDMP fake dump");
	// An old backup, past the days kept, goes after the next one.
	await mkdir(path.join(folder, "books", "ledger-2020-01-01_00-00-00+0000"), { recursive: true });
	let out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", dump });
	assert.equal(out.status.state, "ok", out.status.message);
	assert.match(out.status.message, /backup folder/);
	const names = await readdir(path.join(folder, "books"));
	const made = names.filter((n) => n.startsWith("ledger-"));
	assert.equal(made.length, 1, names.join(", "));
	assert.ok(names.some((n) => n.startsWith("settings-")));
	assert.ok(!names.some((n) => n.endsWith(".tmp")));
	assert.deepEqual((await readdir(path.join(folder, "books", made[0]!))).sort(), ["general-ledger.csv", "ledger.dump"]);
	const info = (await call("GET", "/backups")).json();
	assert.deepEqual(info.share_files.map((f: any) => f.name), made);

	// Fetched back for a restore; a link planted in the folder is not followed.
	await symlink("/etc/passwd", path.join(folder, "books", made[0]!, "passwd"));
	const fetched = path.join(app.backup.dir, "restore-test");
	await fetchShareBackup((await readConfig(app.backup.dir)).share, "", made[0]!, fetched);
	assert.deepEqual((await readdir(fetched)).sort(), ["general-ledger.csv", "ledger.dump"]);
	await rm(fetched, { recursive: true });

	// A folder Ledger can't write to: a failed backup that says what to do on the host.
	await chmod(path.join(folder, "books"), 0o500);
	if (process.getuid?.() !== 0) {
		out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", dump });
		assert.equal(out.status.state, "error");
		assert.match(out.status.message, /chown -R 100990:100990/);
	}
	await chmod(path.join(folder, "books"), 0o700);
});

test("users and roles", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call, request } = ta;
	const as = async (username: string, password: string) => {
		const r = await request("POST", "/api/v1/auth/login", { body: { username, password } });
		expectStatus(r, 200);
		const cookie = sessionFrom(r).header.split(";")[0]!;
		return (method: string, p: string, body?: unknown) => request(method, "/api/v1" + p, { body, cookie });
	};

	let r = await call("GET", "/auth/me");
	assert.equal(r.json().role, "admin"); // the harness user (like `ledger user add`)
	expectStatus(await call("POST", "/users", { username: "bob", password: "1234", role: "bookkeeper" }), 201);
	expectStatus(await call("POST", "/users", { username: "vera", password: "5678", role: "viewer" }), 201);
	expectStatus(await call("POST", "/users", { username: "bob", password: "1234", role: "viewer" }), 409);
	expectStatus(await call("POST", "/users", { username: "x", password: "1", role: "viewer" }), 422);
	expectStatus(await call("POST", "/users", { username: "y", password: "1234", role: "owner" }), 422);
	r = await call("GET", "/users");
	assert.deepEqual(
		r.json().data.map((u: any) => [u.username, u.role]),
		[["bob", "bookkeeper"], ["tester", "admin"], ["vera", "viewer"]],
	);

	const vera = await as("vera", "5678");
	const bob = await as("bob", "1234");
	// Viewer: reads everything, changes nothing but their own password and sidebar.
	expectStatus(await vera("GET", "/accounts"), 200);
	expectStatus(await vera("GET", "/dashboard"), 200);
	r = await vera("POST", "/accounts", { code: "1000", name: "Bank", type: "asset", currency: "CAD" });
	expectStatus(r, 403);
	assert.match(r.json().error.message, /bookkeeper/);
	expectStatus(await vera("PUT", "/settings/sidebar", { items: [] }), 200);
	expectStatus(await vera("POST", "/auth/password", { current_password: "5678", new_password: "8765" }), 204);
	expectStatus(await vera("GET", "/users"), 403);
	// Bookkeeper: works in the books, but not the system.
	expectStatus(await bob("POST", "/accounts", { code: "1000", name: "Bank", type: "asset", currency: "CAD" }), 201);
	expectStatus(await bob("GET", "/users"), 403);
	expectStatus(await bob("GET", "/backups"), 403);
	expectStatus(await bob("POST", "/modules/sync"), 403);
	expectStatus(await bob("GET", "/modules"), 200); // the sidebar needs it

	// Promote, demote; the last admin stays.
	r = await call("PATCH", "/users/tester", { role: "viewer" });
	expectStatus(r, 422);
	assert.match(r.text, /at least one active admin/);
	expectStatus(await call("PATCH", "/users/tester", { is_active: false }), 422); // not yourself
	r = await call("PATCH", "/users/bob", { role: "admin" });
	assert.equal(r.json().role, "admin");
	expectStatus(await bob("GET", "/users"), 200); // takes effect at once
	expectStatus(await call("PATCH", "/users/tester", { role: "bookkeeper" }), 200); // bob is an admin now
	expectStatus(await call("GET", "/users"), 403);
	expectStatus(await bob("PATCH", "/users/tester", { role: "admin" }), 200);

	// Disabling ends sessions; a password reset too; a bad password changes nothing.
	expectStatus(await bob("PATCH", "/users/vera", { role: "bookkeeper", password: "1" }), 422);
	assert.equal((await bob("GET", "/users")).json().data.find((u: any) => u.username === "vera").role, "viewer");
	expectStatus(await bob("PATCH", "/users/vera", { is_active: false }), 200);
	expectStatus(await vera("GET", "/accounts"), 401);
	expectStatus(await bob("PATCH", "/users/vera", { is_active: true, password: "9999" }), 200);
	await as("vera", "9999");
	expectStatus(await bob("PATCH", "/users/nobody", { role: "viewer" }), 404);
	expectStatus(await bob("PATCH", "/users/vera", { username: "v2" }), 400);
});

test("search", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "4000", "Consulting revenue", "revenue", "CAD");
	await createAccount(ta, "6100", "Office 100% supplies", "expense", "CAD");
	const post = async (desc: string, ref: string, cents: number, memo = "") => {
		const e = entry("2026-10-01", desc, dr("1000", cents), cr("4000", cents));
		(e as any).reference = ref;
		e.lines[0]!.memo = memo;
		expectStatus(await call("POST", "/journal-entries", e), 201);
	};
	await post("Invoice 31 Acme", "INV-31", 123456);
	await post("Deposit", "", 4500, "cheque from Globex");

	const q = async (s: string) => (await call("GET", `/search?q=${encodeURIComponent(s)}`)).json();
	let r = await q("cheq");
	assert.deepEqual(r.groups.map((g: any) => [g.source, g.results.map((x: any) => x.title)]), [
		["accounts", ["1000 Chequing"]],
		["entries", ["#2 Deposit"]], // memo match
	]);
	assert.equal(r.groups[0].results[0].href, "/accounts/1000");
	assert.deepEqual((await q("1,234.56")).groups.map((g: any) => g.results[0].title), ["#1 Invoice 31 Acme"]); // amount
	assert.deepEqual((await q("#2")).groups[0].results.map((x: any) => x.href), ["/journal/2"]);
	assert.deepEqual((await q("inv-31")).groups[0].results[0].subtitle, "2026-10-01 · 1,234.56 CAD · INV-31");
	assert.deepEqual((await q("100%")).groups.map((g: any) => g.results.map((x: any) => x.title)), [["6100 Office 100% supplies"]]); // % is literal
	assert.deepEqual((await q("  ")).groups, []);

	// Modules add results; bad hrefs, errors and slow providers are dropped.
	const root = await mkdtemp(path.join(tmpdir(), "ledger-search-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(path.join(root, "crm"), { recursive: true });
	await writeFile(path.join(root, "crm", "ledger-module.json"), JSON.stringify({ id: "crm", name: "Customers", version: "1.0.0", server: "server.mjs" }));
	await writeFile(
		path.join(root, "crm", "server.mjs"),
		`export default function (ctx) {
			ctx.search.provide((q, { user }) => q === "acme" ? [
				{ title: "Acme Corp", subtitle: "customer, asked by " + user.username, href: "/apps/crm/customers/1" },
				{ title: "evil", href: "https://evil.example" },
				{ title: "evil2", href: "//evil.example" },
			] : []);
			ctx.search.provide(() => { throw new Error("broken"); });
			ctx.search.provide(() => new Promise(() => {}));
		}`,
	);
	app.modules = new ModuleHost(root);
	await app.modules.loadAll(app);
	r = await q("acme");
	assert.deepEqual(
		r.groups.map((g: any) => [g.label, g.results.map((x: any) => [x.title, x.subtitle, x.href])]),
		[
			["Journal entries", [["#1 Invoice 31 Acme", "2026-10-01 · 1,234.56 CAD · INV-31", "/journal/1"]]],
			["Customers", [["Acme Corp", "customer, asked by tester", "/apps/crm/customers/1"]]],
		],
	);
	expectStatus(await ta.request("GET", "/api/v1/search?q=acme"), 401);
});

/** Loads modules (id → server.mjs source, or { code, manifest } for extra manifest fields) into the test app. */
async function loadModules(t: any, app: any, mods: Record<string, string | { code: string; manifest: Record<string, unknown> }>) {
	const root = await mkdtemp(path.join(tmpdir(), "ledger-mods-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const [id, spec] of Object.entries(mods)) {
		const code = typeof spec === "string" ? spec : spec.code;
		const extra = typeof spec === "string" ? {} : spec.manifest;
		await mkdir(path.join(root, id), { recursive: true });
		await writeFile(path.join(root, id, "ledger-module.json"), JSON.stringify({ id, name: id.toUpperCase(), version: "1.0.0", server: "server.mjs", ...extra }));
		await writeFile(path.join(root, id, "server.mjs"), code);
	}
	app.modules = new ModuleHost(root);
	await app.modules.loadAll(app);
}

test("LLM API connections shared with modules", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	const ai = await fakeAi(t);
	await loadModules(t, app, {
		sorter: `export default function (ctx) {
			ctx.route("GET", "/status", () => ctx.llm.status());
			ctx.route("POST", "/ask", (req) => ctx.llm.json({ system: "Be brief.", prompt: req.body.q, schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] } }));
			ctx.route("POST", "/chat", (req) => ctx.llm.complete({ messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: req.body.q }] }));
			ctx.route("POST", "/look", (req) => ctx.llm.complete({ prompt: req.body.q, images: [{ media_type: "image/png", data: "iVBORw0KGgo=" }], connection: req.body.connection }));
		}`,
		other: `export default function (ctx) { ctx.route("POST", "/ask", () => ctx.llm.complete({ prompt: "x" })); }`,
	});
	const claude = { id: "main", name: "Claude", provider: "anthropic", api_key: "sk-test", base_url: ai.base, model: "claude-sonnet-5-5", uses: ["text"] };

	let r = await call("GET", "/integrations/llm");
	expectStatus(r, 200);
	assert.equal(r.json().available, false);
	expectStatus(await call("PUT", "/integrations/llm", { connections: [claude] }), 409);
	await mkdir(app.integrations.dir, { mode: 0o700 });

	// Not set up yet: modules get a clear 409.
	r = await call("POST", "/m/sorter/ask", { q: "hello" });
	expectStatus(r, 409);
	assert.match(r.json().error.message, /Settings → LLM API/);

	r = await call("PUT", "/integrations/llm", { connections: [claude], allow_modules: ["sorter"] });
	expectStatus(r, 200);
	assert.equal(r.json().config.configured, true);
	assert.equal(r.json().config.images_configured, false);
	assert.equal(r.json().config.connections[0].has_api_key, true);
	assert.equal(JSON.stringify(r.json()).includes("sk-test"), false); // the key never leaves the server
	assert.deepEqual(r.json().modules.map((m: any) => m.id).sort(), ["other", "sorter"]);
	for (const bad of [
		{ connections: [{ ...claude, provider: "gpt" }] },
		{ connections: [{ ...claude, base_url: "ftp://x" }] },
		{ connections: [claude, claude] },
		{ connections: [{ ...claude, id: "text" }] },
		{ connections: [{ ...claude, uses: ["video"] }] },
		{ connections: [{ ...claude, max_tokens: 10 }] },
		{ allow_modules: ["Bad Id"] },
		{ provider: "anthropic" },
	]) {
		expectStatus(await call("PUT", "/integrations/llm", bad), 422);
	}

	r = await call("POST", "/integrations/llm/test");
	expectStatus(r, 200);
	assert.equal(r.json().text, "OK");
	r = await call("POST", "/m/sorter/ask", { q: "Which account?" });
	expectStatus(r, 200);
	assert.deepEqual(r.json().data, { answer: "Which account?" });
	assert.equal(r.json().usage.input_tokens, 12);
	const sent = ai.requests.at(-1)!;
	assert.equal(sent.body.system, "Be brief.");
	assert.equal(sent.body.output_config.format.type, "json_schema");
	assert.equal(sent.headers["x-api-key"], "sk-test");
	r = await call("POST", "/m/sorter/chat", { q: "and now?" });
	assert.equal(r.json().text, "OK");
	assert.equal(ai.requests.at(-1)!.body.messages.length, 3);
	r = await call("POST", "/m/other/ask");
	expectStatus(r, 403); // not allowed
	assert.match(r.json().error.message, /allow it under Settings → LLM API/);

	// Images need a connection for images.
	r = await call("POST", "/m/sorter/look", { q: "what is this?" });
	expectStatus(r, 409);
	assert.match(r.json().error.message, /images/);
	// A second connection, a local vision model, answers requests with pictures; the key of "main" is kept.
	const { api_key: _key, ...claudeNoKey } = claude;
	r = await call("PUT", "/integrations/llm", {
		connections: [claudeNoKey, { id: "vision", name: "Local vision", provider: "ollama", model: "qwen2.5vl:7b", base_url: ai.base, uses: ["images"] }],
	});
	expectStatus(r, 200);
	assert.equal(r.json().config.images_configured, true);
	assert.equal(r.json().config.connections[0].has_api_key, true);
	r = await call("POST", "/m/sorter/look", { q: "what is this?" });
	expectStatus(r, 200);
	let last = ai.requests.at(-1)!;
	assert.equal(last.path, "/api/chat");
	assert.deepEqual(last.body.messages.at(-1).images, ["iVBORw0KGgo="]);
	assert.equal((await call("POST", "/m/sorter/ask", { q: "text?" })).json().data.answer, "text?");
	assert.equal(ai.requests.at(-1)!.path, "/v1/messages", "text still goes to Claude");
	// A module can pick a connection by id: pictures to Claude.
	r = await call("POST", "/m/sorter/look", { q: "and Claude?", connection: "main" });
	expectStatus(r, 200);
	last = ai.requests.at(-1)!;
	assert.equal(last.path, "/v1/messages");
	assert.equal(last.body.messages.at(-1).content[0].type, "image");
	expectStatus(await call("POST", "/m/sorter/look", { q: "x", connection: "nope" }), 409);
	expectStatus(await call("POST", "/integrations/llm/test", { connection: "vision" }), 200);
	assert.equal(ai.requests.at(-1)!.path, "/api/chat");
	const status = (await call("GET", "/m/sorter/status")).json();
	assert.equal(status.configured, true);
	assert.equal(status.provider, "anthropic");
	assert.deepEqual(status.images, { configured: true, provider: "ollama", model: "qwen2.5vl:7b" });
	assert.equal(status.readsPdf, false);
	assert.deepEqual(status.connections.map((x: any) => x.id), ["main", "vision"]);

	// OpenAI-compatible servers get pictures as data URLs.
	await call("PUT", "/integrations/llm", { connections: [claudeNoKey, { id: "vision", name: "LM Studio", provider: "compatible", model: "local-vl", base_url: ai.base + "/v1", uses: ["images"] }] });
	r = await call("POST", "/m/sorter/look", { q: "compatible?" });
	expectStatus(r, 200);
	last = ai.requests.at(-1)!;
	assert.equal(last.path, "/v1/chat/completions");
	assert.equal(last.body.messages.at(-1).content[1].image_url.url, "data:image/png;base64,iVBORw0KGgo=");
	assert.equal(last.body.max_tokens, 16000);

	// Every provider is a row of the same table: the settings page gets it from the server.
	r = await call("GET", "/integrations/llm");
	const infos = r.json().config.provider_info;
	assert.deepEqual(infos.map((p: any) => p.id), r.json().config.providers);
	assert.deepEqual(infos.filter((p: any) => p.protocol === "openai").map((p: any) => p.id), ["openai", "gemini", "openrouter", "mistral", "groq", "compatible"]);
	// The models a provider offers: for a saved connection (with its saved key), or one being filled in.
	r = await call("POST", "/integrations/llm/models", { connection: "main" });
	expectStatus(r, 200);
	assert.deepEqual(r.json().models, ["model-a", "model-b"]);
	assert.equal(ai.requests.at(-1)!.headers["x-api-key"], "sk-test");
	// The saved key isn't sent to a different server than the one it was saved for.
	expectStatus(await call("POST", "/integrations/llm/models", { connection: "main", provider: "anthropic", base_url: ai.base + "/elsewhere" }), 409);
	assert.deepEqual((await call("POST", "/integrations/llm/models", { provider: "ollama", base_url: ai.base })).json().models, ["qwen2.5vl:7b"]);
	expectStatus(await call("POST", "/integrations/llm/models", { provider: "openai", base_url: ai.base + "/v1" }), 409); // needs a key
	expectStatus(await call("POST", "/integrations/llm/models", { provider: "gpt" }), 422);

	// A hosted provider needs its key before it counts as ready.
	r = await call("PUT", "/integrations/llm", { connections: [{ id: "gpt", name: "OpenAI", provider: "openai", model: "some-model", base_url: ai.base + "/picky/v1", uses: ["text"] }], allow_modules: ["sorter"] });
	assert.equal(r.json().config.configured, false);
	r = await call("PUT", "/integrations/llm", { connections: [{ id: "gpt", name: "OpenAI", provider: "openai", model: "some-model", base_url: ai.base + "/picky/v1", api_key: "sk-o", uses: ["text"] }] });
	assert.equal(r.json().config.configured, true);
	// A server that doesn't take JSON schemas is asked for a JSON object, with the schema in the prompt.
	r = await call("POST", "/m/sorter/ask", { q: "strict?" });
	expectStatus(r, 200);
	assert.deepEqual(r.json().data, { answer: "strict?" });
	last = ai.requests.at(-1)!;
	assert.equal(last.headers.authorization, "Bearer sk-o");
	assert.equal(last.body.max_completion_tokens, 16000);
	assert.deepEqual(last.body.response_format, { type: "json_object" });
	assert.match(last.body.messages[0].content, /^Be brief\.\n\nAnswer with one JSON object[^]*"answer"/);
	// One that names the length cap differently gets the name it knows.
	await call("PUT", "/integrations/llm", { connections: [{ id: "gpt", name: "Picky", provider: "compatible", model: "some-model", base_url: ai.base + "/picky/v1", uses: ["text"] }] });
	expectStatus(await call("POST", "/m/sorter/chat", { q: "tokens?" }), 200);
	assert.equal(ai.requests.at(-1)!.body.max_completion_tokens, 16000);
	assert.equal(ai.requests.at(-2)!.body.max_tokens, 16000);
	await call("PUT", "/integrations/llm", { connections: [claudeNoKey, { id: "vision", name: "LM Studio", provider: "compatible", model: "local-vl", base_url: ai.base + "/v1", uses: ["images"] }] });

	// Usage per module and connection.
	r = await call("GET", "/integrations/llm");
	const usage = Object.fromEntries(r.json().usage.last_30_days.map((u: any) => [u.source, [u.calls, u.failed]]));
	// Only calls that reach a provider are logged (not the refused ones).
	assert.deepEqual(usage, { sorter: [8, 0], ledger: [2, 0] });
	assert.equal(r.json().usage.recent[0].connection, "gpt");
});

test("LLM API settings from Ledger 0.11.1 become one connection", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await mkdir(app.integrations.dir, { mode: 0o700 });
	await writeFile(path.join(app.integrations.dir, "llm.json"), JSON.stringify({ provider: "anthropic", model: "claude-haiku-5-5", base_url: "", api_key: "sk-old", effort: "medium", max_tokens: 8000, allow_modules: ["x-mod"] }));
	const r = await call("GET", "/integrations/llm");
	expectStatus(r, 200);
	const cfg = r.json().config;
	assert.equal(cfg.connections.length, 1);
	assert.deepEqual(
		{ ...cfg.connections[0], configured: undefined },
		{ id: "main", name: "Main", provider: "anthropic", model: "claude-haiku-5-5", base_url: "", effort: "medium", max_tokens: 8000, uses: ["text", "images"], has_api_key: true, configured: undefined },
	);
	assert.deepEqual(cfg.allow_modules, ["x-mod"]);
	assert.equal(cfg.images_configured, true);
});

test("LLM API settings from before 0.18.2: openai meant any compatible server", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await mkdir(app.integrations.dir, { mode: 0o700 });
	const file = path.join(app.integrations.dir, "llm.json");
	const local = { id: "main", name: "LM Studio", provider: "openai", model: "local", base_url: "", api_key: "", effort: "low", max_tokens: 16000, uses: ["text"] };
	await writeFile(file, JSON.stringify({ connections: [local], allow_modules: [] }));
	let r = await call("GET", "/integrations/llm");
	assert.equal(r.json().config.connections[0].provider, "compatible");
	assert.equal(r.json().config.configured, true);
	// Saved in the new format, "openai" is OpenAI itself and stays so.
	const { api_key: _k, ...conn } = local;
	r = await call("PUT", "/integrations/llm", { connections: [{ ...conn, provider: "compatible" }, { ...conn, id: "gpt", api_key: "sk-o", uses: [] }] });
	expectStatus(r, 200);
	assert.equal(JSON.parse(await readFile(file, "utf8")).version, 2);
	assert.deepEqual((await call("GET", "/integrations/llm")).json().config.connections.map((c: any) => c.provider), ["compatible", "openai"]);
});

test("An account's code can be changed, and modules keep pointing at the same account", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "1200", "Receivables", "asset", "CAD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	await app.db.query(`CREATE SCHEMA mod_sales; CREATE TABLE mod_sales.rules (id serial PRIMARY KEY, account_code text NOT NULL, income_account text, label text);`);
	await loadModules(t, app, {
		sales: {
			manifest: { settings: { fields: [{ key: "receivable_account", label: "Receivable account", type: "text", default: "1200" }, { key: "invoice_prefix", label: "Prefix", type: "text", default: "1200" }] } },
			code: `export default async function (ctx) {
				const heard = [];
				ctx.ledger.onAccountCodeChanged((c) => heard.push(c));
				ctx.route("POST", "/rule", async (req) => (await ctx.db.query(\`INSERT INTO \${ctx.schema}.rules (account_code, income_account, label) VALUES ($1, $2, $3)\`, [req.body.a, req.body.b, req.body.c]), {}));
				ctx.route("GET", "/state", async () => ({ rules: (await ctx.db.query(\`SELECT account_code, income_account, label FROM \${ctx.schema}.rules ORDER BY id\`)).rows, settings: await ctx.settings.get(), heard }));
				ctx.route("POST", "/invoice", async (req) => ctx.ledger.createJournalEntry({ entry_date: "2026-05-01", description: "Invoice", lines: [
					{ account_code: (await ctx.settings.get()).receivable_account, debit_cents: 5000, credit_cents: 0 }, { account_code: "4000", debit_cents: 0, credit_cents: 5000 } ] }, req.user));
			}`,
		},
	});
	expectStatus(await call("PUT", "/modules/sales/settings", { values: { receivable_account: "1200", invoice_prefix: "1200" } }), 200);
	expectStatus(await call("POST", "/m/sales/rule", { a: "1200", b: "4000", c: "1200" }), 200);
	expectStatus(await call("POST", "/m/sales/invoice"), 200);

	for (const bad of ["", "has space", "x".repeat(33), "1000"]) expectStatus(await call("PATCH", "/accounts/1200", { code: bad }), 422);
	expectStatus(await call("PATCH", "/accounts/9999", { code: "1210" }), 404);
	let r = await call("PATCH", "/accounts/1200", { code: "1210", name: "Accounts receivable" });
	expectStatus(r, 200);
	assert.deepEqual([r.json().code, r.json().name, r.json().balance_cents], ["1210", "Accounts receivable", 5000]);
	expectStatus(await call("GET", "/accounts/1200"), 404);
	// The books didn't move: the posting is still on the account, under its new code.
	r = await call("GET", "/accounts/1210/ledger");
	assert.equal(r.json().lines.length, 1);
	// The module's table and settings follow, but only where the value is an account code by name.
	const state = (await call("GET", "/m/sales/state")).json();
	assert.deepEqual(state.rules, [{ account_code: "1210", income_account: "4000", label: "1200" }]);
	assert.deepEqual([state.settings.receivable_account, state.settings.invoice_prefix], ["1210", "1200"]);
	assert.deepEqual(state.heard, [{ old_code: "1200", new_code: "1210" }]);
	// So the module keeps posting to the same account.
	expectStatus(await call("POST", "/m/sales/invoice"), 200);
	assert.equal((await call("GET", "/accounts/1210")).json().balance_cents, 10000);
	// The old code is free for a new account.
	await createAccount(ta, "1200", "Something else", "asset", "CAD");
	assert.equal((await call("GET", "/accounts/1200")).json().balance_cents, 0);
});

test("Clearing accounts: a module's own in-between accounts", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	await loadModules(t, app, {
		shop: `export default function (ctx) {
			const clearing = (cur = "CAD") => ctx.ledger.clearingAccount({ key: "card_payouts", name: "Card payouts in transit", currency: cur });
			ctx.route("POST", "/clearing", (req) => ctx.ledger.clearingAccount(req.body));
			// A card sale: the money isn't in the bank yet, so it waits in the clearing account.
			ctx.route("POST", "/sale", async (req) => ctx.ledger.createJournalEntry({ entry_date: "2026-06-01", description: "Card sale", lines: [
				{ account_code: (await clearing()).code, debit_cents: 12000, credit_cents: 0 }, { account_code: "4000", debit_cents: 0, credit_cents: 12000 } ] }, req.user));
			// The payout arrives: the other side clears it.
			ctx.route("POST", "/payout", async (req) => ctx.ledger.createJournalEntry({ entry_date: "2026-06-03", description: "Card payout", lines: [
				{ account_code: "1000", debit_cents: 12000, credit_cents: 0 }, { account_code: (await clearing()).code, debit_cents: 0, credit_cents: 12000 } ] }, req.user));
			ctx.route("GET", "/all", async () => (await ctx.ledger.clearingAccounts()).map((a) => [a.code, a.module_id, a.module_key, a.currency, a.balance_cents]));
		}`,
		bank: `export default function (ctx) { ctx.route("POST", "/clearing", (req) => ctx.ledger.clearingAccount(req.body)); ctx.route("GET", "/all", async () => (await ctx.ledger.clearingAccounts()).map((a) => a.code)); }`,
	});
	for (const bad of [{ key: "Bad Key", name: "x", currency: "CAD" }, { key: "k", name: "", currency: "CAD" }, { key: "k", name: "x", currency: "EUR" }, { key: "k", name: "x", currency: "CAD", type: "expense" }]) {
		expectStatus(await call("POST", "/m/shop/clearing", bad), 422);
	}
	// Made the first time it is asked for, and the same one every time after.
	let r = await call("POST", "/m/shop/sale");
	expectStatus(r, 200);
	let acc = (await call("GET", "/accounts/CLR-SHOP-CARD_PAYOUTS")).json();
	assert.deepEqual([acc.kind, acc.type, acc.name, acc.module_id, acc.module_key, acc.balance_cents], ["clearing", "asset", "Card payouts in transit", "shop", "card_payouts", 12000]);
	assert.match(acc.description, /Clearing account of SHOP/);
	// A person renumbers it; the module still finds it by its key.
	expectStatus(await call("PATCH", "/accounts/CLR-SHOP-CARD_PAYOUTS", { code: "1090" }), 200);
	expectStatus(await call("POST", "/m/shop/payout"), 200);
	acc = (await call("GET", "/accounts/1090")).json();
	assert.equal(acc.balance_cents, 0, "cleared");
	assert.equal((await call("GET", "/accounts")).json().data.filter((a: any) => a.kind === "clearing").length, 1);
	// One per currency; another module's same key is its own account; every module can see them all.
	r = await call("POST", "/m/shop/clearing", { key: "card_payouts", name: "Card payouts in transit (USD)", currency: "USD", type: "liability" });
	assert.deepEqual([r.json().code, r.json().type, r.json().currency], ["CLR-SHOP-CARD_PAYOUTS-USD", "liability", "USD"]);
	r = await call("POST", "/m/bank/clearing", { key: "card_payouts", name: "Bank feed clearing", currency: "CAD" });
	assert.equal(r.json().code, "CLR-BANK-CARD_PAYOUTS");
	assert.deepEqual((await call("GET", "/m/shop/all")).json(), [["1090", "shop", "card_payouts", "CAD", 0], ["CLR-BANK-CARD_PAYOUTS", "bank", "card_payouts", "CAD", 0], ["CLR-SHOP-CARD_PAYOUTS-USD", "shop", "card_payouts", "USD", 0]]);
	// A person can tag an account of their own as clearing too, on an asset or liability account only.
	expectStatus(await call("POST", "/accounts", { code: "1095", name: "Suspense", type: "asset", currency: "CAD", kind: "clearing" }), 201);
	expectStatus(await call("POST", "/accounts", { code: "5095", name: "Wrong", type: "expense", currency: "CAD", kind: "clearing" }), 422);
	assert.equal((await call("GET", "/m/bank/all")).json().length, 4);
});

test("Module settings: account pickers, headings and fields that depend on another", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "1010", "US account", "asset", "USD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	await loadModules(t, app, {
		shop: {
			manifest: {
				settings: {
					fields: [
						{ key: "h_books", type: "heading", label: "Books" },
						{ key: "bank_account", label: "Bank", type: "account", currency: "CAD", account_types: ["asset"] },
						{ key: "send_with", type: "select", options: ["mailbox", "smtp"], default: "mailbox" },
						{ key: "smtp_host", required: true, show_if: { key: "send_with", equals: "smtp" } },
					],
				},
			},
			code: `export default function (ctx) { ctx.route("GET", "/settings", () => ctx.settings.get()); }`,
		},
	});
	const put = (values: unknown) => call("PUT", "/modules/shop/settings", { values });
	let r = await call("GET", "/modules/shop/settings");
	expectStatus(r, 200);
	assert.deepEqual(Object.keys(r.json().values), ["bank_account", "send_with", "smtp_host"], "a heading holds no value");
	// An account field takes one of the organization's accounts, of the right currency and type.
	for (const [code, why] of [["9999", /no account 9999/], ["1010", /in USD, not CAD/], ["4000", /revenue account; choose asset/], ["not a code", /account's code/]] as const) {
		r = await put({ bank_account: code });
		expectStatus(r, 422);
		assert.match(JSON.stringify(r.json()), why);
	}
	expectStatus(await put({ bank_account: "1000" }), 200);
	expectStatus(await put({ h_books: "x" }), 422);
	// A required field that isn't shown isn't asked for; once it is shown, it is.
	expectStatus(await put({ send_with: "smtp" }), 422);
	expectStatus(await put({ send_with: "smtp", smtp_host: "mail.example.com" }), 200);
	assert.deepEqual((await call("GET", "/m/shop/settings")).json(), { bank_account: "1000", send_with: "smtp", smtp_host: "mail.example.com" });
	// Emptying the picker clears the setting, and a renumbered account follows.
	expectStatus(await call("PATCH", "/accounts/1000", { code: "1001" }), 200);
	assert.equal((await call("GET", "/m/shop/settings")).json().bank_account, "1001");
	expectStatus(await put({ bank_account: "" }), 200);
	assert.equal((await call("GET", "/m/shop/settings")).json().bank_account, null);
});

test("A posted entry's amounts can be changed, and every change is logged", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	await createAccount(ta, "6200", "Shipping", "expense", "CAD");
	let r = await call("POST", "/journal-entries", entry("2026-04-02", "Paper and courier", dr("6100", 4000), dr("6200", 1000), cr("1000", 5000)));
	expectStatus(r, 201);
	const id = r.json().id;
	assert.deepEqual([r.json().amended, r.json().changes], [false, []]);
	const amend = (lines: unknown, reason?: string) => call("PATCH", `/journal-entries/${id}/amounts`, { lines, ...(reason === undefined ? {} : { reason }) });
	const line = (n: number, debit: number, credit: number) => ({ line_number: n, debit_cents: debit, credit_cents: credit });

	// It must still balance, name real lines, and actually change something.
	for (const bad of [[line(1, 4500, 0)], [line(9, 1, 0)], [line(1, 4000, 0)], [line(1, 0, 0)], [line(1, 5, 5)], [line(1, -5, 0)], [line(1, 4500, 0), line(1, 4600, 0)], []]) {
		expectStatus(await amend(bad), 422);
	}
	assert.equal((await call("GET", `/journal-entries/${id}`)).json().amended, false);

	// The receipt said 45.00, not 40.00: two lines change together.
	r = await amend([line(1, 4500, 0), line(3, 0, 5500)], "Receipt total was 45.00");
	expectStatus(r, 200);
	let e = r.json();
	assert.deepEqual(e.lines.map((l: any) => [l.line_number, l.debit_cents, l.credit_cents]), [[1, 4500, 0], [2, 1000, 0], [3, 0, 5500]]);
	assert.deepEqual(e.totals, [{ currency: "CAD", amount_cents: 5500 }]);
	assert.equal(e.amended, true);
	assert.deepEqual(
		e.changes.map((c: any) => [c.line_number, c.account_code, c.old_debit_cents, c.old_credit_cents, c.new_debit_cents, c.new_credit_cents, c.reason, c.changed_by]),
		[[1, "6100", 4000, 0, 4500, 0, "Receipt total was 45.00", "tester"], [3, "1000", 0, 5000, 0, 5500, "Receipt total was 45.00", "tester"]],
	);
	// Balances and reports follow.
	assert.equal((await call("GET", "/accounts/6100")).json().balance_cents, 4500);
	assert.equal((await call("GET", "/accounts/1000")).json().balance_cents, -5500);
	// A second change adds to the log; the list of entries marks it.
	expectStatus(await amend([line(2, 800, 0), line(3, 0, 5300)]), 200);
	e = (await call("GET", `/journal-entries/${id}`)).json();
	assert.equal(e.changes.length, 4);
	assert.deepEqual([e.changes[3].old_credit_cents, e.changes[3].new_credit_cents, e.changes[3].reason], [5500, 5300, ""]);
	assert.equal((await call("GET", "/journal-entries")).json().data.find((x: any) => x.id === id).amended, true);

	// The database itself keeps the rule: no change without saying who, nothing but the amount, account and memo, and the log can't be edited.
	await assert.rejects(app.db.query(`UPDATE transactions SET amount = amount + 1 WHERE journal_entry_id = $1`, [id]), /immutable/);
	await assert.rejects(app.db.query(`UPDATE transactions SET memo = 'x' WHERE journal_entry_id = $1`, [id]), /immutable/);
	const one = await app.db.connect();
	try {
		for (const [sql, why] of [
			[`UPDATE transactions SET line_number = line_number + 100 WHERE journal_entry_id = $1`, /immutable/],
			[`UPDATE transactions SET amount = amount + 1 WHERE journal_entry_id = $1 AND line_number = 1`, /balance/i],
		] as const) {
			await one.query("BEGIN");
			await one.query(`SELECT set_config('ledger.amend_by', '1', true)`);
			// The second is only refused at COMMIT, when the entry is checked for balance.
			await assert.rejects(one.query(sql, [id]).then(() => one.query("COMMIT")), why);
			await one.query("ROLLBACK");
		}
	} finally {
		one.release();
	}
	await assert.rejects(app.db.query(`DELETE FROM transaction_changes`), /immutable/);
	await assert.rejects(app.db.query(`UPDATE transaction_changes SET reason = 'x'`), /immutable/);
	assert.equal((await call("GET", `/journal-entries/${id}`)).json().changes.length, 4);

	// A line ticked on a reconciliation keeps its amount until it is unticked or the reconciliation undone.
	r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-04-30", statement_balance_cents: -5300 });
	const rec = r.json();
	await call("POST", `/reconciliations/${rec.reconciliation.id}/cleared`, { clear: [rec.lines[0].transaction_id] });
	r = await amend([line(1, 4600, 0), line(3, 0, 5400)]);
	expectStatus(r, 409);
	assert.match(r.json().error.message, /line 3 is ticked on the reconciliation to 2026-04-30; untick it there/);
	// The other lines of that entry can still be moved between themselves.
	expectStatus(await amend([line(1, 4400, 0), line(2, 900, 0)]), 200);
	await call("POST", `/reconciliations/${rec.reconciliation.id}/finish`);
	r = await amend([line(1, 4600, 0), line(3, 0, 5500)]);
	assert.match(r.json().error.message, /undo that reconciliation/);

	// A reversed entry and its reversal mirror each other, so neither changes.
	r = await call("POST", "/journal-entries", entry("2026-04-05", "Wrong", dr("6100", 100), cr("1000", 100)));
	const wrong = r.json().id;
	const rev = (await call("POST", `/journal-entries/${wrong}/reverse`, {})).json().id;
	expectStatus(await call("PATCH", `/journal-entries/${wrong}/amounts`, { lines: [line(1, 200, 0), line(2, 0, 200)] }), 409);
	expectStatus(await call("PATCH", `/journal-entries/${rev}/amounts`, { lines: [line(1, 200, 0), line(2, 0, 200)] }), 409);
	expectStatus(await call("PATCH", `/journal-entries/999999/amounts`, { lines: [line(1, 200, 0)] }), 404);
});

test("Documents: bills have their own kind and folder, and a file attached to a bill is filed there", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, request } = ta;
	const cookie = `${SESSION_COOKIE}=${ta.token}`;
	const upload = (filename: string, text: string, fields: Record<string, string>) => {
		const boundary = "----docs" + Math.random().toString(16).slice(2);
		const body = Buffer.concat([
			...Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)),
			Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`),
			Buffer.from(`%PDF-1.4\n${text}\n%%EOF\n`),
			Buffer.from(`\r\n--${boundary}--\r\n`),
		]);
		return request("POST", "/api/v1/documents", { rawBody: body, cookie, headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` } });
	};
	await createAccount(ta, "6100", "Utilities", "expense", "CAD");
	const hydro = (await call("POST", "/entities", { name: "Hydro One", is_vendor: true })).json();
	const root = path.join(app.csvDir, ".modules", "_documents");

	// A bill uploaded as one: its own kind and folder, not yet on a bill.
	let r = await upload("hydro-nov.pdf", "hydro nov", { kind: "bill", doc_date: "2026-11-02" });
	expectStatus(r, 201);
	const nov = r.json();
	assert.deepEqual([nov.kind, nov.path, nov.bill_id], ["bill", `bills/2026/${nov.id}-hydro-nov.pdf`, null]);
	assert.deepEqual((await call("GET", "/documents?kind=bill")).json().data.map((d: any) => d.id), [nov.id]);

	// Entered as a bill: the document knows its bill, and gets the vendor.
	r = await call("POST", "/bills", { entity_id: hydro.id, bill_date: "2026-11-02", document_id: nov.id, lines: [{ account_code: "6100", amount_cents: 9000 }] });
	expectStatus(r, 201);
	const bill = r.json();
	let d = (await call("GET", `/documents/${nov.id}`)).json();
	assert.deepEqual([d.bill_id, d.entity_id, d.kind], [bill.id, hydro.id, "bill"]);

	// A file filed as an invoice (as bills were before) moves to the bills folder when attached to a bill.
	const old = (await upload("hydro-oct.pdf", "hydro oct", { kind: "invoice" })).json();
	assert.match(old.path, /^invoices\//);
	expectStatus(await call("PATCH", `/bills/${bill.id}`, { document_id: old.id }), 200);
	d = (await call("GET", `/documents/${old.id}`)).json();
	assert.deepEqual([d.kind, d.bill_id, d.doc_date], ["bill", bill.id, "2026-11-02"]);
	assert.equal(d.path, `bills/2026/${old.id}-hydro-oct.pdf`);
	assert.equal((await readFile(path.join(root, d.path))).toString(), "%PDF-1.4\nhydro oct\n%%EOF\n");
	// The first file is no longer the bill's.
	assert.equal((await call("GET", `/documents/${nov.id}`)).json().bill_id, null);
	assert.ok((await call("GET", "/documents")).json().folders.some((f: any) => f.kind === "bill" && f.count === 2));
});

test("Documents: PDFs of receipts, statements and invoices, shared with modules", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, request } = ta;
	const cookie = `${SESSION_COOKIE}=${ta.token}`;
	const pdf = (text: string) => Buffer.from(`%PDF-1.4\n${text}\n%%EOF\n`);
	const upload = (filename: string, data: Buffer, fields: Record<string, string>) => {
		const boundary = "----docs" + Math.random().toString(16).slice(2);
		const body = Buffer.concat([
			...Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)),
			Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`),
			data,
			Buffer.from(`\r\n--${boundary}--\r\n`),
		]);
		return request("POST", "/api/v1/documents", { rawBody: body, cookie, headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` } });
	};
	await loadModules(t, app, {
		reader: `export default function (ctx) {
			const seen = [];
			ctx.documents.onAdded((d) => seen.push(d.title));
			ctx.route("GET", "/seen", () => seen);
			ctx.route("GET", "/of/:code", async (req) => (await ctx.documents.list({ account_code: req.params.code })).data.map((d) => [d.title, d.account_code]));
			ctx.route("POST", "/account/:id", (req) => ctx.documents.update(req.params.id, { account_code: req.body.account_code }));
			ctx.route("GET", "/todo", async () => (await ctx.documents.list({ kind: "receipt", unmarked: true })).data.map((d) => d.title));
			ctx.route("POST", "/read/:id", async (req) => {
				const d = await ctx.documents.get(req.params.id);
				const bytes = await ctx.documents.read(d.id);
				await ctx.documents.mark(d.id, "done", "posted as entry 7");
				return { title: d.title, text: bytes.toString("latin1"), url: ctx.documents.url(d.id) };
			});
			ctx.route("POST", "/make", (req) => ctx.documents.add({ kind: "invoice", filename: "INV-0031.pdf", data: Buffer.from("%PDF-1.4\\ninvoice 31\\n"), title: "Invoice 31", doc_date: "2026-04-02" }, req.user));
			ctx.route("DELETE", "/doc/:id", (req) => ctx.documents.remove(req.params.id));
		}`,
	});
	const vendor = (await call("POST", "/entities", { name: "Hydro One", is_vendor: true })).json();

	let r = await call("GET", "/documents");
	expectStatus(r, 200);
	assert.deepEqual([r.json().data, r.json().total, r.json().folders], [[], 0, []]);

	// Importing: the file is checked by its content, filed by kind and year, and indexed.
	r = await upload("Hydro March.PDF", pdf("hydro"), { kind: "receipt", doc_date: "2026-03-14", entity_id: String(vendor.id), note: "paid by card" });
	expectStatus(r, 201);
	const hydro = r.json();
	assert.deepEqual(
		[hydro.kind, hydro.origin, hydro.source, hydro.title, hydro.path, hydro.content_type, hydro.entity_name, hydro.added_by, hydro.url],
		["receipt", "imported", "user", "Hydro March", `receipts/2026/${hydro.id}-hydro-march.pdf`, "application/pdf", "Hydro One", "tester", `/api/v1/documents/${hydro.id}/file`],
	);
	const root = path.join(app.csvDir, ".modules", "_documents");
	assert.equal((await readFile(path.join(root, hydro.path))).toString(), pdf("hydro").toString());
	expectStatus(await upload("again.pdf", pdf("hydro"), { kind: "receipt" }), 409); // the same file twice
	expectStatus(await upload("x.pdf", pdf("x"), { kind: "memo" }), 422);
	expectStatus(await upload("x.pdf", pdf("x"), { kind: "receipt", doc_date: "14 March" }), 422);
	expectStatus(await upload("x.pdf", pdf("x"), { kind: "receipt", entity_id: "99999" }), 422);
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	expectStatus(await upload("x.pdf", pdf("x"), { kind: "statement", account_code: "9999" }), 422);
	const stmt = (await upload("statement.pdf", pdf("bank"), { kind: "statement", doc_date: "2025-12-31", title: "Chequing December", account_code: "1000" })).json();
	assert.deepEqual([stmt.account_code, stmt.account_name], ["1000", "Chequing"]);
	assert.equal(stmt.path, `statements/2025/${stmt.id}-statement.pdf`);

	// The file is served for the browser to show, sandboxed.
	const file = await request("GET", hydro.url, { cookie });
	expectStatus(file, 200);
	assert.equal(file.headers["content-type"], "application/pdf");
	assert.match(String(file.headers["content-disposition"]), /^inline; filename\*=UTF-8''Hydro%20March\.pdf$/);
	assert.equal(file.headers["content-security-policy"], "frame-ancestors 'self'"); // a PDF viewer doesn't run sandboxed; a PDF is only ever one by its bytes
	assert.equal(file.headers["x-content-type-options"], "nosniff");
	assert.equal(file.text, pdf("hydro").toString());
	expectStatus(await request("GET", hydro.url), 401);

	// Modules hear about new documents, read them and note what they did.
	assert.deepEqual((await call("GET", "/m/reader/seen")).json(), ["Hydro March", "Chequing December"]);
	assert.deepEqual((await call("GET", "/m/reader/todo")).json(), ["Hydro March"]);
	r = await call("POST", `/m/reader/read/${hydro.id}`);
	expectStatus(r, 200);
	assert.deepEqual(r.json(), { title: "Hydro March", text: pdf("hydro").toString(), url: hydro.url });
	assert.deepEqual((await call("GET", "/m/reader/todo")).json(), []);
	assert.deepEqual((await call("GET", `/documents/${hydro.id}`)).json().marks, [{ module: "reader", status: "done", note: "posted as entry 7" }]);
	// A PDF made in Ledger is filed the same way, marked as created by the module.
	r = await call("POST", "/m/reader/make");
	expectStatus(r, 200);
	const inv = r.json();
	assert.deepEqual([inv.origin, inv.source, inv.path, inv.added_by], ["created", "reader", `invoices/2026/${inv.id}-inv-0031.pdf`, "tester"]);
	assert.deepEqual((await call("GET", "/m/reader/seen")).json().length, 2, "a module isn't told about its own documents");
	expectStatus(await call("DELETE", `/m/reader/doc/${hydro.id}`), 403); // not the module's own
	expectStatus(await call("POST", "/m/reader/read/999999"), 404);

	// Statements go with their account, for people and modules alike.
	assert.deepEqual((await call("GET", "/m/reader/of/1000")).json(), [["Chequing December", "1000"]]);
	assert.deepEqual((await call("GET", "/m/reader/of/none")).json().map((x: any) => x[0]), ["Invoice 31", "Hydro March"]);
	r = await call("POST", `/m/reader/account/${inv.id}`, { account_code: "1000" });
	assert.equal(r.json().account_code, "1000");
	assert.equal((await call("POST", `/m/reader/account/${inv.id}`, { account_code: null })).json().account_code, null);
	expectStatus(await call("POST", `/m/reader/account/${inv.id}`, { account_code: "nope" }), 422);

	// Finding them.
	const titles = async (q: string) => (await call("GET", `/documents?${q}`)).json().data.map((d: any) => d.title);
	assert.deepEqual(await titles(""), ["Invoice 31", "Hydro March", "Chequing December"]);
	assert.deepEqual(await titles("kind=receipt"), ["Hydro March"]);
	assert.deepEqual(await titles("origin=created"), ["Invoice 31"]);
	assert.deepEqual(await titles("year=2025"), ["Chequing December"]);
	assert.deepEqual(await titles("q=hydro+card"), ["Hydro March"]);
	assert.deepEqual(await titles(`entity_id=${vendor.id}`), ["Hydro March"]);
	assert.deepEqual(await titles("account_code=1000"), ["Chequing December"]);
	assert.deepEqual(await titles("q=chequing"), ["Chequing December"]);
	expectStatus(await call("GET", "/documents?kind=memo"), 422);
	assert.deepEqual((await call("GET", "/documents")).json().folders.map((f: any) => [f.kind, f.year, f.count]), [["invoice", 2026, 1], ["receipt", 2026, 1], ["statement", 2025, 1]]);

	// Changing the kind or the date moves the file, so the folders stay true.
	r = await call("PATCH", `/documents/${hydro.id}`, { kind: "invoice", doc_date: "2025-11-30", title: "Hydro bill", entity_id: null });
	expectStatus(r, 200);
	assert.deepEqual([r.json().path, r.json().title, r.json().entity_id], [`invoices/2025/${hydro.id}-hydro-march.pdf`, "Hydro bill", null]);
	assert.equal((await readFile(path.join(root, r.json().path))).toString(), pdf("hydro").toString());
	assert.deepEqual(await readdir(path.join(root, "receipts")).catch(() => "gone"), "gone", "the empty folder was removed");
	expectStatus(await call("PATCH", `/documents/${hydro.id}`, { path: "../../etc" }), 422);

	expectStatus(await call("DELETE", `/documents/${stmt.id}`), 204);
	assert.deepEqual(await readdir(path.join(root, "statements")).catch(() => "gone"), "gone");
	expectStatus(await call("GET", `/documents/${stmt.id}`), 404);
	// A file that went missing (a restore from an uploaded dump) says so.
	await rm(path.join(root, `invoices/2026/${inv.id}-inv-0031.pdf`));
	expectStatus(await request("GET", inv.url, { cookie }), 404);
});

test("one file store: any file type, tags on files, extracted data, and no files of a module's own", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, request } = ta;
	const cookie = `${SESSION_COOKIE}=${ta.token}`;
	const db = app.db;
	const upload = (filename: string, data: Buffer, fields: Record<string, string>) => {
		const boundary = "----docs" + Math.random().toString(16).slice(2);
		const body = Buffer.concat([
			...Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)),
			Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
			data,
			Buffer.from(`\r\n--${boundary}--\r\n`),
		]);
		return request("POST", "/api/v1/documents", { rawBody: body, cookie, headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` } });
	};
	// A table with a binary column, as a module from before 0.27.0 might have.
	await db.query(`CREATE SCHEMA mod_hoarder; CREATE TABLE mod_hoarder.blobs (id int, content bytea)`);
	await loadModules(t, app, {
		// Built for the Ledger that has one file store.
		reader: {
			manifest: { ledger: ">=0.27.0" },
			code: `export default function (ctx) {
				const changes = [];
				ctx.documents.tags.onChange((c) => changes.push([c.document_id, c.action, c.tag, c.module_id]));
				ctx.route("GET", "/changes", () => changes);
				ctx.route("POST", "/keep", (req) => ctx.documents.add({ kind: "statement", filename: req.body.name, data: Buffer.from(req.body.text), origin: "imported", content_type: req.body.type }, req.user));
				ctx.route("POST", "/ensure", async (req) => { const r = await ctx.documents.ensure({ kind: "other", filename: req.body.name, data: Buffer.from(req.body.text) }, req.user, { announce: !req.body.quiet }); return { id: r.document.id, added: r.added }; });
				ctx.route("POST", "/dup", async (req) => { try { await ctx.documents.add({ kind: "other", filename: "again.csv", data: Buffer.from(req.body.text) }); return {}; } catch (e) { return { status: e.status, document_id: e.document_id }; } });
				ctx.route("POST", "/put", (req) => ctx.storage.put("a/b.csv", Buffer.from("x")));
				ctx.route("GET", "/old", () => ctx.storage.list(""));
				ctx.route("POST", "/tag/:id", (req) => ctx.documents.tags.set(req.params.id, req.body.tag, { note: req.body.note }, req.user));
				ctx.route("DELETE", "/tag/:id/:tag", (req) => ctx.documents.tags.remove(req.params.id, req.params.tag));
				ctx.route("POST", "/tags", (req) => ctx.documents.tags.setMany(req.body.ids, req.body.tag));
				ctx.route("GET", "/tagged/:tag", async (req) => (await ctx.documents.list({ tag: req.params.tag })).data.map((d) => d.title));
				ctx.route("GET", "/unread", async () => (await ctx.documents.list({ extracted: false })).data.map((d) => d.title));
				ctx.route("GET", "/csvs", async () => (await ctx.documents.list({ content_type: "text/csv" })).data.map((d) => d.title));
				ctx.route("POST", "/extract/:id", (req) => ctx.documents.setExtracted(req.params.id, req.body, req.user));
				ctx.route("GET", "/extracted/:id", (req) => ctx.documents.extracted(req.params.id));
				ctx.route("DELETE", "/extracted/:id", (req) => ctx.documents.clearExtracted(req.params.id));
				ctx.route("POST", "/hand/:id", (req) => ctx.files.send({ to: "taker", kind: "statement", document_id: req.params.id, meta: { account_code: "1000" } }, req.user));
				ctx.route("POST", "/hand-bytes", (req) => ctx.files.send({ to: "taker", kind: "transaction", filename: "lines.csv", contentType: "text/csv", data: Buffer.from(req.body.text) }, req.user));
			}`,
		},
		taker: {
			manifest: { ledger: ">=0.27.0", files: { accepts: ["statement", "transaction"] } },
			code: `export default function (ctx) {
				const added = [];
				ctx.documents.onAdded((d) => added.push(d.title));
				ctx.route("GET", "/added", () => added);
				ctx.route("GET", "/inbox", async () => { const out = []; for (const f of await ctx.files.inbox()) out.push([f.kind, f.filename, f.content_type, f.document_id, (await ctx.files.get(f.id)).data.toString()]); return out; });
				ctx.route("GET", "/sees/:id", (req) => ctx.documents.extracted(req.params.id));
			}`,
		},
		// Built for 0.27.0 but still keeping files in a table: not started.
		hoarder: { manifest: { ledger: ">=0.27.0" }, code: `export default function (ctx) { ctx.route("GET", "/x", () => 1); }` },
		// Built for an older Ledger: its own storage still works, and the Modules page says so.
		oldie: { manifest: { ledger: ">=0.19.0" }, code: `export default function (ctx) { ctx.route("POST", "/put", () => ctx.storage.put("a/b.csv", Buffer.from("x"))); }` },
	});

	// Any file is taken; what it is comes from its bytes, then its name, never from a name that claims to be a PDF or picture.
	let r = await upload("March statement.CSV", Buffer.from("Date,Description,Amount\n2026-03-01,Coffee,-4.50\n"), { kind: "statement" });
	expectStatus(r, 201);
	const csv = r.json();
	assert.deepEqual([csv.content_type, csv.path, csv.tags, csv.extracted], ["text/csv", `statements/${new Date().getFullYear()}/${csv.id}-march-statement.csv`, [], null]);
	const html = (await upload("page.html", Buffer.from("<html><script>alert(1)</script>"), { kind: "other" })).json();
	assert.equal(html.content_type, "text/html");
	const fake = (await upload("not-really.pdf", Buffer.from("MZ\x90 a program"), { kind: "other" })).json();
	assert.deepEqual([fake.content_type, fake.path.endsWith(".bin")], ["application/octet-stream", true]);
	const gif = (await upload("anim.dat", Buffer.from("GIF89a\x01\x00\x01\x00"), { kind: "other" })).json();
	assert.deepEqual([gif.content_type, gif.path.endsWith(".gif")], ["image/gif", true]);
	expectStatus(await upload("empty.csv", Buffer.alloc(0), { kind: "other" }), 422);

	// Text and pictures open in the browser, sandboxed; anything that could run downloads instead.
	let f = await request("GET", csv.url, { cookie });
	assert.deepEqual([f.headers["content-type"], String(f.headers["content-disposition"]).split(";")[0], f.headers["content-security-policy"], f.headers["x-content-type-options"]], ["text/csv; charset=utf-8", "inline", "sandbox; frame-ancestors 'self'", "nosniff"]);
	f = await request("GET", html.url, { cookie });
	assert.deepEqual([f.headers["content-type"], String(f.headers["content-disposition"]).split(";")[0], f.headers["content-security-policy"]], ["text/html; charset=utf-8", "attachment", "sandbox; frame-ancestors 'self'"]);
	f = await request("GET", fake.url, { cookie });
	assert.deepEqual([f.headers["content-type"], String(f.headers["content-disposition"]).split(";")[0]], ["application/octet-stream", "attachment"]);
	assert.match(String((await request("GET", csv.url + "?download=1", { cookie })).headers["content-disposition"]), /^attachment; filename\*=UTF-8''March%20statement\.csv$/);

	// Modules file anything too; the same file again is refused with the document it is (or used, with ensure).
	r = await call("POST", "/m/reader/keep", { name: "visa.qfx", text: "OFXHEADER:100" });
	expectStatus(r, 200);
	const qfx = r.json();
	assert.deepEqual([qfx.content_type, qfx.source, qfx.origin, qfx.kind], ["application/x-ofx", "reader", "imported", "statement"]);
	assert.equal((await call("POST", "/m/reader/keep", { name: "mail.unknownext", text: "From: a@b", type: "message/rfc822" })).json().content_type, "message/rfc822");
	assert.deepEqual((await call("POST", "/m/reader/dup", { text: "OFXHEADER:100" })).json(), { status: 409, document_id: qfx.id });
	assert.deepEqual((await call("POST", "/m/reader/ensure", { name: "x.qfx", text: "OFXHEADER:100" })).json(), { id: qfx.id, added: false });
	assert.equal((await call("POST", "/m/reader/ensure", { name: "notes.txt", text: "hello" })).json().added, true);
	// A module moving files it already handled into the store files them quietly: the others aren't told.
	assert.equal((await call("POST", "/m/reader/ensure", { name: "moved.txt", text: "an old file", quiet: true })).json().added, true);
	assert.deepEqual((await call("GET", "/m/taker/added")).json().filter((x: string) => x === "notes" || x === "moved"), ["notes"]);
	assert.deepEqual((await call("GET", "/m/reader/csvs")).json(), ["March statement"]);
	// The same bytes arriving several times at once still make one document.
	const same = await Promise.all(Array.from({ length: 6 }, () => call("POST", "/m/reader/ensure", { name: "burst.txt", text: "all at once" })));
	assert.deepEqual([new Set(same.map((x) => x.json().id)).size, same.filter((x) => x.json().added).length], [1, 1]);
	// A CSV that mentions a PDF header is still a CSV; a type given for a name without an extension names the stored file.
	assert.equal((await call("POST", "/m/reader/keep", { name: "bank.csv", text: "Date,Text\n2026-01-01,%PDF-1.4 invoice\n" })).json().content_type, "text/csv");
	assert.match((await call("POST", "/m/reader/keep", { name: "export", text: "x,y\n", type: "text/csv" })).json().path, /-export\.csv$/);

	// No files of a module's own: storage can't be written by a module built for 0.27.0, and one with a binary column isn't started.
	r = await call("POST", "/m/reader/put");
	expectStatus(r, 410);
	assert.match(r.json().error.message, /ctx\.documents\.add/);
	expectStatus(await call("GET", "/m/reader/old"), 200);
	expectStatus(await call("POST", "/m/oldie/put"), 200);
	expectStatus(await call("GET", "/m/hoarder/x"), 404);
	const mods = (await call("GET", "/modules")).json().modules;
	const mod = (id: string) => mods.find((m: any) => m.id === id);
	assert.deepEqual([mod("reader").own_files, mod("oldie").own_files, mod("hoarder").own_files], [false, true, false]);
	assert.match(app.modules.modules.get("hoarder")!.error ?? "", /keeps files in its own tables \(blobs\.content\)/);

	// Tags on files: set by a person or a module, seen by all, announced to modules that listen.
	r = await call("POST", `/documents/${csv.id}/tags`, { tag: "Overdue", note: "due 1 March" });
	expectStatus(r, 200);
	assert.deepEqual(r.json().tags.map((x: any) => [x.tag, x.note, x.module_id, x.set_by]), [["overdue", "due 1 March", null, "tester"]]);
	r = await call("POST", `/m/reader/tag/${csv.id}`, { tag: "paid", note: "entry 12" });
	assert.deepEqual(r.json().map((x: any) => [x.tag, x.module_id]), [["paid", "reader"]], "paid takes overdue off");
	expectStatus(await call("POST", `/documents/${csv.id}/tags`, { tag: "not a tag" }), 422);
	expectStatus(await call("POST", `/documents/${csv.id}/tags`, { tag: "extracted" }), 422); // only by saving what was read
	expectStatus(await call("POST", `/documents/999999/tags`, { tag: "paid" }), 404);
	assert.deepEqual((await call("POST", "/documents/tags", { document_ids: [csv.id, qfx.id], action: "set", tag: "posted" })).json(), { documents: 2, changed: 2 });
	assert.deepEqual((await call("POST", "/m/reader/tags", { ids: [csv.id, qfx.id, html.id], tag: "posted" })).json(), { documents: 3, changed: 1 });
	expectStatus(await call("POST", "/documents/tags", { document_ids: [csv.id, 999999], action: "set", tag: "posted" }), 422);
	assert.deepEqual((await call("GET", "/m/reader/tagged/posted")).json().sort(), ["March statement", "page", "visa"]);
	assert.deepEqual((await call("GET", `/documents?tag=paid`)).json().data.map((d: any) => d.title), ["March statement"]);
	r = await call("DELETE", `/documents/${csv.id}/tags/posted`);
	assert.deepEqual(r.json().tags.map((x: any) => x.tag), ["paid"]);
	assert.deepEqual((await call("POST", "/documents/tags", { document_ids: [qfx.id, html.id], action: "remove", tag: "posted" })).json(), { documents: 2, changed: 2 });
	assert.deepEqual((await call("GET", "/document-tags")).json().data.filter((x: any) => x.documents > 0 || x.tag === "extracted"), [{ tag: "extracted", documents: 0, standard: true }, { tag: "paid", documents: 1, standard: true }]);
	await new Promise((res) => setTimeout(res, 20));
	const changes = (await call("GET", "/m/reader/changes")).json();
	assert.deepEqual(changes.slice(0, 3), [[csv.id, "set", "overdue", null], [csv.id, "set", "paid", "reader"], [csv.id, "removed", "overdue", "reader"]]);

	// What was read out of a file is kept with it, once, for every module: the tag "extracted" says it is there.
	expectStatus(await call("GET", `/documents/${csv.id}/extracted`), 404);
	assert.equal((await call("GET", `/m/reader/extracted/${csv.id}`)).json(), null);
	r = await call("POST", `/m/reader/extract/${csv.id}`, { data: { type: "statement", currency: "CAD", transactions: [{ date: "2026-03-01", description: "Coffee", amount_cents: -450, balance_cents: null }] }, text: "Date,Description,Amount" });
	expectStatus(r, 200);
	assert.deepEqual([r.json().module_id, r.json().keys, r.json().has_text, r.json().extracted_by, r.json().url], ["reader", ["type", "currency", "transactions"], true, "tester", `/api/v1/documents/${csv.id}/extracted`]);
	let doc = (await call("GET", `/documents/${csv.id}`)).json();
	assert.deepEqual([doc.tags.map((x: any) => x.tag), doc.extracted.module_id, doc.extracted.keys.sort(), doc.extracted.has_text, doc.extracted.url], [["paid", "extracted"], "reader", ["currency", "transactions", "type"], true, `/api/v1/documents/${csv.id}/extracted`]);
	// Another module finds it instead of reading the file again, and adds to it: keys merge, null removes one.
	assert.equal((await call("GET", `/m/taker/sees/${csv.id}`)).json().data.transactions[0].amount_cents, -450);
	assert.equal((await call("GET", `/m/taker/sees/${csv.id}`)).json().data.transactions[0].balance_cents, null, "nulls inside the data stay");
	r = await call("POST", `/m/reader/extract/${csv.id}`, { data: { account: { last4: "1234" }, currency: null } });
	assert.deepEqual([Object.keys(r.json().data).sort(), r.json().text], [["account", "transactions", "type"], "Date,Description,Amount"]);
	r = await call("POST", `/m/reader/extract/${csv.id}`, { data: { type: "statement" }, text: null, replace: true });
	assert.deepEqual([r.json().data, r.json().text, r.json().has_text], [{ type: "statement" }, null, false]);
	expectStatus(await call("POST", `/m/reader/extract/${csv.id}`, {}), 422);
	expectStatus(await call("POST", `/m/reader/extract/${csv.id}`, { data: [1, 2] }), 422);
	expectStatus(await call("POST", `/m/reader/extract/999999`, { data: { a: 1 } }), 404);
	assert.deepEqual((await call("GET", "/documents?extracted=true")).json().data.map((d: any) => d.title), ["March statement"]);
	assert.ok(!(await call("GET", "/m/reader/unread")).json().includes("March statement"));
	assert.equal((await call("GET", `/documents/${csv.id}/extracted`)).json().data.type, "statement");
	// Taking the tag off forgets the data, so the file is read again.
	r = await call("DELETE", `/documents/${csv.id}/tags/extracted`);
	assert.deepEqual([r.json().tags.map((x: any) => x.tag), r.json().extracted], [["paid"], null]);
	await call("POST", `/m/reader/extract/${csv.id}`, { text: "just the text" });
	assert.equal((await call("DELETE", `/documents/${csv.id}/extracted`)).json().extracted, null);
	assert.ok((await call("GET", "/m/reader/unread")).json().includes("March statement"));

	// Handing a file to another module hands over the document, not a copy of its bytes.
	r = await call("POST", `/m/reader/hand/${csv.id}`);
	expectStatus(r, 200);
	assert.deepEqual([r.json().document_id, r.json().filename, r.json().content_type, r.json().size_bytes], [csv.id, "March statement.CSV", "text/csv", csv.size_bytes]);
	r = await call("POST", "/m/reader/hand-bytes", { text: "a,b\n1,2\n" });
	expectStatus(r, 200);
	const handed = r.json();
	assert.ok(handed.document_id > 0);
	assert.deepEqual((await call("GET", `/documents/${handed.document_id}`)).json().source, "reader");
	assert.equal((await db.query(`SELECT count(*)::int AS n FROM module_files WHERE data IS NOT NULL`)).rows[0].n, 0, "no bytes in the database");
	r = await call("GET", "/m/taker/inbox");
	assert.deepEqual(r.json(), [["transaction", "lines.csv", "text/csv", handed.document_id, "a,b\n1,2\n"], ["statement", "March statement.CSV", "text/csv", csv.id, "Date,Description,Amount\n2026-03-01,Coffee,-4.50\n"]]);
	assert.ok(!(await call("GET", "/m/taker/added")).json().includes("lines"), "the receiver isn't also told a document was added");
	expectStatus(await call("POST", `/m/reader/hand/999999`), 422);
	// A hand-off from before 0.27.0 (bytes in the database) is filed in Documents at startup.
	// One that can't be filed (an empty file) is left as it is and doesn't hold up the rest.
	await db.query(`INSERT INTO module_files (sender, recipient, kind, filename, content_type, size_bytes, sha256, data) VALUES ('reader', 'taker', 'statement', 'empty.csv', 'text/csv', 0, 'e', '')`);
	await db.query(`INSERT INTO module_files (sender, recipient, kind, filename, content_type, size_bytes, sha256, data) VALUES ('reader', 'taker', 'statement', 'old.ofx', 'application/x-ofx', 3, 'x', 'OLD')`);
	await fileOldHandoffs(app);
	assert.equal((await db.query(`SELECT document_id FROM module_files WHERE filename = 'empty.csv'`)).rows[0].document_id, null);
	const old = (await db.query(`SELECT document_id, data FROM module_files WHERE filename = 'old.ofx'`)).rows[0];
	assert.equal(old.data, null);
	assert.deepEqual([(await call("GET", `/documents/${old.document_id}`)).json().filename, (await call("GET", "/m/taker/inbox")).json().find((f: any) => f[1] === "old.ofx")[4]], ["old.ofx", "OLD"]);

	// Ledger reads a file once too: Reconcile takes a statement's transactions from what a module read out, without the AI
	// (none is set up here), and a card statement's purchases (money out, negative) make its balance go up.
	await createAccount(ta, "2100", "Visa", "liability", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	expectStatus(await call("POST", "/journal-entries", entry("2026-03-01", "Coffee", dr("6100", 450), cr("2100", 450))), 201);
	expectStatus(await call("POST", "/reconciliations/from-statement", { account_code: "2100", document_id: qfx.id }), 409); // not read yet, and no AI
	await call("POST", `/m/reader/extract/${qfx.id}`, { data: { type: "statement", period: { from: "2026-03-01", to: "2026-03-31" }, opening_balance_cents: 0, closing_balance_cents: 450, transactions: [{ date: "2026-03-01", description: "Coffee", amount_cents: -450 }] } });
	r = await call("POST", "/reconciliations/from-statement", { account_code: "2100", document_id: qfx.id });
	expectStatus(r, 201);
	assert.deepEqual(
		[r.json().reconciliation.statement_date, r.json().reconciliation.statement_balance_cents, r.json().reading.adds_up, r.json().reading.lines, r.json().reading.matched.length, r.json().difference_cents],
		["2026-03-31", 450, true, [{ date: "2026-03-01", description: "Coffee", amount_cents: 450 }], 1, 0],
	);
});

test("Reconcile against a statement PDF the AI reads", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, request } = ta;
	const cookie = `${SESSION_COOKIE}=${ta.token}`;
	const ai = await fakeAi(t);
	await mkdir(app.integrations.dir, { mode: 0o700 });
	const claude = { id: "main", name: "Claude", provider: "anthropic", api_key: "sk-test", base_url: ai.base, uses: ["text", "images"] };
	const uploadPdf = async (name: string, text: string) => {
		const boundary = "----stmt" + Math.random().toString(16).slice(2);
		const body = Buffer.concat([
			Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nstatement\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n\r\n`),
			Buffer.from(`%PDF-1.4\n${text}\n`),
			Buffer.from(`\r\n--${boundary}--\r\n`),
		]);
		const r = await request("POST", "/api/v1/documents", { rawBody: body, cookie, headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` } });
		expectStatus(r, 201);
		return r.json();
	};
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "2100", "Visa", "liability", "CAD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	const post = async (date: string, what: string, ...lines: Line[]) => expectStatus(await call("POST", "/journal-entries", entry(date, what, ...lines)), 201);
	await post("2026-03-02", "Deposit", dr("1000", 50000), cr("4000", 50000));
	await post("2026-03-05", "Cheque 101", dr("6100", 4510), cr("1000", 4510));
	await post("2026-03-20", "Paper", dr("6100", 12000), cr("1000", 12000));
	await post("2026-03-20", "Toner, same amount", dr("6100", 12000), cr("1000", 12000));
	await post("2026-03-28", "Deposit not on the statement yet", dr("1000", 7500), cr("4000", 7500));
	const march = await uploadPdf("march.pdf", "chequing march");

	// Without an LLM connection it says where to set one up, and nothing is started.
	let r = await call("POST", "/reconciliations/from-statement", { account_code: "1000", document_id: march.id });
	expectStatus(r, 409);
	assert.match(r.json().error.message, /Settings → LLM API/);
	// A provider that only gets the text of PDFs can't read a statement.
	await call("PUT", "/integrations/llm", { connections: [{ id: "local", name: "Local", provider: "ollama", model: "m", base_url: ai.base, uses: ["text", "images"] }] });
	r = await call("POST", "/reconciliations/from-statement", { account_code: "1000", document_id: march.id });
	expectStatus(r, 409);
	assert.match(r.json().error.message, /Local\) can't read PDFs/);
	expectStatus(await call("PUT", "/integrations/llm", { connections: [claude] }), 200);
	assert.equal((await call("GET", "/reconciliations")).json().data.length, 0);

	// The AI reads the statement; its closing date and balance start the reconciliation and matching lines are ticked.
	ai.json = {
		period_start: "2026-03-01",
		end_date: "2026-03-31",
		opening_balance: "0.00",
		closing_balance: "1,324.95",
		lines: [
			{ date: "2026-03-03", description: "DEPOSIT", amount: "500.00" },
			{ date: "2026-03-12", description: "CHQ 101", amount: "-45.10" },
			{ date: "2026-03-20", description: "STAPLES", amount: "-120.00" },
			{ date: "2026-03-31", description: "MONTHLY FEE", amount: "-9.95" },
			{ date: "2026-03-31", description: "TRANSFER IN", amount: "1000.00" },
			{ date: "soon", description: "unreadable", amount: "1.00" },
		],
	};
	r = await call("POST", "/reconciliations/from-statement", { account_code: "1000", document_id: march.id });
	expectStatus(r, 201);
	let d = r.json();
	const sent = ai.requests.at(-1)!;
	assert.equal(sent.body.messages.at(-1).content[0].type, "document");
	assert.match(sent.body.messages.at(-1).content.at(-1).text, /"Chequing" \(a bank account, CAD\)/);
	assert.deepEqual(
		[d.reconciliation.statement_date, d.reconciliation.statement_balance_cents, d.reconciliation.document_id, d.reconciliation.document_url, d.reconciliation.document_title],
		["2026-03-31", 132495, march.id, march.url, "march"],
	);
	assert.deepEqual([d.reading.lines.length, d.reading.adds_up, d.reading.opening_balance_cents, d.reading.closing_balance_cents], [5, true, 0, 132495]);
	const byWhat = Object.fromEntries(d.lines.map((l: any) => [l.description, l]));
	assert.deepEqual(
		Object.fromEntries(d.lines.map((l: any) => [l.description, l.cleared])),
		{ Deposit: true, "Cheque 101": true, Paper: true, "Toner, same amount": false, "Deposit not on the statement yet": false },
	);
	// Each statement line pairs with one journal line; the fee and the transfer aren't in the books.
	assert.deepEqual(d.reading.matched, [[byWhat.Deposit.transaction_id, 0], [byWhat["Cheque 101"].transaction_id, 1], [byWhat.Paper.transaction_id, 2]]);
	assert.deepEqual(d.reading.unmatched.map((i: number) => d.reading.lines[i].description), ["MONTHLY FEE", "TRANSFER IN"]);
	assert.equal(d.difference_cents, 132495 - (50000 - 4510 - 12000));
	// Nothing is finished by the AI: a person still has to.
	assert.equal(d.reconciliation.status, "open");
	expectStatus(await call("POST", `/reconciliations/${d.reconciliation.id}/finish`), 409);

	// The books catch up (the fee is entered); reading again ticks only what is new and keeps the person's own ticks.
	await post("2026-03-31", "Bank fee", dr("6100", 995), cr("1000", 995));
	const toner = byWhat["Toner, same amount"].transaction_id;
	await call("POST", `/reconciliations/${d.reconciliation.id}/cleared`, { clear: [toner], unclear: [byWhat.Paper.transaction_id] });
	r = await call("POST", `/reconciliations/${d.reconciliation.id}/pre-reconcile`);
	expectStatus(r, 200);
	d = r.json();
	const cleared = d.lines.filter((l: any) => l.cleared).map((l: any) => l.description);
	assert.deepEqual(cleared, ["Deposit", "Cheque 101", "Paper", "Toner, same amount", "Bank fee"]);
	assert.deepEqual(d.reading.unmatched.map((i: number) => d.reading.lines[i].description), ["TRANSFER IN"]);

	// Reconciling against a statement files it under that account, where modules and the Documents page find it.
	let docs = (await call("GET", "/documents?account_code=1000")).json().data;
	assert.deepEqual(docs.map((x: any) => [x.title, x.account_code, x.account_name]), [["march", "1000", "Chequing"]]);
	// A statement of one account can't be used to reconcile another, and the AI isn't asked.
	const asked = ai.requests.length;
	r = await call("POST", "/reconciliations/from-statement", { account_code: "2100", document_id: march.id });
	expectStatus(r, 422);
	assert.match(r.json().error.message, /belongs to 1000 Chequing/);
	expectStatus(await call("POST", "/reconciliations", { account_code: "2100", statement_date: "2026-03-31", statement_balance_cents: 0, document_id: march.id }), 422);
	assert.equal(ai.requests.length, asked);
	assert.equal((await call("GET", "/reconciliations?account_code=2100")).json().data.length, 0);

	// Another statement on the session: what was read from the old one is dropped.
	const other = await uploadPdf("other.pdf", "something else");
	r = await call("PATCH", `/reconciliations/${d.reconciliation.id}`, { document_id: other.id });
	assert.deepEqual([r.json().reconciliation.document_id, r.json().reading], [other.id, null]);
	r = await call("PATCH", `/reconciliations/${d.reconciliation.id}`, { document_id: null });
	assert.equal(r.json().reconciliation.document_url, null);
	expectStatus(await call("POST", `/reconciliations/${d.reconciliation.id}/pre-reconcile`), 409); // nothing attached
	expectStatus(await call("PATCH", `/reconciliations/${d.reconciliation.id}`, { document_id: 99999 }), 422);

	// A card statement read with the signs the other way round is put right by its balances.
	await post("2026-03-10", "Card purchase", dr("6100", 8000), cr("2100", 8000));
	await post("2026-03-25", "Card payment", dr("2100", 3000), cr("1000", 3000));
	const visa = await uploadPdf("visa.pdf", "visa march");
	ai.json = { period_start: null, end_date: "2026-03-31", opening_balance: "0", closing_balance: "50.00", lines: [{ date: "2026-03-10", description: "STORE", amount: "-80.00" }, { date: "2026-03-26", description: "PAYMENT - THANK YOU", amount: "30.00" }] };
	r = await call("POST", "/reconciliations/from-statement", { account_code: "2100", document_id: visa.id });
	expectStatus(r, 201);
	d = r.json();
	assert.deepEqual(d.reading.lines.map((l: any) => l.amount_cents), [8000, -3000]);
	assert.deepEqual([d.reading.matched.length, d.difference_cents], [2, 0]);
	assert.match(ai.requests.at(-1)!.body.messages.at(-1).content.at(-1).text, /a credit card or loan/);
	// Until it is finished the statement isn't "reconciled"; afterwards it is, and can be left out of lists.
	assert.equal((await call("GET", `/documents/${visa.id}`)).json().reconciled, false);
	expectStatus(await call("POST", `/reconciliations/${d.reconciliation.id}/finish`), 200);
	assert.equal((await call("GET", `/documents/${visa.id}`)).json().reconciled, true);
	const names = async (q: string) => (await call("GET", `/documents?kind=statement&${q}`)).json().data.map((x: any) => x.title).sort();
	assert.deepEqual(await names("reconciled=true"), ["visa"]);
	assert.deepEqual(await names("reconciled=false"), ["march", "other"]);
	// Undoing the reconciliation takes the tag off again.
	expectStatus(await call("POST", `/reconciliations/${d.reconciliation.id}/undo`), 200);
	assert.equal((await call("GET", `/documents/${visa.id}`)).json().reconciled, false);
	expectStatus(await call("POST", `/reconciliations/${d.reconciliation.id}/finish`), 200);

	// A document that isn't a statement starts nothing.
	ai.json = { period_start: null, end_date: null, opening_balance: null, closing_balance: null, lines: [] };
	const memo = await uploadPdf("memo.pdf", "not a statement");
	r = await call("POST", "/reconciliations/from-statement", { account_code: "4000", document_id: memo.id });
	expectStatus(r, 422);
	assert.match(r.json().error.message, /is it a statement/);
	// A manual start can carry the statement too.
	r = await call("POST", "/reconciliations", { account_code: "4000", statement_date: "2026-03-31", statement_balance_cents: 0, document_id: memo.id });
	expectStatus(r, 201);
	assert.equal(r.json().reconciliation.document_id, memo.id);
	assert.equal((await call("GET", `/documents/${memo.id}`)).json().account_code, "4000");
});

test("A mailbox over IMAP and SMTP (Proton Mail Bridge) shared with modules", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	const pdf = Buffer.from("%PDF-1.4 fake");
	const bill = (from: string, subject: string) =>
		Buffer.from(
			[
				`From: ${from}`,
				"To: me@proton.me",
				`Subject: =?UTF-8?B?${Buffer.from(subject).toString("base64")}?=`,
				"Date: Tue, 03 Mar 2026 10:00:00 -0500",
				"MIME-Version: 1.0",
				'Content-Type: multipart/mixed; boundary="outer"',
				"",
				"--outer",
				"Content-Type: text/plain; charset=utf-8",
				"",
				"Amount due: $85.50",
				"--outer",
				'Content-Type: application/pdf; name="bill.pdf"',
				"Content-Disposition: attachment; filename=\"bill.pdf\"",
				"Content-Transfer-Encoding: base64",
				"",
				pdf.toString("base64"),
				"--outer--",
				"",
			].join("\r\n"),
		);
	const mail = await fakeMail(t, new Map([[4, bill("Rogers <billing@rogers.example>", "Your bill")], [9, bill("=?UTF-8?Q?Hydro-Qu=C3=A9bec?= <factures@hydro.example>", "Votre facture — mars")]]));
	await loadModules(t, app, {
		bills: `export default function (ctx) {
			ctx.route("GET", "/status", () => ctx.mail.status());
			ctx.route("POST", "/search", (req) => ctx.mail.search(req.body));
			ctx.route("GET", "/message/:id", (req) => ctx.mail.message(req.params.id));
			ctx.route("GET", "/pdf/:id", async (req) => ({ bytes: (await ctx.mail.attachment(req.params.id, "0")).toString("latin1"), raw: (await ctx.mail.raw(req.params.id)).length }));
			ctx.route("POST", "/send", (req) => ctx.mail.send(req.body));
		}`,
	});
	await mkdir(app.integrations.dir, { mode: 0o700 });

	// Nothing set up: no mailbox of either kind.
	assert.deepEqual((await call("GET", "/m/bills/status")).json(), { connected: false, kind: null, account: "", canRead: false, canSend: false });
	let r = await call("GET", "/integrations/mail");
	expectStatus(r, 200);
	assert.equal(r.json().config.connected, false);
	const proton = r.json().config.presets.find((p: any) => p.id === "proton").values;
	assert.deepEqual([proton.imap_host, proton.imap_security, proton.trust_certificate], ["127.0.0.1", "starttls", true]);

	for (const bad of [{ imap_port: 0 }, { imap_host: "bad host" }, { account: "not-an-address" }, { imap_security: "ssl" }, { allow_read: ["Bad Id"] }, { nope: 1 }]) {
		expectStatus(await call("PUT", "/integrations/mail", bad), 422);
	}
	const settings = { account: "me@proton.me", from_name: "Books", username: "me@proton.me", password: "wrong", imap_host: "127.0.0.1", imap_port: mail.imapPort, imap_security: "none", smtp_host: "127.0.0.1", smtp_port: mail.smtpPort, smtp_security: "none" };
	r = await call("PUT", "/integrations/mail", settings);
	expectStatus(r, 200);
	assert.equal(r.json().config.connected, true);
	assert.equal(r.json().config.has_password, true);
	assert.equal(JSON.stringify(r.json()).includes("wrong"), false); // the password never leaves the server
	// The test signs in both ways and says what the server said.
	r = await call("POST", "/integrations/mail/test");
	assert.equal(r.json().imap.ok, false);
	assert.match(r.json().imap.message, /refused the login/);
	assert.match(r.json().smtp.message, /refused the login.*535/);
	// A saved password isn't sent to another server.
	expectStatus(await call("PUT", "/integrations/mail", { imap_host: "elsewhere.example" }), 422);
	await call("PUT", "/integrations/mail", { password: "bridge-pass" });
	r = await call("POST", "/integrations/mail/test");
	assert.deepEqual(r.json(), { imap: { ok: true, message: "Signed in; 2 messages in INBOX." }, smtp: { ok: true, message: "Signed in; ready to send." } });

	// Modules need permission, separately for reading and sending.
	r = await call("POST", "/m/bills/search", {});
	expectStatus(r, 403);
	assert.match(r.json().error.message, /Settings → Mail/);
	await call("PUT", "/integrations/mail", { allow_read: ["bills"] });
	assert.deepEqual((await call("GET", "/m/bills/status")).json(), { connected: true, kind: "imap", account: "me@proton.me", canRead: true, canSend: false });
	r = await call("POST", "/m/bills/search", {});
	expectStatus(r, 200);
	assert.deepEqual(r.json().messages.map((m: any) => [m.id, m.from, m.subject]), [
		["7.9", "Hydro-Québec <factures@hydro.example>", "Votre facture — mars"],
		["7.4", "Rogers <billing@rogers.example>", "Your bill"],
	]);
	assert.equal(r.json().messages[0].date, "2026-03-03T15:00:00.000Z");
	r = await call("POST", "/m/bills/search", { from: "rogers", since: "2026-01-01", max: 5 });
	assert.deepEqual(r.json().messages.map((m: any) => m.id), ["7.4"]);
	assert.match(mail.imapLog.at(-3)!, /UID SEARCH FROM "rogers" SINCE 1-Jan-2026$/);
	// Text that isn't ASCII goes as a literal.
	r = await call("POST", "/m/bills/search", { from: "Québec" });
	assert.deepEqual(r.json().messages.map((m: any) => m.id), ["7.9"]);
	assert.match(mail.imapLog.at(-3)!, /UID SEARCH CHARSET UTF-8 FROM Québec$/);
	expectStatus(await call("POST", "/m/bills/search", { since: "soon" }), 422);
	expectStatus(await call("POST", "/m/bills/search", { label: "x" }), 422);

	r = await call("GET", "/m/bills/message/7.4");
	expectStatus(r, 200);
	assert.equal(r.json().text, "Amount due: $85.50");
	assert.deepEqual(r.json().attachments, [{ attachmentId: "0", filename: "bill.pdf", mimeType: "application/pdf", size: pdf.length }]);
	assert.equal((await call("GET", "/m/bills/pdf/7.4")).json().bytes, pdf.toString("latin1"));
	expectStatus(await call("GET", "/m/bills/message/7.5"), 404);
	expectStatus(await call("GET", "/m/bills/message/8.4"), 404); // the mailbox was rebuilt since
	expectStatus(await call("GET", "/m/bills/message/abc"), 422);
	assert.equal(mail.imapLog.some((l) => /SELECT|STORE/.test(l)), false, "the mailbox is only ever read");

	// Sending.
	const letter = { to: "Ann <ann@example.com>", bcc: "audit@example.com", subject: "Invoice 12", text: "Hello.\n.dot line\n", attachments: [{ filename: "inv.pdf", contentType: "application/pdf", content: "%PDF" }] };
	expectStatus(await call("POST", "/m/bills/send", letter), 403);
	await call("PUT", "/integrations/mail", { allow_send: ["bills"] });
	expectStatus(await call("POST", "/m/bills/send", { ...letter, to: "not an address" }), 422);
	r = await call("POST", "/m/bills/send", letter);
	expectStatus(r, 200);
	assert.match(r.json().id, /^[0-9a-f]{32}@proton\.me$/);
	const sent = mail.sent.at(-1)!;
	assert.deepEqual([sent.from, sent.to], ["me@proton.me", ["ann@example.com", "audit@example.com"]]);
	assert.match(sent.data, /^From: "Books" <me@proton\.me>\r\nDate: [^\r]+ \+0000\r\nMessage-ID: <[0-9a-f]{32}@proton\.me>\r\nTo: Ann <ann@example\.com>\r\nSubject: Invoice 12\r\n/);
	assert.equal(/^Bcc:/m.test(sent.data), false, "blind copies aren't named in the message");
	assert.match(sent.data, /filename="inv\.pdf"/);
	r = await call("POST", "/m/bills/send", { to: "nobody@example.com", subject: "x", text: "y" });
	expectStatus(r, 502);
	assert.match(r.json().error.message, /recipient nobody@example\.com.*550/);
});

test("Gmail shared with modules", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	const g = await fakeGmail(t);
	app.integrations.gmail = { auth: g.base, oauth: g.base, gmail: g.base };
	await mkdir(app.integrations.dir, { mode: 0o700 });
	await loadModules(t, app, {
		bills: `export default function (ctx) {
			ctx.route("GET", "/status", () => ctx.gmail.status());
			ctx.route("GET", "/bills", () => ctx.gmail.search("bill newer_than:30d", { max: 10 }));
			ctx.route("GET", "/any-mailbox", async () => ({ status: await ctx.mail.status(), found: await ctx.mail.search({ text: "bill", since: "2026-03-02" }) }));
			ctx.route("GET", "/msg/:id", async (req) => {
				const m = await ctx.gmail.message(req.params.id);
				const pdf = await ctx.gmail.attachment(m.id, m.attachments[0].attachmentId);
				const raw = await ctx.gmail.raw(m.id);
				return { ...m, pdf: pdf.toString(), raw: raw.toString() };
			});
			ctx.route("POST", "/send", () => ctx.gmail.send({ to: "client@example.com", subject: "Invoice 31 — €", text: "Hi", html: "<p>Hi</p>",
				attachments: [{ filename: "inv.pdf", contentType: "application/pdf", content: Buffer.from("%PDF-1") }] }));
			ctx.route("POST", "/send-bad", () => ctx.gmail.send({ to: "not an address", subject: "x", text: "y" }));
		}`,
	});

	let r = await call("GET", "/m/bills/status");
	assert.deepEqual(r.json(), { connected: false, account: "", canRead: false, canSend: false });
	expectStatus(await call("GET", "/m/bills/bills"), 409);
	expectStatus(await call("POST", "/integrations/gmail/start"), 409); // no client yet

	r = await call("PUT", "/integrations/gmail", { client_id: "123-abc.apps.googleusercontent.com", client_secret: "gsecret" });
	expectStatus(r, 200);
	assert.equal(r.json().config.has_client_secret, true);
	assert.equal(JSON.stringify(r.json()).includes("gsecret"), false);
	// Connect read-only first (the user unticks sending on Google's page)...
	const connect = async (grantSend: boolean) => {
		g.grantSend = grantSend;
		const s = await call("POST", "/integrations/gmail/start", { send: true });
		expectStatus(s, 200);
		const a = new URL(s.json().auth_url);
		g.lastChallenge = a.searchParams.get("code_challenge")!;
		return call("POST", "/integrations/gmail/finish", { url: `http://127.0.0.1/?state=${a.searchParams.get("state")}&code=good-code` });
	};
	r = await connect(false);
	expectStatus(r, 200);
	assert.deepEqual([r.json().config.connected, r.json().config.can_send], [true, false]);
	// ...then allow sending without disconnecting.
	r = await connect(true);
	expectStatus(r, 200);
	assert.deepEqual([r.json().config.connected, r.json().config.can_send], [true, true]);
	assert.deepEqual(g.revoked, []); // the earlier grant isn't revoked (that would revoke the new one too)

	r = await call("POST", "/integrations/gmail/start", { send: true });
	expectStatus(r, 200);
	const auth = new URL(r.json().auth_url);
	assert.equal(auth.searchParams.get("redirect_uri"), "http://127.0.0.1");
	assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
	assert.match(auth.searchParams.get("scope")!, /gmail\.readonly .*gmail\.send/);
	g.lastChallenge = auth.searchParams.get("code_challenge")!;
	const state = auth.searchParams.get("state")!;
	// Pasting an address from another attempt, or a bad code, is refused.
	expectStatus(await call("POST", "/integrations/gmail/finish", { url: `http://127.0.0.1/?state=other&code=good-code` }), 422);
	expectStatus(await call("POST", "/integrations/gmail/finish", { url: `http://127.0.0.1/?state=${state}&code=bad-code` }), 422);
	r = await call("POST", "/integrations/gmail/finish", { url: `http://127.0.0.1/?state=${state}&code=good-code&scope=x` });
	expectStatus(r, 200);
	assert.deepEqual([r.json().config.connected, r.json().config.account, r.json().config.can_send], [true, "me@example.com", true]);

	// Connected, but the module isn't allowed yet.
	r = await call("GET", "/m/bills/bills");
	expectStatus(r, 403);
	assert.match(r.json().error.message, /allowed to read mail/);
	await call("PUT", "/integrations/gmail", { allow_read: ["bills"] });
	r = await call("GET", "/m/bills/bills");
	expectStatus(r, 200);
	assert.deepEqual(r.json().messages.map((m: any) => [m.id, m.from, m.subject]), [
		["m1", "Hydro <bills@hydro.example>", "Your bill m1"],
		["m2", "Hydro <bills@hydro.example>", "Your bill m2"],
	]);
	assert.equal(r.json().nextPageToken, "p2");
	// ctx.mail reads the same Gmail account when no IMAP mailbox is set up.
	r = await call("GET", "/m/bills/any-mailbox");
	expectStatus(r, 200);
	assert.deepEqual([r.json().status.kind, r.json().status.canRead], ["gmail", true]);
	assert.deepEqual(r.json().found.messages.map((m: any) => m.id), ["m1", "m2"]);
	assert.deepEqual(Object.keys(r.json().found.messages[0]), ["id", "date", "from", "to", "subject", "snippet"]);
	r = await call("GET", "/m/bills/msg/m1");
	assert.deepEqual([r.json().text, r.json().html, r.json().attachments[0].filename, r.json().pdf], ["Amount due: $42.00", "<p>Amount due</p>", "bill.pdf", "%PDF"]);
	assert.match(r.json().raw, /Amount due: \$42.00/);
	expectStatus(await call("GET", "/m/bills/msg/..%2Fx"), 422);

	expectStatus(await call("POST", "/m/bills/send"), 403); // reading allowed, sending not
	await call("PUT", "/integrations/gmail", { allow_send: ["bills"] });
	r = await call("POST", "/m/bills/send");
	expectStatus(r, 200);
	assert.deepEqual(r.json(), { id: "sent1", threadId: "st1" });
	const mime = g.sent[0]!;
	assert.match(mime, /^To: client@example.com\r\n/);
	assert.match(mime, /Subject: =\?UTF-8\?B\?/); // non-ASCII subject encoded
	assert.match(mime, /multipart\/mixed[\s\S]*multipart\/alternative[\s\S]*filename="inv.pdf"/);
	expectStatus(await call("POST", "/m/bills/send-bad"), 422);
	assert.deepEqual((await call("GET", "/m/bills/status")).json(), { connected: true, account: "me@example.com", canRead: true, canSend: true });

	r = await call("POST", "/integrations/gmail/disconnect");
	assert.equal(r.json().config.connected, false);
	assert.deepEqual(g.revoked, ["ref-1"]);
	expectStatus(await call("GET", "/m/bills/bills"), 409);
});

test("journal list can hide reversed entries", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	await createAccount(ta, "1000", "Bank", "asset", "CAD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	for (const d of ["Kept", "Mistake"]) expectStatus(await call("POST", "/journal-entries", entry("2026-10-01", d, dr("1000", 100), cr("4000", 100))), 201);
	expectStatus(await call("POST", "/journal-entries/2/reverse", { entry_date: "2026-10-02" }), 201);
	const list = async (q: string) => (await call("GET", `/journal-entries${q}`)).json().data.map((e: any) => e.description);
	assert.equal((await list("")).length, 3);
	assert.deepEqual(await list("?hide_reversed=true"), ["Kept"]);
	assert.equal((await list("?hide_reversed=false")).length, 3);
	expectStatus(await call("GET", "/journal-entries?hide_reversed=maybe"), 422);
});

test("modules hand files to each other", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await loadModules(t, app, {
		downloads: `export default function (ctx) {
			ctx.route("GET", "/targets", (req) => ctx.files.targets(req.query.get("kind") || undefined));
			ctx.route("POST", "/send", (req) => ctx.files.send({ to: req.body.to, kind: req.body.kind, filename: "oct.csv", contentType: "text/csv",
				data: Buffer.from("date,amount\\n2026-10-01,12.50\\n"), meta: { account_code: "1000" }, note: "October statement" }, req.user));
			ctx.route("GET", "/outbox", () => ctx.files.outbox());
			ctx.route("GET", "/peek/:id", async (req) => (await ctx.files.get(req.params.id)).data.toString());
			ctx.route("DELETE", "/withdraw/:id", (req) => ctx.files.remove(req.params.id));
		}`,
		autosort: {
			manifest: { files: { accepts: ["statement", "bill"] } },
			code: `let got = [];
			export default function (ctx) {
				ctx.files.onReceive((f) => { got.push(f.id + ":" + f.kind + ":" + f.filename); });
				ctx.route("GET", "/got", () => got);
				ctx.route("GET", "/inbox", (req) => ctx.files.inbox({ status: req.query.get("status") || undefined }));
				ctx.route("POST", "/take/:id", async (req) => {
					const f = await ctx.files.get(req.params.id);
					return ctx.files.update(f.id, { status: "done", result: "12 transactions, " + f.data.length + " bytes" });
				});
			}`,
		},
	});

	let r = await call("GET", "/m/downloads/targets?kind=statement");
	assert.deepEqual(r.json(), [{ id: "autosort", name: "AUTOSORT", version: "1.0.0", accepts: ["statement", "bill"] }]);
	assert.deepEqual((await call("GET", "/m/downloads/targets?kind=receipt")).json(), []);
	expectStatus(await call("GET", "/m/downloads/targets?kind=photo"), 422);

	r = await call("POST", "/m/downloads/send", { to: "autosort", kind: "statement" });
	expectStatus(r, 200);
	const id = r.json().id;
	assert.deepEqual([r.json().status, r.json().size_bytes, r.json().sent_by, r.json().meta], ["new", 29, "tester", { account_code: "1000" }]);
	await new Promise((res) => setTimeout(res, 50));
	assert.deepEqual((await call("GET", "/m/autosort/got")).json(), [`${id}:statement:oct.csv`]);
	// Kinds the receiver doesn't take, unknown or non-receiving modules are refused.
	expectStatus(await call("POST", "/m/downloads/send", { to: "autosort", kind: "receipt" }), 409);
	expectStatus(await call("POST", "/m/downloads/send", { to: "downloads", kind: "statement" }), 409);
	expectStatus(await call("POST", "/m/downloads/send", { to: "nope", kind: "bill" }), 409);
	expectStatus(await call("POST", "/m/downloads/send", { to: "autosort", kind: "photo" }), 422);

	r = await call("GET", "/m/autosort/inbox?status=new");
	assert.deepEqual(r.json().map((f: any) => [f.id, f.sender, f.kind, f.note]), [[id, "downloads", "statement", "October statement"]]);
	assert.equal(r.json()[0].data, undefined); // listings carry no bytes
	r = await call("POST", `/m/autosort/take/${id}`);
	assert.deepEqual([r.json().status, r.json().result], ["done", "12 transactions, 29 bytes"]);
	r = await call("GET", "/m/downloads/outbox");
	assert.deepEqual(r.json().map((f: any) => [f.recipient, f.status, f.result]), [["autosort", "done", "12 transactions, 29 bytes"]]);
	assert.equal((await call("GET", `/m/downloads/peek/${id}`)).json(), "date,amount\n2026-10-01,12.50\n");
	// Only the receiver changes the status; the sender can't withdraw a file already taken.
	expectStatus(await call("DELETE", `/m/downloads/withdraw/${id}`), 409);
	expectStatus(await call("GET", "/m/downloads/peek/999"), 404);
	// No journal entries were posted.
	assert.equal(await ta.countRows("journal_entries"), 0);
});

test("organizations keep books apart", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, request } = ta;
	const loginAs = async (username: string, password: string) => {
		const r = await request("POST", "/api/v1/auth/login", { body: { username, password } });
		expectStatus(r, 200);
		const cookie = `${SESSION_COOKIE}=${sessionFrom(r).value}`;
		return (method: string, p: string, body?: unknown) => request(method, "/api/v1" + p, { body, cookie });
	};

	// A new user with personal books of their own and a starter chart.
	let r = await call("POST", "/users", {
		username: "sam",
		password: "sam-password",
		role: "admin",
		organization: { mode: "new", name: "Sam's books", kind: "personal", chart: "CAD" },
	});
	expectStatus(r, 201);
	assert.equal(r.json().role, "none");
	assert.equal(r.json().server_admin, false);
	const samOrg = r.json().organizations[0];
	assert.deepEqual({ ...samOrg, id: 0 }, { id: 0, name: "Sam's books", kind: "personal", status: "ready", role: "admin" });

	const sam = await loginAs("sam", "sam-password");
	r = await sam("GET", "/auth/me");
	expectStatus(r, 200);
	assert.equal(r.json().organization.name, "Sam's books");
	assert.equal(r.json().role, "admin");
	assert.equal(r.json().server_admin, false);
	assert.equal(r.json().organizations.length, 1);
	const samAccounts = (await sam("GET", "/accounts")).json().data;
	assert.ok(samAccounts.some((a: any) => a.name === "Groceries" && a.currency === "CAD"), JSON.stringify(samAccounts));
	assert.equal((await call("GET", "/accounts")).json().data.length, 0, "the main books stay empty");

	// Entries stay in their own books.
	r = await sam("POST", "/journal-entries", {
		entry_date: "2026-11-01",
		description: "Groceries",
		lines: [
			{ account_code: "5100", debit_cents: 4250 },
			{ account_code: "1000", credit_cents: 4250 },
		],
	});
	expectStatus(r, 201);
	assert.equal((await sam("GET", "/journal-entries")).json().data.length, 1);
	assert.equal((await call("GET", "/journal-entries")).json().data.length, 0);

	// Running the server and managing organizations stay with the main books' admins.
	expectStatus(await sam("POST", "/organizations", { name: "Mine", kind: "business" }), 403);
	expectStatus(await sam("PATCH", `/organizations/${samOrg.id}`, { name: "Renamed" }), 403);
	expectStatus(await sam("GET", "/system/update"), 403);

	// Someone added to an existing organization sees its books.
	r = await call("POST", "/users", { username: "kim", password: "kim-password", role: "viewer", organization: { mode: "existing", organization_id: samOrg.id } });
	expectStatus(r, 201);
	const kim = await loginAs("kim", "kim-password");
	assert.equal((await kim("GET", "/accounts")).json().data.length, samAccounts.length);
	expectStatus(await kim("POST", "/accounts", { code: "9", name: "x", type: "asset", currency: "CAD" }), 403);

	// An organization's admin manages that organization's users, and nothing beyond it.
	r = await sam("GET", "/users");
	expectStatus(r, 200);
	assert.deepEqual(r.json().data.map((u: any) => [u.username, u.role, u.organizations.map((o: any) => o.role), u.manageable]), [["kim", "none", ["viewer"], true], ["sam", "none", ["admin"], true]], "only its members; nothing about the main books");
	expectStatus(await kim("GET", "/users"), 403);
	r = await sam("POST", "/users", { username: "lee", password: "lee-password", role: "bookkeeper" });
	expectStatus(r, 201);
	assert.deepEqual(r.json().organizations.map((o: any) => [o.id, o.role]), [[samOrg.id, "bookkeeper"]]);
	assert.equal((await call("GET", "/users")).json().data.find((u: any) => u.username === "lee").role, "none", "no access to the main books");
	expectStatus(await sam("POST", "/users", { username: "max", password: "max-password", role: "admin", organization: { mode: "main" } }), 403);
	expectStatus(await sam("POST", "/users", { username: "max", password: "max-password", role: "admin", organization: { mode: "new", name: "Max Co", kind: "business" } }), 403);
	expectStatus(await sam("PUT", `/users/kim/organizations/${samOrg.id}`, { role: "bookkeeper" }), 200);
	expectStatus(await sam("PUT", `/users/kim/organizations/1`, { role: "admin" }), 403);
	expectStatus(await sam("PUT", `/users/sam/organizations/${samOrg.id}`, { role: "viewer" }), 403);
	expectStatus(await sam("PATCH", "/users/kim", { role: "admin" }), 403);
	expectStatus(await sam("PATCH", "/users/lee", { password: "lee-new-password" }), 200);
	expectStatus(await sam("PATCH", "/users/lee", { is_active: false }), 200);
	// People outside the organization don't exist for its admin; shared users keep their password.
	expectStatus(await sam("PATCH", "/users/tester", { password: "taken-over-123" }), 404);
	// Nor can it pull someone from elsewhere into its books, or learn that the name exists: a main-books admin adds them.
	expectStatus(await sam("PUT", `/users/tester/organizations/${samOrg.id}`, { role: "viewer" }), 404);
	expectStatus(await sam("PUT", `/users/nobody-at-all/organizations/${samOrg.id}`, { role: "viewer" }), 404);
	expectStatus(await sam("DELETE", `/users/tester/organizations/${samOrg.id}`), 404);
	// What root mode did to the server's users is not its to see, and a dump file from outside is not its to restore.
	assert.ok((await sam("GET", "/root-actions")).json().data.every((x: any) => x.scope === "books"));
	expectStatus(await sam("POST", "/backups/restore/upload/finish", { filename: "x.dump" }), 403);
	expectStatus(await sam("POST", "/backups/restore", { source: "upload", confirm: "RESTORE" }), 403);
	expectStatus(await call("PUT", `/users/tester/organizations/${samOrg.id}`, { role: "viewer" }), 200);
	expectStatus(await sam("PATCH", "/users/tester", { password: "taken-over-123" }), 403);
	expectStatus(await sam("PATCH", "/users/tester", { is_active: false }), 403);
	assert.equal((await sam("GET", "/users")).json().data.find((u: any) => u.username === "tester").manageable, false);
	expectStatus(await sam("DELETE", `/users/lee/organizations/${samOrg.id}`), 200);
	expectStatus(await sam("DELETE", `/users/sam/organizations/${samOrg.id}`), 403);

	// An admin of the main books can join it too, and switch between books.
	expectStatus(await call("PUT", `/users/tester/organizations/${samOrg.id}`, { role: "bookkeeper" }), 200);
	r = await call("POST", "/auth/organization", { organization_id: samOrg.id });
	expectStatus(r, 200);
	assert.equal(r.json().organization.name, "Sam's books");
	assert.equal(r.json().role, "bookkeeper");
	assert.equal(r.json().server_admin, true);
	assert.equal((await call("GET", "/journal-entries")).json().data.length, 1);
	expectStatus(await call("POST", "/auth/organization", { organization_id: 1 }), 200);
	assert.equal((await call("GET", "/journal-entries")).json().data.length, 0);
	expectStatus(await sam("POST", "/auth/organization", { organization_id: 1 }), 403);

	// Taking the only access away ends the session.
	expectStatus(await call("DELETE", `/users/kim/organizations/${samOrg.id}`), 200);
	expectStatus(await kim("GET", "/auth/me"), 401);
	r = await request("POST", "/api/v1/auth/login", { body: { username: "kim", password: "kim-password" } });
	expectStatus(r, 401);

	// Organizations created from Settings; the creator becomes its admin.
	r = await call("POST", "/organizations", { name: "Side gig", kind: "business", chart: "USD" });
	expectStatus(r, 201);
	assert.equal(r.json().status, "ready");
	assert.equal((await call("GET", "/organizations")).json().data.length, 3);
	assert.equal((await sam("GET", "/organizations")).json().data.length, 1);
	r = await call("GET", "/auth/me");
	assert.deepEqual(r.json().organizations.map((o: any) => [o.name, o.role]), [["Main books", "admin"], ["Sam's books", "bookkeeper"], ["Side gig", "admin"]]);

	// The main books can be archived: nobody opens in them, their data and roles stay.
	expectStatus(await call("PATCH", `/organizations/${samOrg.id}`, { archived: true }), 422);
	expectStatus(await call("POST", "/users", { username: "mona", password: "mona-password", role: "viewer" }), 201);
	r = await call("PATCH", "/organizations/1", { archived: true });
	expectStatus(r, 409);
	assert.match(r.json().error.message, /mona has no other books/);
	expectStatus(await call("PATCH", "/users/mona", { role: "none" }), 200);
	expectStatus(await sam("PATCH", "/organizations/1", { archived: true }), 403);
	r = await call("PATCH", "/organizations/1", { archived: true });
	expectStatus(r, 200);
	assert.equal(r.json().archived, true);
	r = await call("GET", "/auth/me");
	assert.equal(r.json().organization.name, "Sam's books", "the session moved out of the main books");
	assert.equal(r.json().server_admin, true);
	assert.deepEqual(r.json().organizations.map((o: any) => o.name), ["Sam's books", "Side gig"]);
	expectStatus(await call("POST", "/auth/organization", { organization_id: 1 }), 403);
	r = await (await loginAs("tester", "correct horse battery"))("GET", "/auth/me");
	assert.equal(r.json().organization.id, samOrg.id, "logging in no longer opens the main books");
	assert.equal((await call("GET", "/organizations")).json().data.find((o: any) => o.id === 1).archived, true);
	r = await call("PATCH", "/organizations/1", { archived: false });
	expectStatus(r, 200);
	assert.equal(r.json().archived, false);
	expectStatus(await call("POST", "/auth/organization", { organization_id: 1 }), 200);

	// Modules work in whichever books the request is in.
	await loadModules(t, app, {
		whoami: `export default function (ctx) {
			ctx.route("GET", "/", async (req) => ({ org: (await ctx.orgs.current()).name, user: req.user.organization.name,
				accounts: (await ctx.ledger.listAccounts()).length, all: (await ctx.orgs.list()).length }));
		}`,
	});
	r = await sam("GET", "/m/whoami/");
	expectStatus(r, 200);
	assert.deepEqual(r.json(), { org: "Sam's books", user: "Sam's books", accounts: samAccounts.length, all: 3 });
	assert.deepEqual((await call("GET", "/m/whoami/")).json(), { org: "Main books", user: "Main books", accounts: 0, all: 3 });
});

test("module settings belong to each organization", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, request } = ta;
	await loadModules(t, app, {
		greeter: {
			manifest: {
				settings: {
					fields: [
						{ key: "greeting", label: "Greeting", type: "text", default: "Hello" },
						{ key: "api_key", label: "API key", type: "secret" },
					],
				},
			},
			code: `let seen = [];
			export default function (ctx) {
				ctx.settings.onChange(async (v) => { seen.push((await ctx.orgs.current()).name + ":" + v.greeting); });
				ctx.route("GET", "/", async () => ({ greeting: (await ctx.settings.get()).greeting, seen }));
				ctx.route("GET", "/all", async () => { const out = []; await ctx.orgs.forEach(async (o) => out.push(o.name + ":" + (await ctx.settings.get()).greeting)); return out; });
			}`,
		},
	});
	let r = await call("POST", "/users", { username: "ana", password: "ana-password", role: "admin", organization: { mode: "new", name: "Ana Co", kind: "business" } });
	expectStatus(r, 201);
	r = await request("POST", "/api/v1/auth/login", { body: { username: "ana", password: "ana-password" } });
	const cookie = `${SESSION_COOKIE}=${sessionFrom(r).value}`;
	const ana = (method: string, p: string, body?: unknown) => request(method, "/api/v1" + p, { body, cookie });

	expectStatus(await call("PUT", "/modules/greeter/settings", { values: { greeting: "Bonjour", api_key: "main-secret" } }), 200);
	// Ana, an admin of her organization only, sets its own values.
	r = await ana("GET", "/modules/greeter/settings");
	expectStatus(r, 200);
	assert.equal(r.json().values.greeting, "Hello");
	assert.equal(r.json().secrets_set.api_key, false, "the main books' secret stays there");
	expectStatus(await ana("PUT", "/modules/greeter/settings", { values: { greeting: "Hola" } }), 200);

	assert.equal((await call("GET", "/m/greeter/")).json().greeting, "Bonjour");
	r = await ana("GET", "/m/greeter/");
	assert.equal(r.json().greeting, "Hola");
	assert.deepEqual(r.json().seen, ["Main books:Bonjour", "Ana Co:Hola"]);
	assert.deepEqual((await call("GET", "/m/greeter/all")).json(), ["Main books:Bonjour", "Ana Co:Hola"]);

	// Installing and removing modules stays with admins of the main books.
	expectStatus(await ana("DELETE", "/modules/greeter"), 403);
	// A viewer can't change settings.
	expectStatus(await call("POST", "/users", { username: "vic", password: "vic-password", role: "viewer", organization: { mode: "existing", organization_id: 2 } }), 201);
	r = await request("POST", "/api/v1/auth/login", { body: { username: "vic", password: "vic-password" } });
	expectStatus(await request("GET", "/api/v1/modules/greeter/settings", { cookie: `${SESSION_COOKIE}=${sessionFrom(r).value}` }), 403);
});

test("journal entries link to module records", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	for (const a of [
		{ code: "1000", name: "Bank", type: "asset", currency: "CAD" },
		{ code: "4000", name: "Sales", type: "revenue", currency: "CAD" },
	]) expectStatus(await call("POST", "/accounts", a), 201);
	await loadModules(t, app, {
		sales: `export default function (ctx) {
			ctx.route("POST", "/invoice", (req) => ctx.ledger.createJournalEntry({ entry_date: "2026-11-01", description: "Invoice 31",
				lines: [{ account_code: "1000", debit_cents: 5000 }, { account_code: "4000", credit_cents: 5000 }],
				links: req.body.links }, req.user));
			ctx.route("POST", "/link/:id", (req) => ctx.ledger.linkJournalEntry(req.params.id, req.body, req.user));
			ctx.route("DELETE", "/link/:id/:ref", async (req) => ({ removed: await ctx.ledger.unlinkJournalEntry(req.params.id, req.params.ref) }));
			ctx.route("GET", "/linked", (req) => ctx.ledger.linkedEntries(req.query.get("ref") ?? undefined));
		}`,
	});
	let r = await call("POST", "/m/sales/invoice", { links: [{ ref: "invoice:31", label: "Invoice 31 · Acme", href: "/apps/sales?invoice=31" }] });
	expectStatus(r, 200);
	const id = r.json().id;
	assert.deepEqual(r.json().links.map((l: any) => [l.module_id, l.ref, l.label, l.href]), [["sales", "invoice:31", "Invoice 31 · Acme", "/apps/sales?invoice=31"]]);

	// A bad link posts nothing.
	const before = await ta.countRows("journal_entries");
	expectStatus(await call("POST", "/m/sales/invoice", { links: [{ ref: "x", label: "X", href: "https://evil.example" }] }), 422);
	expectStatus(await call("POST", "/m/sales/invoice", { links: [{ ref: "", label: "X" }] }), 422);
	assert.equal(await ta.countRows("journal_entries"), before);

	// Links added later show on the entry and in the journal.
	expectStatus(await call("POST", `/m/sales/link/${id}`, { ref: "payment:7", label: "Payment 7" }), 200);
	r = await call("GET", `/journal-entries/${id}`);
	assert.deepEqual(r.json().links.map((l: any) => l.ref), ["invoice:31", "payment:7"]);
	assert.equal((await call("GET", "/journal-entries")).json().data[0].links.length, 2);
	assert.deepEqual((await call("GET", "/m/sales/linked?ref=payment:7")).json(), [{ entry_id: id, ref: "payment:7", label: "Payment 7", href: "", reversed: false }]);

	// Reversing doesn't remove links; the module sees the entry is reversed.
	expectStatus(await call("POST", `/journal-entries/${id}/reverse`, {}), 201);
	assert.equal((await call("GET", "/m/sales/linked?ref=invoice:31")).json()[0].reversed, true);

	assert.deepEqual((await call("DELETE", `/m/sales/link/${id}/payment:7`)).json(), { removed: true });
	assert.deepEqual((await call("DELETE", `/m/sales/link/${id}/payment:7`)).json(), { removed: false });
	expectStatus(await call("POST", "/m/sales/link/999999", { ref: "a", label: "A" }), 404);
	expectStatus(await call("POST", "/m/sales/link/abc", { ref: "a", label: "A" }), 404);
});

test("backups: settings for the destinations that are gone are dropped; an NFS export is kept", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await mkdir(app.backup.dir, { mode: 0o700 });
	const file = path.join(app.backup.dir, "config.json");
	const schedule = { enabled: true, days: [2], time: "03:00", timezone: "UTC" };
	// An SMB share with its password, and Google Drive with its tokens (Ledger 0.46 and before).
	await writeFile(
		file,
		JSON.stringify({
			schedule,
			share: { enabled: true, mode: "smb", path: "/app/csv_data/backups", server: "nas.local", share: "backups", directory: "ledger", username: "me", password: "smb-secret", domain: "", uid: 990, gid: 990, keep_days: 14 },
			google: { enabled: true, client_id: "1-a.apps.googleusercontent.com", client_secret: "g-secret", refresh_token: "refresh-1", folder_id: "f", account: "me@example.com", keep_count: 5 },
			include_csv: false,
		}),
	);
	await writeFile(path.join(app.backup.dir, "status.json"), JSON.stringify({ state: "warning", results: [{ target: "share", ok: true, message: "x" }, { target: "google", ok: false, message: "y" }], last_ok: { share: "2026-11-01T02:30:00.000Z", google: null } }));
	let info = (await call("GET", "/backups")).json();
	assert.deepEqual(info.config.share, { enabled: false, server: "", share: "", directory: "ledger-backups", uid: 990, gid: 990, keep_days: 14 });
	assert.deepEqual(info.config.schedule, schedule);
	assert.equal(info.config.include_csv, false);
	assert.equal("google" in info.config, false);
	assert.deepEqual(info.status.results.map((x: any) => x.target), ["share"]);
	assert.equal(info.status.last_ok.share, "2026-11-01T02:30:00.000Z");
	// The file is written back without the old secrets (by the user who owns it).
	const text = await readFile(file, "utf8");
	for (const secret of ["smb-secret", "g-secret", "refresh-1", "google"]) assert.equal(text.includes(secret), false, secret);
	// Ledger 0.11.2's TrueNAS folder: off as well.
	await writeFile(file, JSON.stringify({ truenas: { enabled: true, path: "/app/csv_data/nightly", keep_days: 9 } }));
	info = (await call("GET", "/backups")).json();
	assert.equal(info.config.share.enabled, false);
	assert.equal(info.config.share.keep_days, 9);
	// An NFS export carries over as it was.
	const nfs = { enabled: true, server: "10.0.0.5", share: "/mnt/tank/backups", directory: "ledger", uid: 3000, gid: 3000, keep_days: 21 };
	await writeFile(file, JSON.stringify({ schedule, share: { ...nfs, mode: "nfs", path: "/app/csv_data/backups", username: "", password: "", domain: "" }, google: { enabled: false } }));
	info = (await call("GET", "/backups")).json();
	assert.deepEqual(info.config.share, nfs);
});

test("backups: straight to an NFS export (NFSv4.2)", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await mkdir(app.backup.dir, { mode: 0o700 });
	const { exp, share } = await fakeNfsExport(t);
	const nfs = share("ledger", 7);
	const schedule = { enabled: false, days: [1], time: "02:30", timezone: "UTC" };

	let r = await call("POST", "/backups/share/test", nfs);
	assert.equal(r.json().ok, true, r.text);
	expectStatus(await call("PUT", "/backups/config", { schedule, share: { ...nfs, share: "relative" } }), 422);
	r = await call("PUT", "/backups/config", { schedule, share: nfs });
	expectStatus(r, 200);
	assert.equal(r.json().config.share.uid, 1000);

	const dump = async (f: string) => writeFile(f, "PGDMP fake dump");
	let out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", dump, now: () => Date.parse("2026-11-01T02:30:00Z") });
	assert.equal(out.status.state, "ok", out.status.message);
	out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", dump, now: () => Date.parse("2026-11-11T02:30:00Z") });
	assert.equal(out.status.state, "ok", out.status.message);
	assert.match(out.status.results[0]!.message, /Saved ledger-2026-11-11_02-30-00\+0000 to 127\.0\.0\.1:\/mnt\/tank\/backups\/ledger; removed 1 older than 7 days/);
	const names = (await readdir(path.join(exp, "ledger"))).sort();
	assert.deepEqual(names, ["ledger-2026-11-11_02-30-00+0000", "settings-2026-11-11_02-30-00+0000"]);
	assert.equal(await readFile(path.join(exp, "ledger", names[0]!, "ledger.dump"), "utf8"), "PGDMP fake dump");
	const info = (await call("GET", "/backups")).json();
	assert.deepEqual(info.share_files.map((f: any) => f.name), ["ledger-2026-11-11_02-30-00+0000"]);
	assert.ok(info.share_files[0].size_bytes > "PGDMP fake dump".length, "the dump and the CSV copy");
	r = await call("GET", "/backups/restorable");
	assert.ok(r.json().backups.some((b: any) => b.source === "share" && b.name === "ledger-2026-11-11_02-30-00+0000"));
});

// ---------------------------------------------------------------------------
// Migrating from other bookkeeping software
// ---------------------------------------------------------------------------

async function uploadMigration(ta: TestApp, filename: string, text: string, useAi = true) {
	const boundary = "----mig" + Math.random().toString(16).slice(2);
	const body = Buffer.concat([
		Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="use_ai"\r\n\r\n${useAi}\r\n`),
		Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/csv\r\n\r\n`),
		Buffer.from(text),
		Buffer.from(`\r\n--${boundary}--\r\n`),
	]);
	return ta.request("POST", "/api/v1/migrations", { rawBody: body, headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` }, cookie: `${SESSION_COOKIE}=${ta.token}` });
}

// A QuickBooks-style "Journal" report: title rows, $ amounts, US dates.
const QB_JOURNAL = `Acme Renovations
Journal
"January 1 - March 31, 2026"

Date,Transaction Type,Num,Name,Memo/Description,Account,Debit,Credit
01/03/2026,Deposit,1001,,Owner investment,Chequing,"$10,000.00",
01/03/2026,Deposit,1001,,Owner investment,Owner's Equity,,"$10,000.00"
01/15/2026,Invoice,1002,Smith Co,Kitchen job,Accounts Receivable (A/R),"$5,650.00",
01/15/2026,Invoice,1002,Smith Co,Kitchen job,Sales,,"$5,000.00"
01/15/2026,Invoice,1002,Smith Co,Kitchen job,GST/HST Payable,,$650.00
02/02/2026,Expense,1003,Staples,Printer paper,Office Supplies,$42.50,
02/02/2026,Expense,1003,Staples,Printer paper,Chequing,,$42.50
,,,,,,"$15,692.50","$15,692.50"
`;

test("migration: a QuickBooks journal export, detected by column names", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	expectStatus(await call("POST", "/accounts", { code: "1000", name: "Chequing", type: "asset", currency: "CAD" }), 201);
	assert.equal((await call("GET", "/migrations")).json().ai_available, false);

	let r = await uploadMigration(ta, "Journal.csv", QB_JOURNAL);
	expectStatus(r, 201);
	let plan = r.json();
	assert.equal(plan.detection.kind, "general_ledger");
	assert.equal(plan.detection.source, "rules");
	assert.match(plan.detection.note, /No LLM connection/);
	assert.equal(plan.mapping.header_row, 3); // after the title rows (blank lines don't count)
	assert.deepEqual(
		[plan.mapping.columns.date, plan.mapping.columns.account, plan.mapping.columns.debit, plan.mapping.columns.credit, plan.mapping.columns.entry_id, plan.mapping.columns.description],
		["Date", "Account", "Debit", "Credit", "Num", "Memo/Description"],
	);
	assert.deepEqual(plan.issues.filter((i: any) => i.level === "error"), []);
	assert.equal(plan.entries.count, 3);
	assert.equal(plan.entries.from, "2026-01-03");
	assert.equal(plan.entries.to, "2026-02-02");
	const acc = Object.fromEntries(plan.accounts.map((a: any) => [a.label, [a.action, a.code, a.type]]));
	assert.deepEqual(acc["Chequing"], ["map", "1000", "asset"]); // already in Ledger
	assert.deepEqual(acc["Owner's Equity"]?.slice(0, 1).concat(acc["Owner's Equity"][2]), ["create", "equity"]);
	assert.equal(acc["Accounts Receivable (A/R)"][2], "asset");
	assert.equal(acc["Sales"][2], "revenue");
	assert.equal(acc["GST/HST Payable"][2], "liability");
	assert.equal(acc["Office Supplies"][2], "expense");

	// The user changes their mind about one account's code before importing.
	const id = plan.id;
	r = await call("POST", `/migrations/${id}/preview`, { mapping: { ...plan.mapping, accounts: { "Office Supplies": { action: "create", code: "6100", type: "expense" } } } });
	expectStatus(r, 200);
	plan = r.json();
	assert.equal(plan.accounts.find((a: any) => a.label === "Office Supplies").code, "6100");

	// Viewers can't import.
	await createUser(ta.app, "vee", "vee-password", "viewer");
	r = await ta.request("POST", "/api/v1/auth/login", { body: { username: "vee", password: "vee-password" } });
	expectStatus(await ta.request("POST", `/api/v1/migrations/${id}/import`, { body: { mapping: plan.mapping }, cookie: `${SESSION_COOKIE}=${sessionFrom(r).value}` }), 403);

	r = await call("POST", `/migrations/${id}/import`, { mapping: plan.mapping });
	expectStatus(r, 200);
	assert.equal(r.json().accounts_created, 5);
	assert.equal(r.json().entries_created, 3);
	const entries = (await call("GET", "/journal-entries")).json().data;
	assert.equal(entries.length, 3);
	assert.equal(entries.find((e: any) => e.description === "Kitchen job").totals[0].amount_cents, 565000);
	assert.equal((await call("GET", "/accounts/6100")).json().name, "Office Supplies");
	assert.equal((await call("GET", "/accounts/1000")).json().balance_cents, 995750);

	// The same file again is refused (it's gone from memory, and its content was imported).
	expectStatus(await call("POST", `/migrations/${id}/import`, { mapping: plan.mapping }), 404);
	r = await uploadMigration(ta, "Journal.csv", QB_JOURNAL);
	const again = r.json();
	expectStatus(await call("POST", `/migrations/${again.id}/import`, { mapping: again.mapping }), 409);
});

test("migration: transactions that don't balance are refused, with the rows", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const csv = "Date;Account;Debit;Credit;Transaction ID\n05.03.2026;Bank;100,00;;A1\n05.03.2026;Rent;;90,00;A1\n";
	const r = await uploadMigration(ta, "export.csv", csv);
	expectStatus(r, 201);
	const plan = r.json();
	assert.equal(plan.mapping.decimal_comma, true);
	const errors = plan.issues.filter((i: any) => i.level === "error").map((i: any) => i.message);
	assert.equal(errors.length, 1, JSON.stringify(errors));
	assert.match(errors[0], /Rows 2, 3 \(2026-03-05\): debits and credits differ by 10\.00 CAD/);
	const res = await ta.call("POST", `/migrations/${plan.id}/import`, { mapping: plan.mapping });
	expectStatus(res, 422);
	assert.equal(await ta.countRows("accounts"), 0, "nothing is written");
});

test("migration: a Xero chart of accounts, and a trial balance for opening balances", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	const coa = `*Code,*Name,*Type,*Tax Code,Description
090,Business Bank Account,Bank,Tax Exempt,
200,Sales,Revenue,GST on Income,Income from sales
400,Advertising,Expense,GST on Expenses,
610,Accounts Receivable,Current Asset,BAS Excluded,
800,Accounts Payable,Current Liability,BAS Excluded,
960,Retained Earnings,Equity,BAS Excluded,
`;
	let r = await uploadMigration(ta, "ChartOfAccounts.csv", coa);
	expectStatus(r, 201);
	let plan = r.json();
	assert.equal(plan.detection.kind, "accounts");
	assert.deepEqual([plan.mapping.columns.code, plan.mapping.columns.name, plan.mapping.columns.type], ["*Code", "*Name", "*Type"]);
	assert.deepEqual(
		plan.accounts.map((a: any) => [a.code, a.name, a.type, a.from]),
		[
			["090", "Business Bank Account", "asset", "file"],
			["200", "Sales", "revenue", "file"],
			["400", "Advertising", "expense", "file"],
			["610", "Accounts Receivable", "asset", "file"],
			["800", "Accounts Payable", "liability", "file"],
			["960", "Retained Earnings", "equity", "file"],
		],
	);
	r = await call("POST", `/migrations/${plan.id}/import`, { mapping: { ...plan.mapping, currency: "USD" } });
	expectStatus(r, 200);
	assert.equal(r.json().accounts_created, 6);
	assert.equal((await call("GET", "/accounts/200")).json().description, "Income from sales");
	assert.equal((await call("GET", "/accounts/200")).json().currency, "USD");

	// Opening balances; they don't quite balance, so the rest goes to Opening balance equity.
	const tb = "Trial Balance\nAs of December 31, 2025\n\nAccount,Debit,Credit\nBusiness Bank Account,\"12,500.00\",\nAccounts Payable,,800.00\nRetained Earnings,,\"11,000.00\"\nTOTAL,\"12,500.00\",\"11,800.00\"\n";
	r = await uploadMigration(ta, "Trial Balance.csv", tb);
	plan = r.json();
	assert.equal(plan.detection.kind, "trial_balance");
	r = await call("POST", `/migrations/${plan.id}/preview`, { mapping: { ...plan.mapping, as_of: "2025-12-31" } });
	plan = r.json();
	assert.ok(plan.issues.some((i: any) => i.level === "warning" && /Opening balance equity/.test(i.message)), JSON.stringify(plan.issues));
	assert.deepEqual(plan.issues.filter((i: any) => i.level === "error"), []);
	r = await call("POST", `/migrations/${plan.id}/import`, { mapping: plan.mapping });
	expectStatus(r, 200);
	assert.equal(r.json().entries_created, 1);
	assert.equal(r.json().accounts_created, 1); // 3900 Opening balance equity
	const e = (await call("GET", "/journal-entries")).json().data[0];
	assert.equal(e.entry_date, "2025-12-31");
	assert.equal((await call("GET", "/accounts/3900")).json().balance_cents, -70000); // a 700.00 credit (balances are debit-positive)
});

test("migration: customer lists go to a module that takes them", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	const csv = "Customer,Email,Phone\nSmith Co,ap@smith.example,555-0100\nJones Ltd,,555-0101\n";
	let r = await uploadMigration(ta, "Customers.csv", csv);
	let plan = r.json();
	assert.equal(plan.detection.kind, "customers");
	assert.match(plan.issues[0].message, /No installed module accepts customer lists/);

	await loadModules(t, app, {
		sales: {
			manifest: { files: { accepts: ["customer", "bill"] } },
			code: `let got = [];
			export default function (ctx) {
				ctx.files.onReceive(async (f) => { const full = await ctx.files.get(f.id); got.push([f.sender, f.kind, f.meta.columns.name, full.data.toString().split("\\n").length]); });
				ctx.route("GET", "/got", () => got);
			}`,
		},
	});
	r = await call("POST", `/migrations/${plan.id}/preview`, {});
	plan = r.json();
	assert.deepEqual(plan.contacts, { count: 2, recipients: [{ id: "sales", name: "SALES" }] });
	r = await call("POST", `/migrations/${plan.id}/import`, { mapping: plan.mapping, recipient: "sales" });
	expectStatus(r, 200);
	assert.equal(r.json().sent_to, "sales");
	await new Promise((res) => setTimeout(res, 50));
	assert.deepEqual((await call("GET", "/m/sales/got")).json(), [["ledger", "customer", "Customer", 4]]);
});

test("migration: the AI reads a general ledger report grouped by account", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	const report = `General Ledger
Distribution account,Date,Transaction type,Num,Description,Debit,Credit,Balance
Chequing,,,,,,,
,2026-03-01,Expense,77,Coffee for clients,,15.75,-15.75
,2026-03-02,Deposit,78,Cash sale,200.00,,184.25
Total for Chequing,,,,,200.00,15.75,
Meals and Entertainment,,,,,,,
,2026-03-01,Expense,77,Coffee for clients,15.75,,15.75
Total for Meals and Entertainment,,,,,15.75,,
Sales of Product Income,,,,,,,
,2026-03-02,Deposit,78,Cash sale,,200.00,200.00
`;
	// A stand-in for Claude that answers with this detection.
	const prompts: string[] = [];
	const { createServer } = await import("node:http");
	const srv = createServer((req, res) => {
		let raw = "";
		req.on("data", (d) => (raw += d));
		req.on("end", () => {
			const body = JSON.parse(raw);
			prompts.push(body.messages[0].content);
			const answer = {
				kind: "general_ledger",
				confidence: 0.94,
				summary: "A general ledger report from QuickBooks Online, grouped by account, for March 2026.",
				software: "QuickBooks Online",
				header_row: 1,
				account_from_sections: true,
				date_format: "ymd",
				decimal_comma: false,
				currency: "CAD",
				columns: { date: "Date", account: null, debit: "Debit", credit: "Credit", amount: null, entry_id: "Num", description: "Description", reference: null, memo: null, currency: null, code: null, name: null, type: null, balance: "Balance", email: null, phone: null },
				accounts: [
					{ label: "Chequing", type: "asset", existing_code: null },
					{ label: "Meals and Entertainment", type: "expense", existing_code: null },
					{ label: "Sales of Product Income", type: "revenue", existing_code: "4000" },
				],
			};
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ model: body.model, stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer) }], usage: { input_tokens: 900, output_tokens: 200 } }));
		});
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	t.after(() => srv.close());
	const base = `http://127.0.0.1:${(srv.address() as any).port}`;
	await mkdir(app.integrations.dir, { mode: 0o700 });
	expectStatus(await call("PUT", "/integrations/llm", { connections: [{ id: "main", name: "Claude", provider: "anthropic", api_key: "sk-test", base_url: base, uses: ["text"] }] }), 200);
	expectStatus(await call("POST", "/accounts", { code: "4000", name: "Sales", type: "revenue", currency: "CAD" }), 201);

	const r = await uploadMigration(ta, "General Ledger.csv", report);
	expectStatus(r, 201);
	const plan = r.json();
	assert.equal(plan.detection.source, "ai");
	assert.equal(plan.detection.software, "QuickBooks Online");
	assert.equal(plan.mapping.account_from_sections, true);
	assert.match(prompts[0]!, /File name: General Ledger\.csv/);
	assert.match(prompts[0]!, /4000, Sales, revenue/); // Ledger's accounts, for matching
	assert.deepEqual(plan.issues.filter((i: any) => i.level === "error"), []);
	const acc = Object.fromEntries(plan.accounts.map((a: any) => [a.label, [a.action, a.code, a.type, a.from]]));
	assert.deepEqual(acc["Sales of Product Income"], ["map", "4000", "revenue", "ledger"]); // the AI matched it
	assert.deepEqual(acc["Meals and Entertainment"].slice(2), ["expense", "ai"]);
	assert.equal(plan.entries.count, 2);
	// Nothing is written until the user imports.
	assert.equal(await ta.countRows("journal_entries"), 0);
	const res = await call("POST", `/migrations/${plan.id}/import`, { mapping: plan.mapping });
	expectStatus(res, 200);
	assert.equal(res.json().entries_created, 2);
	assert.equal(res.json().accounts_created, 2);
	// Without AI, the same file still gets a sensible guess.
	const noAi = (await uploadMigration(ta, "General Ledger.csv", report, false)).json();
	assert.equal(noAi.detection.source, "rules");
	assert.equal(noAi.mapping.account_from_sections, true);
});

test("backups: CSV copies of the general ledger and each module beside the dump", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	const nfs = await fakeNfsExport(t);
	await mkdir(app.backup.dir, { mode: 0o700 });
	const share = path.join(nfs.exp, "csv");
	const settings = {
		schedule: { enabled: false, days: [1], time: "02:30", timezone: "UTC" },
		share: nfs.share("csv"),
	};
	let r = await call("PUT", "/backups/config", settings);
	expectStatus(r, 200);
	assert.equal(r.json().config.include_csv, true);

	// Some books, and a module with two tables (one has a negative number and a formula-looking name).
	for (const a of [
		{ code: "1000", name: "Bank", type: "asset", currency: "CAD" },
		{ code: "4000", name: "Sales", type: "revenue", currency: "CAD" },
	]) expectStatus(await call("POST", "/accounts", a), 201);
	expectStatus(await call("POST", "/journal-entries", { entry_date: "2026-11-01", description: "Cash sale", lines: [{ account_code: "1000", debit_cents: 2500 }, { account_code: "4000", credit_cents: 2500 }] }), 201);
	const admin = new (await import("pg")).default.Client({ connectionString: app.backup.databaseUrl });
	await admin.connect();
	await admin.query(`CREATE SCHEMA mod_sales_book; CREATE TABLE mod_sales_book.invoices (id bigint, customer text, total numeric, issued date, meta jsonb);
		INSERT INTO mod_sales_book.invoices VALUES (31, '=HYPERLINK(1)', -15.75, '2026-11-02', '{"n": 1}');
		CREATE TABLE mod_sales_book.customers (id int, name text); INSERT INTO mod_sales_book.customers VALUES (1, 'Acme, Inc.');
		CREATE SCHEMA mod_notes; CREATE TABLE mod_notes.items (body text); INSERT INTO mod_notes.items VALUES ('hi');
		INSERT INTO mod_sales_book.customers SELECT n, 'Customer ' || n FROM generate_series(2, 1201) n;
		CREATE SCHEMA mod_downloads; CREATE TABLE mod_downloads.file_chunks (file_id bigint, chunk_index int, data bytea);
		INSERT INTO mod_downloads.file_chunks VALUES (7, 0, decode(repeat('ab', 524288), 'hex'));`);
	await admin.end();
	const mods = await mkdtemp(path.join(tmpdir(), "ledger-mods-"));
	t.after(() => rm(mods, { recursive: true, force: true }));
	await mkdir(path.join(mods, "sales-book"));
	await writeFile(path.join(mods, "sales-book", "ledger-module.json"), JSON.stringify({ id: "sales-book", name: "Sales", version: "1.0.0", server: "server.mjs" }));
	await writeFile(path.join(mods, "sales-book", "server.mjs"), "export default function () {}");

	const dump = async (f: string) => writeFile(f, "PGDMP fake dump");
	const now = () => Date.parse("2026-11-12T02:30:00Z");
	let out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", dump, now, modulesDir: mods });
	assert.equal(out.status.state, "ok", out.status.message);
	assert.match(out.status.results[0]!.message, /It holds the database dump and 5 CSV copies \(general ledger and modules\)/);
	const folder = "ledger-2026-11-12_02-30-00+0000"; // the schedule's time zone here is UTC
	assert.deepEqual(await readdir(share), [folder, folder.replace("ledger-", "settings-")]);
	const at = (f: string) => path.join(share, folder, f);
	const files = (await readdir(path.join(share, folder))).sort();
	// Binary columns are noted, not copied (the .dump has them).
	assert.equal(await readFile(at("downloads.csv"), "utf8"), "file_id,chunk_index,data\n7,0,\"(binary, 524288 bytes; in the .dump)\"\n");
	files.splice(files.indexOf("downloads.csv"), 1);
	assert.deepEqual(files, [
		"general-ledger.csv",
		"ledger.dump",
		"notes.csv", // one table: one file, named from the schema
		"sales-book-customers.csv", // named from the installed module's id
		"sales-book-invoices.csv",
	]);
	const gl = await readFile(at("general-ledger.csv"), "utf8");
	assert.match(gl.split("\n")[0]!, /^account_code,account_name,/);
	assert.match(gl, /1000,Bank,asset,CAD,2026-11-01,1,.*Cash sale,,25\.00,,25\.00/);
	const inv = (await readFile(at("sales-book-invoices.csv"), "utf8")).trim().split("\n");
	assert.equal(inv[0], "id,customer,total,issued,meta");
	assert.equal(inv[1], `31,'=HYPERLINK(1),-15.75,2026-11-02,"{""n"":1}"`);
	const customers = await readFile(at("sales-book-customers.csv"), "utf8");
	assert.match(customers, /1,"Acme, Inc\."/);
	assert.equal(customers.trim().split("\n").length, 1 + 1201, "every row, read in batches"); // header + 1201 rows
	assert.equal((await readdir(path.join(app.backup.dir, "tmp"))).length, 0, "local copies are removed");
	const info = (await call("GET", "/backups")).json();
	assert.deepEqual(info.share_files.map((f: any) => f.name), [folder]);

	// A CSV copy that fails doesn't stop the dump going out; the backup reports it as a warning.
	await rm(share, { recursive: true });
	out = await runBackup({
		dir: app.backup.dir,
		databaseUrl: app.backup.databaseUrl,
		trigger: "manual",
		dump,
		now,
		modulesDir: mods,
		csvCopies: async () => {
			throw new Error("CSV copies: something went wrong");
		},
	});
	assert.equal(out.status.state, "warning", out.status.message);
	assert.match(out.status.message, /CSV copies couldn't be made: CSV copies: something went wrong/);
	assert.deepEqual(await readdir(path.join(share, folder)), ["ledger.dump"], "the dump still went out");

	// Turned off: dumps only.
	r = await call("PUT", "/backups/config", { ...settings, include_csv: false });
	assert.equal(r.json().config.include_csv, false);
	await rm(share, { recursive: true });
	out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", dump, now, modulesDir: mods });
	assert.equal(out.status.state, "ok", out.status.message);
	assert.deepEqual(await readdir(path.join(share, folder)), ["ledger.dump"]);
	expectStatus(await call("PUT", "/backups/config", { ...settings, include_csv: "yes" }), 422);
});

test("modules keep files: stored per organization, served to users, carried in backups", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, request } = ta;
	await loadModules(t, app, {
		bills: `export default function (ctx) {
			ctx.route("POST", "/save", async (req) => ctx.storage.put(req.body.path, req.body.b64));
			ctx.route("GET", "/list", (req) => ctx.storage.list(req.query.get("prefix") || ""));
			ctx.route("GET", "/read", async (req) => { const f = await ctx.storage.get(req.query.get("path")); return f && { text: f.data.toString(), type: f.content_type, url: f.url }; });
			ctx.route("DELETE", "/remove", async (req) => ({ removed: await ctx.storage.remove(req.query.get("path")) }));
		}`,
	});
	const b64 = (s: string) => Buffer.from(s).toString("base64");
	let r = await call("POST", "/m/bills/save", { path: "2026/Acme bill 31.pdf", b64: b64("%PDF-1.7 fake") });
	expectStatus(r, 200);
	assert.equal(r.json().url, "/api/v1/modules/bills/storage/2026/Acme%20bill%2031.pdf");
	assert.equal(r.json().content_type, "application/pdf");
	expectStatus(await call("POST", "/m/bills/save", { path: "notes/page.html", b64: b64("<script>alert(1)</script>") }), 200);
	for (const bad of ["../escape.pdf", "/abs.pdf", "a/../../b.pdf", ".hidden", "x.tmp"]) {
		expectStatus(await call("POST", "/m/bills/save", { path: bad, b64: b64("x") }), 422);
	}
	assert.deepEqual((await call("GET", "/m/bills/list")).json().map((f: any) => [f.path, f.size]), [["2026/Acme bill 31.pdf", 13], ["notes/page.html", 25]]);
	assert.deepEqual((await call("GET", "/m/bills/list?prefix=2026")).json().map((f: any) => f.path), ["2026/Acme bill 31.pdf"]);
	assert.equal((await call("GET", "/m/bills/read?path=2026/Acme%20bill%2031.pdf")).json().text, "%PDF-1.7 fake");

	// Users open them through Ledger: PDFs inline, anything that could run script as a download, never as a page.
	r = await call("GET", "/modules/bills/storage/2026/Acme%20bill%2031.pdf");
	expectStatus(r, 200);
	assert.equal(r.headers["content-type"], "application/pdf");
	assert.match(String(r.headers["content-disposition"]), /^inline/);
	assert.match(String(r.headers["content-security-policy"]), /sandbox/);
	assert.equal(r.text, "%PDF-1.7 fake");
	r = await call("GET", "/modules/bills/storage/notes/page.html");
	assert.match(String(r.headers["content-disposition"]), /^attachment/);
	expectStatus(await call("GET", "/modules/bills/storage/..%2F..%2Fetc%2Fpasswd"), 404);
	expectStatus(await call("GET", "/modules/nope/storage/a.pdf"), 404);
	expectStatus(await request("GET", "/api/v1/modules/bills/storage/2026/Acme%20bill%2031.pdf"), 401);

	// Another organization's files are its own.
	r = await call("POST", "/users", { username: "olga", password: "olga-password", role: "admin", organization: { mode: "new", name: "Olga Co", kind: "business" } });
	expectStatus(r, 201);
	r = await request("POST", "/api/v1/auth/login", { body: { username: "olga", password: "olga-password" } });
	const olga = `${SESSION_COOKIE}=${sessionFrom(r).value}`;
	assert.deepEqual((await request("GET", "/api/v1/m/bills/list", { cookie: olga })).json(), []);
	expectStatus(await request("POST", "/api/v1/m/bills/save", { body: { path: "olga.pdf", b64: b64("%PDF olga") }, cookie: olga }), 200);
	expectStatus(await call("GET", "/modules/bills/storage/olga.pdf"), 404);

	// Backups carry them as files/<module>/…; each organization's backup holds its own.
	const nfs = await fakeNfsExport(t);
	await mkdir(app.backup.dir, { mode: 0o700 });
	const share = path.join(nfs.exp, "backups");
	expectStatus(await call("PUT", "/backups/config", { schedule: { enabled: false, days: [1], time: "02:30", timezone: "UTC" }, share: nfs.share("backups"), include_csv: false }), 200);
	const out = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", dump: async (f: string) => writeFile(f, "PGDMP"), now: () => Date.parse("2026-11-13T02:30:00Z"), csvDir: app.csvDir });
	assert.equal(out.status.state, "ok", out.status.message);
	assert.match(out.status.results[0]!.message, /2 files kept by modules/);
	const folder = path.join(share, "ledger-2026-11-13_02-30-00+0000");
	assert.equal(await readFile(path.join(folder, "files", "bills", "2026", "Acme bill 31.pdf"), "utf8"), "%PDF-1.7 fake");
	assert.deepEqual(await readdir(path.join(folder, "files", "bills")), ["2026", "notes"], "not the other organization's files");
	// The other organization's admin sees and manages that organization's backups: until changed,
	// they follow the main books' NFS export in a folder of their own.
	r = await request("GET", "/api/v1/backups", { cookie: olga });
	expectStatus(r, 200);
	const olgaDb = path.basename(r.json().config.share.directory);
	assert.match(olgaDb, /_org\d+$/);
	assert.equal(r.json().config.share.directory, `backups/${olgaDb}`);
	assert.equal(r.json().can_change_folder, false);
	assert.equal(r.json().status.state, "idle", "its own status, not the main books'");
	const olgaSettings = { schedule: { enabled: true, days: [5], time: "23:00", timezone: "UTC" }, share: { ...nfs.share(`backups/${olgaDb}`), keep_days: 9 } };
	// Only the server's admins choose the NFS export (NFS has no password).
	expectStatus(await request("PUT", "/api/v1/backups/config", { body: { ...olgaSettings, share: { ...olgaSettings.share, directory: "backups" } }, cookie: olga }), 403);
	r = await request("PUT", "/api/v1/backups/config", { body: olgaSettings, cookie: olga });
	expectStatus(r, 200);
	assert.deepEqual(r.json().config.schedule.days, [5]);
	assert.deepEqual((await call("GET", "/backups")).json().config.schedule.days, [1], "the main books keep their own settings");
	const olgaOut = await runBackup({
		dir: orgBackupDir(app.backup.dir, olgaDb),
		config: await readOrgConfig(app.backup.dir, olgaDb),
		databaseUrl: app.backup.databaseUrl.replace(/\/[^/?]+(\?|$)/, `/${olgaDb}$1`),
		trigger: "manual",
		dump: async (f: string) => writeFile(f, "PGDMP"),
		now: () => Date.parse("2026-11-13T02:30:00Z"),
		csvDir: path.join(app.csvDir, ".orgs", olgaDb),
	});
	assert.equal(olgaOut.status.state, "ok", olgaOut.status.message);
	assert.equal(await readFile(path.join(share, olgaDb, "ledger-2026-11-13_02-30-00+0000", "files", "bills", "olga.pdf"), "utf8"), "%PDF olga");
	assert.equal((await request("GET", "/api/v1/backups", { cookie: olga })).json().status.state, "ok");

	assert.deepEqual((await call("DELETE", "/m/bills/remove?path=2026/Acme%20bill%2031.pdf")).json(), { removed: true });
	assert.deepEqual((await call("DELETE", "/m/bills/remove?path=2026/Acme%20bill%2031.pdf")).json(), { removed: false });
	assert.deepEqual((await call("GET", "/m/bills/list")).json().map((f: any) => f.path), ["notes/page.html"]);
});

test("a module's Import from CSV: columns matched, values converted, checked by the module, then imported", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, request } = ta;
	await loadModules(t, app, {
		crm: `const people = [];
		export default function (ctx) {
			ctx.imports.provide({
				label: "Customers",
				description: "Customer contacts and opening balances.",
				fields: [
					{ key: "name", label: "Customer name", required: true },
					{ key: "email", label: "Email" },
					{ key: "balance", label: "Opening balance", type: "money" },
					{ key: "since", label: "Customer since", type: "date" },
					{ key: "active", label: "Active", type: "boolean" },
				],
				handler(rows, { dryRun }) {
					const errors = rows.filter((r) => people.some((p) => p.name === r.name)).map((r) => ({ row: r._row, message: r.name + " already exists" }));
					if (dryRun) return { summary: "Would add " + (rows.length - errors.length) + " customers.", errors };
					people.push(...rows);
					return { summary: "Added " + rows.length + " customers." };
				},
			});
			ctx.route("GET", "/people", () => people);
		}`,
		plain: `export default function (ctx) {}`,
	});
	let r = await call("GET", "/modules/crm/import");
	expectStatus(r, 200);
	assert.equal(r.json().available, true);
	assert.deepEqual(r.json().fields.map((f: any) => [f.key, f.type, f.required]), [["name", "text", true], ["email", "text", false], ["balance", "money", false], ["since", "date", false], ["active", "boolean", false]]);
	assert.equal((await call("GET", "/modules/plain/import")).json().available, false);

	const csv = `Export from OldCRM
Customer Name,E-mail,Opening Balance,Customer Since,Active?,Notes
Acme Inc.,ap@acme.example,"$1,250.50",03/15/2024,Yes,big
Globex,,(20.00),11/02/2025,no,
,nobody@example.com,5.00,01/01/2026,yes,
Initech,it@initech.example,abc,02/30/2026,maybe,
`;
	const boundary = "----imp" + Math.random().toString(16).slice(2);
	const body = Buffer.concat([
		Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="customers.csv"\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n--${boundary}--\r\n`),
	]);
	const upload = (cookie: string) => request("POST", "/api/v1/modules/crm/import", { rawBody: body, headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` }, cookie });
	r = await upload(`${SESSION_COOKIE}=${ta.token}`);
	expectStatus(r, 201);
	let plan = r.json();
	assert.equal(plan.detection.source, "rules");
	assert.equal(plan.mapping.header_row, 1);
	assert.deepEqual(plan.mapping.columns, { name: "Customer Name", email: "E-mail", balance: "Opening Balance", since: "Customer Since", active: "Active?" });
	assert.equal(plan.row_count, 4);
	assert.equal(plan.ready_rows, 2);
	assert.deepEqual(plan.preview, [
		{ _row: 3, name: "Acme Inc.", email: "ap@acme.example", balance: 125050, since: "2024-03-15", active: true },
		{ _row: 4, name: "Globex", email: null, balance: -2000, since: "2025-11-02", active: false },
	]);
	// Every problem, by row: an empty required field, and three bad values in row 6.
	assert.deepEqual(plan.problems.map((p: any) => p.row), [5, 6, 6, 6]);
	assert.match(plan.problems[0].message, /Customer name is empty/);
	assert.match(plan.problems[1].message, /Opening balance: "abc" is not an amount/);
	assert.match(plan.problems[2].message, /Customer since: "02\/30\/2026" is not a date/);
	assert.match(plan.problems[3].message, /Active: "maybe" is not yes or no/);

	// The preview asks the module (a dry run).
	r = await call("POST", `/modules/crm/import/${plan.id}/preview`, { mapping: plan.mapping });
	expectStatus(r, 200);
	plan = r.json();
	assert.deepEqual(plan.check, { summary: "Would add 2 customers.", errors: [] });
	// Without the required column, nothing can be imported.
	r = await call("POST", `/modules/crm/import/${plan.id}/preview`, { mapping: { ...plan.mapping, columns: { ...plan.mapping.columns, name: null } } });
	assert.deepEqual(r.json().missing, ["Customer name"]);
	assert.equal(r.json().check, null);
	expectStatus(await call("POST", `/modules/crm/import/${plan.id}/run`, { mapping: { ...plan.mapping, columns: { ...plan.mapping.columns, name: null } } }), 422);

	// Viewers can't import.
	await createUser(app, "vi", "vi-password", "viewer");
	r = await request("POST", "/api/v1/auth/login", { body: { username: "vi", password: "vi-password" } });
	expectStatus(await upload(`${SESSION_COOKIE}=${sessionFrom(r).value}`), 403);

	r = await call("POST", `/modules/crm/import/${plan.id}/run`, { mapping: { ...plan.mapping, columns: { ...plan.mapping.columns, name: "Customer Name" } } });
	expectStatus(r, 200);
	assert.deepEqual(r.json(), { imported: 2, skipped: 2, summary: "Added 2 customers.", errors: [] });
	assert.deepEqual((await call("GET", "/m/crm/people")).json().map((p: any) => p.name), ["Acme Inc.", "Globex"]);
	// The module's own check stops a second import of the same people.
	r = await upload(`${SESSION_COOKIE}=${ta.token}`);
	const again = r.json();
	r = await call("POST", `/modules/crm/import/${again.id}/run`, { mapping: again.mapping });
	expectStatus(r, 422);
	assert.match(r.json().error.message, /row 3: Acme Inc\. already exists/);
});

test("restore from a backup: one organization's books replaced; users, sign-ins and settings stay", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	const { execFileSync } = await import("node:child_process");
	const pgm = (await import("pg")).default;
	const url = new URL(app.backup.databaseUrl);
	const mainDb = url.pathname.slice(1);
	const admin = new pgm.Client({ connectionString: app.backup.databaseUrl });
	await admin.connect();
	admin.on("error", () => {}); // the swap closes every connection to the live database
	t.after(() => admin.end().catch(() => {}));
	// pg_dump must be able to dump this server.
	try {
		const client = Number(/(\d+)/.exec(execFileSync("pg_dump", ["--version"]).toString())![1]);
		const server = Number((await admin.query(`SHOW server_version_num`)).rows[0].server_version_num.slice(0, -4));
		if (client < server) return t.skip(`pg_dump ${client} can't dump PostgreSQL ${server}`);
	} catch {
		return t.skip("pg_dump is not installed");
	}
	const { performRestore, prepareRestore, restoreOps, readRestoreStatus } = await import("../src/restore.ts");
	await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledger_owner') THEN CREATE ROLE ledger_owner NOLOGIN; END IF; END $$`);
	// As deploy/migrate-db.sh leaves a database: every migration recorded.
	await admin.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
	const repoRoot = path.resolve(import.meta.dirname, "..", "..");
	for (const f of (await readdir(path.join(repoRoot, "db", "migrations"))).filter((n) => /^\d.*\.sql$/.test(n))) await admin.query(`INSERT INTO public.schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING`, [f]);
	t.after(async () => {
		const admin = new pgm.Client({ connectionString: app.backup.databaseUrl.replace(`/${mainDb}`, "/postgres") });
		await admin.connect();
		t.after(() => admin.end());
		for (const r of (await admin.query(`SELECT datname FROM pg_database WHERE datname LIKE $1 AND (datname LIKE '%_restoring' OR datname LIKE '%_before_restore')`, [`${mainDb}%`])).rows) {
			await admin.query(`DROP DATABASE IF EXISTS "${r.datname}" WITH (FORCE)`).catch(() => {});
		}
	});

	const root = await mkdtemp(path.join(tmpdir(), "ledger-restore-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const nfs = await fakeNfsExport(t);
	await mkdir(app.backup.dir, { mode: 0o700 });
	// Where the app leaves its request for root (a real server has /var/lib/ledger/update-config).
	app.update = { config: path.join(root, "update-config"), status: path.join(root, "update-status") };
	await mkdir(app.update.config, { recursive: true });
	const share = path.join(nfs.exp, "backups");
	expectStatus(await call("PUT", "/backups/config", { schedule: { enabled: false, days: [1], time: "02:30", timezone: "UTC" }, share: nfs.share("backups", 3650) }), 200);
	await loadModules(t, app, { bills: `export default function (ctx) { ctx.route("POST", "/save", (req) => ctx.storage.put(req.body.path, req.body.b64)); ctx.route("POST", "/remove", (req) => ctx.storage.remove(req.body.path)); }` });

	// The main books when the backup is made: an account, a module's table, file and settings. And a second organization.
	expectStatus(await call("POST", "/accounts", { code: "1000", name: "Bank", type: "asset", currency: "CAD" }), 201);
	await admin.query(`CREATE SCHEMA mod_notes; CREATE TABLE mod_notes.items (id serial PRIMARY KEY, body text); INSERT INTO mod_notes.items (body) VALUES ('kept')`);
	await admin.query(`INSERT INTO module_settings (module_id, "values") VALUES ('bills', '{"terms": "net 30"}')`);
	expectStatus(await call("POST", "/m/bills/save", { path: "scans/a.pdf", b64: Buffer.from("%PDF-a").toString("base64") }), 200);
	let r = await call("POST", "/organizations", { name: "Personal", kind: "personal", chart: "CAD" });
	expectStatus(r, 201);
	const orgRow = (await admin.query(`SELECT db_name, status FROM organizations WHERE id = $1`, [r.json().id])).rows[0];
	assert.equal(orgRow.status, "ready");
	const org2Url = app.backup.databaseUrl.replace(`/${mainDb}`, `/${orgRow.db_name}`);
	const migrationNames = (await admin.query(`SELECT name FROM public.schema_migrations`)).rows.map((x: any) => x.name);
	const withOrg2 = async <T>(fn: (c: any) => Promise<T>): Promise<T> => {
		const c = new pgm.Client({ connectionString: org2Url });
		await c.connect();
		try {
			return await fn(c);
		} finally {
			await c.end();
		}
	};
	const org2Accounts = await withOrg2(async (c) => {
		await c.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
		await c.query(`INSERT INTO public.schema_migrations (name) SELECT name FROM unnest($1::text[]) AS name ON CONFLICT DO NOTHING`, [migrationNames]);
		return (await c.query(`SELECT code FROM accounts ORDER BY code`)).rows.map((x: any) => x.code);
	});
	assert.ok(org2Accounts.length > 0);

	// Each organization backs up its own books, by its own settings: the second one follows the
	// main books' share until its admins choose otherwise, in a folder of its own.
	const org2Config = await readOrgConfig(app.backup.dir, orgRow.db_name);
	assert.equal(org2Config.share.directory, `backups/${orgRow.db_name}`);
	const at1 = () => Date.parse("2026-11-01T02:30:00Z");
	const made = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", csvDir: app.csvDir, now: at1 });
	assert.equal(made.status.state, "ok", made.status.message);
	const made2 = await runBackup({ dir: orgBackupDir(app.backup.dir, orgRow.db_name), config: org2Config, databaseUrl: org2Url, trigger: "manual", csvDir: path.join(app.csvDir, ".orgs", orgRow.db_name), now: at1, orgName: "Personal" });
	assert.equal(made2.status.state, "ok", made2.status.message);
	const backup = "ledger-2026-11-01_02-30-00+0000";
	const settingsBackup = "settings-2026-11-01_02-30-00+0000";
	assert.deepEqual((await readdir(share)).sort(), [orgRow.db_name, backup, settingsBackup].sort(), "books and settings are separate backups; the other organization has its own folder");
	assert.ok(!(await readdir(path.join(share, backup))).some((n) => n.includes("_org")), "only this organization's dump");
	assert.deepEqual((await readdir(path.join(share, orgRow.db_name))).sort(), [backup, settingsBackup]);
	const settingsFile = JSON.parse(await readFile(path.join(share, settingsBackup, "settings.json"), "utf8"));
	assert.deepEqual(settingsFile.modules, { bills: { terms: "net 30" } });
	assert.equal(settingsFile.backup.share_keep_days, 3650);
	assert.equal(JSON.parse(await readFile(path.join(share, orgRow.db_name, settingsBackup, "settings.json"), "utf8")).organization, "Personal");

	// Afterwards: more accounts, the module's data, files and settings changed, a new user, a third organization,
	// and changes in the second organization's books.
	expectStatus(await call("POST", "/accounts", { code: "2000", name: "Loan", type: "liability", currency: "CAD" }), 201);
	await admin.query(`UPDATE mod_notes.items SET body = 'changed'; INSERT INTO mod_notes.items (body) VALUES ('new')`);
	await admin.query(`UPDATE module_settings SET "values" = '{"terms": "net 15"}' WHERE module_id = 'bills'`);
	expectStatus(await call("POST", "/m/bills/remove", { path: "scans/a.pdf" }), 200);
	expectStatus(await call("POST", "/m/bills/save", { path: "scans/later.pdf", b64: Buffer.from("%PDF-later").toString("base64") }), 200);
	await createUser(app, "newcomer", "a long enough password");
	r = await call("POST", "/organizations", { name: "Third", kind: "business", chart: "CAD" });
	expectStatus(r, 201);
	const org3Db = (await admin.query(`SELECT db_name FROM organizations WHERE id = $1`, [r.json().id])).rows[0].db_name;
	await withOrg2((c) => c.query(`INSERT INTO accounts (code, name, type, currency) VALUES ('9999', 'Added later', 'expense', 'CAD')`));

	// What can be restored (books and settings are listed apart), and the confirmation.
	r = await call("GET", "/backups/restorable");
	expectStatus(r, 200);
	assert.deepEqual(r.json().backups.map((b: any) => [b.source, b.name]), [["share", backup]]);
	assert.deepEqual(r.json().settings.map((b: any) => [b.source, b.name]), [["share", settingsBackup]]);
	assert.deepEqual((await call("GET", "/backups")).json().share_files.map((f: any) => f.name), [backup]);
	expectStatus(await call("POST", "/backups/restore", { source: "share", backup, confirm: "yes" }), 422);
	expectStatus(await call("POST", "/backups/restore", { source: "share", backup: "../etc", confirm: "RESTORE" }), 422);
	expectStatus(await call("POST", "/backups/restore", { source: "share", backup: settingsBackup, confirm: "RESTORE" }), 422);

	// A damaged backup is refused before anything changes (the current data is still backed up first).
	const bad = "ledger-2026-10-01_02-30-00+0000";
	await mkdir(path.join(share, bad));
	await writeFile(path.join(share, bad, "ledger.dump"), "not a dump");
	expectStatus(await call("POST", "/backups/restore", { source: "share", backup: bad, confirm: "RESTORE" }), 202);
	await app.backup.restoring.get("");
	let st = await readRestoreStatus(app.backup.dir);
	assert.equal(st.state, "error");
	assert.match(st.message, /Nothing was changed: ledger\.dump in .* is damaged/);
	await rm(path.join(share, bad), { recursive: true });

	// The app's part: back up, fetch, check, ask root.
	r = await call("POST", "/backups/restore", { source: "share", backup, confirm: "RESTORE" });
	expectStatus(r, 202);
	assert.equal(r.json().restore.state, "running");
	expectStatus(await call("POST", "/backups/restore", { source: "share", backup, confirm: "RESTORE" }), 409);
	await app.backup.restoring.get("");
	st = await readRestoreStatus(app.backup.dir);
	assert.equal(st.phase, "waiting", st.message);
	assert.equal(st.requested_by, "tester");
	const saved = (await readdir(share)).filter((n) => n.startsWith("ledger-") && n !== backup).sort();
	assert.ok(saved.length >= 1, "the current books were backed up first");
	assert.ok((await readdir(path.join(share, saved.at(-1)!, "files", "bills", "scans"))).includes("later.pdf"));

	// Root's part, with the real psql, pg_restore and migrate-db.sh.
	const events: string[] = [];
	const notices: string[] = [];
	const ops = restoreOps({
		databaseUrl: app.backup.databaseUrl,
		psql: ["psql"],
		env: { PGHOST: url.hostname, PGPORT: url.port || "5432", PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password) },
		migrateScript: path.join(repoRoot, "deploy", "migrate-db.sh"),
		sqlDir: path.join(repoRoot, "db"),
		ownerRole: "ledger_owner",
		dataDir: app.csvDir,
		migrateModules: async (db) => void events.push(`modules:${db}`),
		service: { stop: async () => void events.push("stop"), start: async () => void events.push("start"), healthy: async () => true },
	});
	const root_ = { backupDir: app.backup.dir, configDir: app.update.config, databaseUrl: app.backup.databaseUrl, csvDir: app.csvDir, ownerRole: "ledger_owner", ops, notify: async (db: string, n: { title: string }) => void notices.push(`${db}: ${n.title}`) };
	assert.equal(await performRestore(root_), true);
	st = await readRestoreStatus(app.backup.dir);
	assert.equal(st.state, "ok", st.message);
	assert.match(st.message, /Restored from ledger-2026-11-01_02-30-00\+0000\. .* Settings, users and sign-ins were left as they are\./);
	assert.deepEqual(events, [`modules:${mainDb}_restoring`, "stop", "start"]);
	assert.deepEqual(notices, [`${mainDb}: Restored from a backup`]);
	assert.equal(await performRestore(root_), false, "the request is used once");

	// The main books are as they were at the backup. (The app's connections were closed by the swap; it reconnects.)
	const connect = async () => {
		const c = new pgm.Client({ connectionString: app.backup.databaseUrl });
		await c.connect();
		c.on("error", () => {});
		t.after(() => c.end().catch(() => {}));
		return c;
	};
	let check = await connect();
	const codes = async (c: any = check) => (await c.query(`SELECT code FROM accounts ORDER BY code`)).rows.map((x: any) => x.code);
	assert.deepEqual(await codes(), ["1000"]);
	assert.deepEqual((await check.query(`SELECT body FROM mod_notes.items`)).rows.map((x: any) => x.body), ["kept"]);
	// What belongs to the server stays as it is now: the user and the organization added since, and sign-ins.
	assert.deepEqual((await check.query(`SELECT username FROM users ORDER BY id`)).rows.map((x: any) => x.username), ["tester", "newcomer"]);
	assert.equal((await check.query(`SELECT count(*)::int AS n FROM organizations`)).rows[0].n, 3);
	assert.ok((await login(app, "newcomer", "a long enough password")).token, "the newer user can still sign in");
	const again = await createUser(app, "after-restore", "a long enough password");
	assert.ok(Number(again.id) > 2, "new users get new ids");
	// So do the organization's settings: they have their own backup.
	assert.deepEqual((await check.query(`SELECT "values" FROM module_settings WHERE module_id = 'bills'`)).rows[0].values, { terms: "net 15" });
	// The module's schema belongs to its own role again, and its sequence still works.
	assert.deepEqual((await check.query(`SELECT tableowner FROM pg_tables WHERE schemaname = 'mod_notes'`)).rows.map((x: any) => x.tableowner), ["mod_notes"]);
	assert.equal((await check.query(`SELECT nspowner::regrole::text AS o FROM pg_namespace WHERE nspname = 'mod_notes'`)).rows[0].o, "mod_notes");
	assert.equal((await check.query(`INSERT INTO mod_notes.items (body) VALUES ('after') RETURNING id`)).rows[0].id, 2);
	assert.equal((await check.query(`SELECT tableowner FROM pg_tables WHERE tablename = 'accounts' AND schemaname = 'public'`)).rows[0].tableowner, "ledger_owner");
	const dbs = async () => (await check.query(`SELECT datname FROM pg_database WHERE datname LIKE $1 ORDER BY 1`, [`${mainDb}%`])).rows.map((x: any) => x.datname);
	assert.deepEqual(await dbs(), [mainDb, orgRow.db_name, org3Db].sort(), "no leftovers; other organizations' databases are untouched");
	assert.equal((await check.query(`SELECT count(*)::int AS n FROM pg_roles WHERE rolname LIKE 'ledger_restore_%'`)).rows[0].n, 0, "the temporary role is gone");
	assert.ok((await withOrg2((c) => codes(c))).includes("9999"), "the second organization's books were not touched");
	// Module files: only what the backup held.
	assert.deepEqual(await readdir(path.join(app.csvDir, ".modules", "bills", "scans")), ["a.pdf"]);
	assert.equal(await readFile(path.join(app.csvDir, ".modules", "bills", "scans", "a.pdf"), "utf8"), "%PDF-a");
	assert.deepEqual((await readdir(app.csvDir)).filter((n) => n.includes("before-restore")), []);
	await assert.rejects(stat(path.join(app.backup.dir, "restore", backup)), "the fetched copy is removed");
	// The app carries on with the restored books, on the same sign-in.
	r = await call("GET", "/accounts");
	if (r.status !== 200) r = await call("GET", "/accounts"); // first query after the swap may hit a closed connection
	expectStatus(r, 200);
	assert.deepEqual(r.json().data.map((a: any) => a.code), ["1000"]);
	assert.equal((await call("GET", "/backups")).json().restore.state, "ok");

	// Settings are restored on their own, from their own backups.
	expectStatus(await call("POST", "/backups/restore-settings", { source: "share", backup }), 422);
	r = await call("POST", "/backups/restore-settings", { source: "share", backup: settingsBackup });
	expectStatus(r, 200);
	assert.deepEqual(r.json().settings_restored.modules, ["bills"]);
	assert.deepEqual((await check.query(`SELECT "values" FROM module_settings WHERE module_id = 'bills'`)).rows[0].values, { terms: "net 30" });
	assert.deepEqual(await codes(), ["1000"], "the books are not touched by a settings restore");

	// The second organization restores its own books from its own backups; the main books stay.
	expectStatus(await call("POST", "/accounts", { code: "3000", name: "Equity", type: "equity", currency: "CAD" }), 201);
	st = await prepareRestore({ baseDir: app.backup.dir, db: orgRow.db_name, configDir: app.update.config, databaseUrl: org2Url, csvDir: path.join(app.csvDir, ".orgs", orgRow.db_name), source: "share", backup, requestedBy: "tester" });
	assert.equal(st.phase, "waiting", st.message);
	events.length = 0;
	notices.length = 0;
	assert.equal(await performRestore(root_), true);
	st = await readRestoreStatus(orgBackupDir(app.backup.dir, orgRow.db_name));
	assert.equal(st.state, "ok", st.message);
	assert.deepEqual(events, [`modules:${orgRow.db_name}_restoring`, "stop", "start"]);
	assert.deepEqual(notices, [`${orgRow.db_name}: Restored from a backup`]);
	assert.deepEqual(await withOrg2((c) => codes(c)), org2Accounts);
	assert.deepEqual(await codes(), ["1000", "3000"]);
	assert.deepEqual(await dbs(), [mainDb, orgRow.db_name, org3Db].sort());
	// A database that isn't one of this server's organizations is refused.
	await writeFile(path.join(app.update.config, "restore-run-now"), JSON.stringify({ db: "postgres", backup, source: "share", requested_by: "x", started_at: new Date().toISOString() }));
	await performRestore(root_);
	assert.match((await readRestoreStatus(orgBackupDir(app.backup.dir, "postgres"))).message, /not an organization on this server/);

	// A dump file can be uploaded instead (in pieces), checked, and restored the same way.
	const cookie = `${SESSION_COOKIE}=${ta.token}`;
	const piece = (offset: number, data: Buffer) => ta.request("POST", `/api/v1/backups/restore/upload?offset=${offset}`, { rawBody: data as any, headers: { "Content-Type": "application/octet-stream" }, cookie });
	expectStatus(await piece(0, Buffer.from("this is not a dump")), 200);
	r = await call("POST", "/backups/restore/upload/finish", { filename: "notes.txt" });
	expectStatus(r, 422);
	assert.match(r.json().error.message, /not a PostgreSQL dump/);
	assert.equal((await call("GET", "/backups")).json().upload, null);
	expectStatus(await call("POST", "/backups/restore", { source: "upload", confirm: "RESTORE" }), 409);
	const dumpBytes = await readFile(path.join(share, backup, "ledger.dump"));
	const half = Math.floor(dumpBytes.length / 2);
	expectStatus(await piece(0, dumpBytes.subarray(0, half)), 200);
	expectStatus(await piece(0 + 5, dumpBytes.subarray(half)), 409); // out of order
	r = await piece(half, dumpBytes.subarray(half));
	assert.equal(r.json().size_bytes, dumpBytes.length);
	r = await call("POST", "/backups/restore/upload/finish", { filename: "../My books (old).dump" });
	expectStatus(r, 200);
	assert.deepEqual([r.json().upload.filename, r.json().upload.size_bytes], ["My books (old).dump", dumpBytes.length]);
	expectStatus(await call("POST", "/m/bills/save", { path: "scans/kept.pdf", b64: Buffer.from("%PDF-kept").toString("base64") }), 200);
	expectStatus(await call("POST", "/backups/restore", { source: "upload", confirm: "RESTORE" }), 202);
	await app.backup.restoring.get("");
	st = await readRestoreStatus(app.backup.dir);
	assert.equal(st.phase, "waiting", st.message);
	assert.equal(st.source, "upload");
	assert.equal(await performRestore(root_), true);
	st = await readRestoreStatus(app.backup.dir);
	assert.equal(st.state, "ok", st.message);
	check = await connect(); // the swap closed the old connection
	assert.match(st.message, /Restored from the uploaded dump file\..*Files modules keep, settings, users and sign-ins were left as they are\./);
	assert.deepEqual(await codes(), ["1000"]);
	assert.deepEqual((await readdir(path.join(app.csvDir, ".modules", "bills", "scans"))).sort(), ["a.pdf", "kept.pdf"], "a dump file carries no module files: they stay");
	assert.equal((await call("GET", "/backups")).json().upload ?? null, null, "the upload is used once");
	expectStatus(await call("POST", "/accounts", { code: "3000", name: "Equity", type: "equity", currency: "CAD" }), 201);

	// A backup from a newer Ledger is refused, and nothing changes.
	await check.query(`INSERT INTO public.schema_migrations (name) VALUES ('999_from_the_future.sql')`);
	const newer = await runBackup({ dir: app.backup.dir, databaseUrl: app.backup.databaseUrl, trigger: "manual", csvDir: app.csvDir, now: () => Date.parse("2026-11-02T02:30:00Z") });
	assert.equal(newer.status.state, "ok", newer.status.message);
	await check.query(`DELETE FROM public.schema_migrations WHERE name = '999_from_the_future.sql'`);
	expectStatus(await call("POST", "/backups/restore", { source: "share", backup: "ledger-2026-11-02_02-30-00+0000", confirm: "RESTORE" }), 202);
	await app.backup.restoring.get("");
	events.length = 0;
	await performRestore(root_);
	st = await readRestoreStatus(app.backup.dir);
	assert.equal(st.state, "error");
	assert.match(st.message, /Nothing was changed: this backup was made by a newer version of Ledger \(it has 999_from_the_future\.sql\)/);
	assert.deepEqual(events, [], "Ledger was never stopped");
	assert.deepEqual(await codes(), ["1000", "3000"]);
	assert.deepEqual(await dbs(), [mainDb, orgRow.db_name, org3Db].sort());
});

test("sub-accounts: a parent of the same kind, totals on the chart and the statements", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	const acc = (code: string, name: string, type: string, extra: Record<string, unknown> = {}) => call("POST", "/accounts", { code, name, type, currency: "CAD", ...extra });
	expectStatus(await acc("1000", "Bank", "asset"), 201);
	expectStatus(await acc("4000", "Sales", "revenue"), 201);
	let r = await acc("4010", "Consulting", "revenue", { parent_code: "4000" });
	expectStatus(r, 201);
	assert.equal(r.json().parent_code, "4000");
	expectStatus(await acc("4011", "Workshops", "revenue", { parent_code: "4010" }), 201);
	expectStatus(await acc("4020", "Products", "revenue", { parent_code: "4000" }), 201);
	expectStatus(await acc("4900", "Other income", "revenue"), 201);
	expectStatus(await acc("5000", "Rent", "expense"), 201);

	// A parent must exist and be the same type and currency.
	r = await acc("4030", "Odd", "revenue", { parent_code: "1000" });
	expectStatus(r, 422);
	assert.match(JSON.stringify(r.json()), /must be a revenue account in CAD/);
	expectStatus(await acc("4031", "Odd", "revenue", { parent_code: "4999" }), 422);
	expectStatus(await call("POST", "/accounts", { code: "4040", name: "US sales", type: "revenue", currency: "USD", parent_code: "4000" }), 422);
	// No loops: an account can't go under itself or one of its own sub-accounts.
	expectStatus(await call("PATCH", "/accounts/4000", { parent_code: "4000" }), 422);
	r = await call("PATCH", "/accounts/4000", { parent_code: "4011" });
	expectStatus(r, 422);
	assert.match(JSON.stringify(r.json()), /can't be under one of its own sub-accounts/);
	// At most 5 levels.
	for (const [code, parent] of [["4012", "4011"], ["4013", "4012"]]) expectStatus(await acc(code!, `Level ${code}`, "revenue", { parent_code: parent }), 201);
	expectStatus(await acc("4014", "Too deep", "revenue", { parent_code: "4013" }), 422);
	// Moving and detaching.
	r = await call("PATCH", "/accounts/4900", { parent_code: "4000" });
	expectStatus(r, 200);
	assert.equal(r.json().parent_code, "4000");
	r = await call("PATCH", "/accounts/4900", { parent_code: null });
	assert.equal(r.json().parent_code, null);
	r = await call("PATCH", "/accounts/4900", { name: "Other revenue" });
	assert.equal(r.json().parent_code, null, "other changes leave the parent alone");

	// Postings to the parent and to sub-accounts.
	const post = (code: string, cents: number) => call("POST", "/journal-entries", { entry_date: "2026-03-01", description: `Sale ${code}`, lines: [{ account_code: "1000", debit_cents: cents }, { account_code: code, credit_cents: cents }] });
	for (const [code, cents] of [["4000", 1000], ["4010", 20000], ["4011", 300000], ["4020", 4000000]] as const) expectStatus(await post(code, cents), 201);
	const accounts = (await call("GET", "/accounts")).json().data;
	const of = (code: string) => accounts.find((a: any) => a.code === code);
	assert.deepEqual([of("4000").balance_cents, of("4000").total_balance_cents], [-1000, -4321000], "own postings, and with everything below");
	assert.deepEqual([of("4010").balance_cents, of("4010").total_balance_cents], [-20000, -320000]);
	assert.deepEqual([of("4011").parent_code, of("4011").total_balance_cents], ["4010", -300000]);

	// The income statement lists the tree: parent first, then its sub-accounts, with totals.
	r = await call("GET", "/reports/income-statement?from=2026-01-01&to=2026-12-31");
	expectStatus(r, 200);
	const sec = r.json().currencies[0];
	assert.deepEqual(
		sec.revenue.map((l: any) => [l.account_code, l.depth, l.parent_code, l.has_children, l.amount_cents, l.total_cents]),
		[
			["4000", 0, null, true, 1000, 4321000],
			["4010", 1, "4000", true, 20000, 320000],
			["4011", 2, "4010", false, 300000, 300000], // its empty sub-accounts (4012, 4013) are not listed
			["4020", 1, "4000", false, 4000000, 4000000],
		],
	);
	assert.equal(sec.total_revenue_cents, 4321000);
	// A parent with no postings of its own still heads its sub-accounts.
	expectStatus(await acc("5100", "Vehicle", "expense"), 201);
	expectStatus(await acc("5110", "Fuel", "expense", { parent_code: "5100" }), 201);
	expectStatus(await call("POST", "/journal-entries", { entry_date: "2026-03-02", description: "Gas", lines: [{ account_code: "5110", debit_cents: 6000 }, { account_code: "1000", credit_cents: 6000 }] }), 201);
	const exp = (await call("GET", "/reports/income-statement?from=2026-01-01&to=2026-12-31")).json().currencies[0].expenses;
	assert.deepEqual(exp.map((l: any) => [l.account_code, l.depth, l.amount_cents, l.total_cents]), [["5100", 0, 0, 6000], ["5110", 1, 6000, 6000]]);
	const bs = (await call("GET", "/reports/balance-sheet?as_of=2026-12-31")).json().currencies[0];
	assert.equal(bs.balanced, true);

	// The type of an account with sub-accounts can't drift from theirs (the database refuses it too).
	const pgm = (await import("pg")).default;
	const db = new pgm.Client({ connectionString: ta.app.backup.databaseUrl });
	await db.connect();
	db.on("error", () => {});
	t.after(() => db.end().catch(() => {}));
	await assert.rejects(db.query(`UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '1000') WHERE code = '5110'`), /same type and currency as its parent/);
	await assert.rejects(db.query(`UPDATE accounts SET parent_id = (SELECT id FROM accounts WHERE code = '5110') WHERE code = '5100'`), /under one of its own sub-accounts/);	await db.end();
});

test("account tags, entities (customer, vendor or both) and the vendor on an expense", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	// Tags: chequing and savings are asset accounts, a credit card is a liability.
	let r = await call("POST", "/accounts", { code: "1000", name: "Chequing", type: "asset", currency: "CAD", kind: "chequing" });
	expectStatus(r, 201);
	assert.equal(r.json().kind, "chequing");
	expectStatus(await call("POST", "/accounts", { code: "2100", name: "Visa", type: "liability", currency: "CAD", kind: "credit_card" }), 201);
	r = await call("POST", "/accounts", { code: "2200", name: "Odd", type: "liability", currency: "CAD", kind: "savings" });
	expectStatus(r, 422);
	assert.match(JSON.stringify(r.json()), /savings accounts are asset accounts/);
	expectStatus(await call("POST", "/accounts", { code: "2300", name: "Odd", type: "liability", currency: "CAD", kind: "wallet" }), 422);
	r = await call("POST", "/accounts", { code: "5000", name: "Supplies", type: "expense", currency: "CAD" });
	assert.equal(r.json().kind, null);
	r = await call("PATCH", "/accounts/1000", { kind: "savings" });
	assert.equal(r.json().kind, "savings");
	r = await call("PATCH", "/accounts/1000", { name: "Main account" });
	assert.equal(r.json().kind, "savings", "other changes leave the tag alone");
	assert.equal((await call("PATCH", "/accounts/1000", { kind: null })).json().kind, null);
	expectStatus(await call("PATCH", "/accounts/5000", { kind: "chequing" }), 422);

	// Entities: a customer, a vendor, or both; names are unique whatever the capitals.
	r = await call("POST", "/entities", { name: "  Staples ", is_vendor: true, email: "ar@staples.example" });
	expectStatus(r, 201);
	const staples = r.json();
	assert.deepEqual([staples.name, staples.is_vendor, staples.is_customer, staples.is_active], ["Staples", true, false, true]);
	expectStatus(await call("POST", "/entities", { name: "Globex", is_customer: true }), 201);
	expectStatus(await call("POST", "/entities", { name: "Acme", is_customer: true, is_vendor: true }), 201);
	expectStatus(await call("POST", "/entities", { name: "Nobody" }), 422);
	expectStatus(await call("POST", "/entities", { name: "STAPLES", is_customer: true }), 409);
	assert.deepEqual((await call("GET", "/entities")).json().data.map((e: any) => e.name), ["Acme", "Globex", "Staples"]);
	assert.deepEqual((await call("GET", "/entities?role=vendor")).json().data.map((e: any) => e.name), ["Acme", "Staples"]);
	assert.deepEqual((await call("GET", "/entities?role=customer&q=glo")).json().data.map((e: any) => e.name), ["Globex"]);
	r = await call("PATCH", `/entities/${staples.id}`, { is_customer: true, phone: "555-0100" });
	assert.deepEqual([r.json().is_customer, r.json().is_vendor, r.json().phone, r.json().email], [true, true, "555-0100", "ar@staples.example"]);
	expectStatus(await call("PATCH", `/entities/${staples.id}`, { is_customer: false, is_vendor: false }), 422);
	expectStatus(await call("GET", "/entities/999"), 404);

	// An expense with its vendor.
	const expense = { entry_date: "2026-03-01", description: "Paper", entity_id: staples.id, lines: [{ account_code: "5000", debit_cents: 4200 }, { account_code: "2100", credit_cents: 4200 }] };
	r = await call("POST", "/journal-entries", expense);
	expectStatus(r, 201);
	assert.deepEqual(r.json().entity, { id: staples.id, name: "Staples" });
	expectStatus(await call("POST", "/journal-entries", { ...expense, entity_id: 999 }), 422);
	r = await call("POST", "/journal-entries", { ...expense, entity_id: null, description: "No vendor" });
	assert.equal(r.json().entity, null);
	assert.deepEqual((await call("GET", `/journal-entries?entity_id=${staples.id}`)).json().data.map((e: any) => e.description), ["Paper"]);
	// Inactive entities stay on old entries but can't be used for new ones.
	expectStatus(await call("PATCH", `/entities/${staples.id}`, { is_active: false }), 200);
	expectStatus(await call("POST", "/journal-entries", expense), 422);
	assert.deepEqual((await call("GET", "/entities?role=vendor")).json().data.map((e: any) => e.name), ["Acme"]);
	assert.equal((await call("GET", "/entities?include_inactive=true")).json().data.length, 3);

	// Modules share the list, post entries with an entity, and can hand each other entity lists.
	await loadModules(t, app, {
		payables: {
			manifest: { files: { accepts: ["entity"] } },
			code: `export default function (ctx) {
				ctx.route("POST", "/bill", async (req) => {
					const vendor = await ctx.entities.ensure(req.body.vendor, "vendor", { email: req.body.email });
					const e = await ctx.ledger.createJournalEntry({ entry_date: "2026-03-05", description: "Bill", entity_id: vendor.id,
						lines: [{ account_code: "5000", debit_cents: 1000 }, { account_code: "2100", credit_cents: 1000 }] }, req.user);
					return { vendor, entity: e.entity, vendors: (await ctx.entities.list({ role: "vendor" })).map((x) => x.name), found: (await ctx.entities.find("globex"))?.name };
				});
			}`,
		},
	});
	r = await call("POST", "/m/payables/bill", { vendor: "Hydro One", email: "bills@hydro.example" });
	expectStatus(r, 200);
	assert.deepEqual([r.json().vendor.name, r.json().vendor.is_vendor, r.json().vendor.email, r.json().entity.name, r.json().found], ["Hydro One", true, "bills@hydro.example", "Hydro One", "Globex"]);
	assert.deepEqual(r.json().vendors, ["Acme", "Hydro One"]);
	// ensure() adds the role to an existing entity (and reactivates it) instead of making a second one.
	r = await call("POST", "/m/payables/bill", { vendor: "globex" });
	assert.deepEqual([r.json().vendor.name, r.json().vendor.is_customer, r.json().vendor.is_vendor], ["Globex", true, true]);
	r = await call("POST", "/m/payables/bill", { vendor: "Staples" });
	assert.equal(r.json().vendor.is_active, true);
	assert.equal((await call("GET", "/entities?include_inactive=true")).json().data.length, 4);
});

test("reconciliations can be listed by account and by the year their statement ends", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	for (const [code, name] of [["1000", "Chequing"], ["1050", "Savings"]]) expectStatus(await call("POST", "/accounts", { code, name, type: "asset", currency: "CAD" }), 201);
	const start = async (account_code: string, statement_date: string) => {
		const r = await call("POST", "/reconciliations", { account_code, statement_date, statement_balance_cents: 0 });
		expectStatus(r, 201);
		expectStatus(await call("POST", `/reconciliations/${r.json().reconciliation.id}/finish`), 200);
	};
	await start("1000", "2025-12-31");
	await start("1000", "2026-01-31");
	await start("1050", "2026-01-31");
	const list = async (q: string) => (await call("GET", `/reconciliations${q}`)).json().data.map((r: any) => `${r.account_code} ${r.statement_date}`);
	assert.deepEqual(await list(""), ["1050 2026-01-31", "1000 2026-01-31", "1000 2025-12-31"]);
	assert.deepEqual(await list("?year=2026"), ["1050 2026-01-31", "1000 2026-01-31"]);
	assert.deepEqual(await list("?year=2025&account_code=1000"), ["1000 2025-12-31"]);
	assert.deepEqual(await list("?year=2026&account_code=1050"), ["1050 2026-01-31"]);
	expectStatus(await call("GET", "/reconciliations?year=soon"), 422);
});

test("a first login that must choose a new password: nothing else works until it has", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, request, call } = ta;
	await createUser(app, "admin", "1234", "admin", { mustChangePassword: true });
	let r = await request("POST", "/api/v1/auth/login", { body: { username: "admin", password: "1234" } });
	expectStatus(r, 200);
	const cookie = `${SESSION_COOKIE}=${sessionFrom(r).value}`;
	const as = (method: string, p: string, body?: unknown) => request(method, "/api/v1" + p, { body, cookie });
	r = await as("GET", "/auth/me");
	expectStatus(r, 200);
	assert.equal(r.json().must_change_password, true);
	// Everything else is refused, modules included.
	for (const [m, p] of [["GET", "/accounts"], ["POST", "/accounts"], ["GET", "/users"], ["GET", "/backups"], ["GET", "/modules"], ["GET", "/m/anything/x"]] as const) {
		r = await as(m, p, m === "POST" ? { code: "1000", name: "Bank", type: "asset", currency: "CAD" } : undefined);
		expectStatus(r, 403);
		assert.equal(r.json().error.code, "password_change_required");
	}
	// The new one: at least 4 characters, and not the starting one. The old one isn't asked for again.
	expectStatus(await as("POST", "/auth/password", { current_password: "", new_password: "123" }), 422);
	r = await as("POST", "/auth/password", { current_password: "", new_password: "1234" });
	expectStatus(r, 422);
	assert.match(JSON.stringify(r.json()), /must be different from the one you logged in with/);
	expectStatus(await as("POST", "/auth/password", { current_password: "", new_password: "4821" }), 204);
	r = await as("GET", "/auth/me");
	assert.equal(r.json().must_change_password, false);
	expectStatus(await as("GET", "/accounts"), 200);
	// From now on a change needs the current password, as for everyone.
	expectStatus(await as("POST", "/auth/password", { current_password: "", new_password: "9999" }), 422);
	expectStatus(await as("POST", "/auth/password", { current_password: "4821", new_password: "9999" }), 204);
	expectStatus(await request("POST", "/api/v1/auth/login", { body: { username: "admin", password: "1234" } }), 401);
	// Other users are not affected.
	assert.equal((await call("GET", "/auth/me")).json().must_change_password, false);
});

test("root mode: delete and change accounts and users, logged and reversible", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call, request } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "3000", "Equity", "equity", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	const post = async (date: string, what: string, ...lines: Line[]) => {
		const r = await call("POST", "/journal-entries", entry(date, what, ...lines));
		expectStatus(r, 201);
		return r.json();
	};
	const e1 = await post("2026-01-01", "Opening", dr("1000", 100000), cr("3000", 100000));
	const e2 = await post("2026-01-05", "Paper", dr("6100", 2500), cr("1000", 2500));
	const e3 = (await call("POST", `/journal-entries/${e2.id}/reverse`, { entry_date: "2026-01-06" })).json();
	const e4 = await post("2026-01-07", "Owner paid supplies", dr("6100", 700), cr("3000", 700));
	expectStatus(await call("PATCH", `/journal-entries/${e1.id}/amounts`, { lines: [{ line_number: 1, debit_cents: 90000, credit_cents: 0 }, { line_number: 2, debit_cents: 0, credit_cents: 90000 }] }), 200);
	let r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-01-31", statement_balance_cents: 90000 });
	const rec = r.json();
	await call("POST", `/reconciliations/${rec.reconciliation.id}/cleared`, { clear: rec.lines.map((l: any) => l.transaction_id) });
	expectStatus(await call("POST", `/reconciliations/${rec.reconciliation.id}/finish`), 200);

	// Without root mode, nothing.
	expectStatus(await call("DELETE", "/accounts/1000"), 403);
	expectStatus(await call("PATCH", "/accounts/6100/root", { type: "asset" }), 403);
	assert.equal((await call("GET", "/auth/me")).json().root, false);
	r = await call("POST", "/auth/root", { on: true });
	expectStatus(r, 200);
	assert.equal(r.json().root, true);

	// Deleting an account takes every entry with a line in it, with its reversal, and its reconciliations.
	r = await call("GET", "/accounts/1000/delete-preview");
	assert.deepEqual(r.json(), { code: "1000", name: "Chequing", entries: 3, lines: 6, reconciliations: 1, sub_accounts: 0 });
	r = await call("DELETE", "/accounts/1000");
	expectStatus(r, 200);
	const del = r.json();
	assert.deepEqual([del.scope, del.action, del.target, del.done_by, del.reversed_at], ["books", "account.delete", "1000", "tester", null]);
	assert.match(del.summary, /Deleted account 1000 Chequing and 3 journal entries \(6 lines\), 1 reconciliation/);
	expectStatus(await call("GET", "/accounts/1000"), 404);
	assert.deepEqual((await call("GET", "/journal-entries")).json().data.map((x: any) => x.id), [e4.id]);
	assert.equal((await call("GET", "/accounts/6100")).json().balance_cents, 700);
	assert.equal((await call("GET", "/reconciliations")).json().data.length, 0);

	// Reversing puts it all back, with the same ids, the change log and the finished reconciliation.
	r = await call("GET", "/root-actions");
	assert.deepEqual(r.json().data.map((x: any) => [x.scope, x.action]), [["books", "account.delete"]]);
	r = await call("POST", `/root-actions/books/${del.id}/reverse`);
	expectStatus(r, 200);
	assert.equal(r.json().reversed_by, "tester");
	expectStatus(await call("POST", `/root-actions/books/${del.id}/reverse`), 409);
	assert.equal((await call("GET", "/accounts/1000")).json().balance_cents, 90000);
	assert.deepEqual((await call("GET", "/journal-entries")).json().data.map((x: any) => x.id).sort(), [e1.id, e2.id, e3.id, e4.id].sort());
	const back = (await call("GET", `/journal-entries/${e1.id}`)).json();
	assert.deepEqual([back.amended, back.changes.length, back.created_by], [true, 2, "tester"]);
	assert.equal((await call("GET", `/journal-entries/${e2.id}`)).json().reversed_by_id, e3.id);
	const recs = (await call("GET", "/reconciliations")).json().data;
	assert.deepEqual(recs.map((x: any) => [x.status, x.cleared_count]), [["finished", 3]]);
	// The books still balance.
	const tb = (await call("GET", "/reports/trial-balance")).json();
	assert.ok(tb.totals.every((x: any) => x.debit_cents === x.credit_cents));

	// An account with postings can change type in root mode; its currency can't while it has lines.
	r = await call("PATCH", "/accounts/6100/root", { type: "asset" });
	expectStatus(r, 200);
	assert.equal((await call("GET", "/accounts/6100")).json().type, "asset");
	expectStatus(await call("PATCH", "/accounts/6100/root", { currency: "USD" }), 409);
	expectStatus(await call("POST", `/root-actions/books/${r.json().id}/reverse`), 200);
	assert.equal((await call("GET", "/accounts/6100")).json().type, "expense");

	// Users: a user who posted something is deleted everywhere; what pointed at them goes blank, and comes back on reversing.
	expectStatus(await call("POST", "/users", { username: "bob", password: "correct horse battery 2", role: "bookkeeper" }), 201);
	r = await request("POST", "/api/v1/auth/login", { body: { username: "bob", password: "correct horse battery 2" } });
	const bob = `${SESSION_COOKIE}=${sessionFrom(r).value}`;
	r = await request("POST", "/api/v1/journal-entries", { body: entry("2026-02-01", "Bob's entry", dr("6100", 100), cr("3000", 100)), cookie: bob });
	expectStatus(r, 201);
	const bobsEntry = r.json().id;
	expectStatus(await call("DELETE", "/users/tester"), 409); // not yourself
	r = await call("DELETE", "/users/bob");
	expectStatus(r, 200);
	const ud = r.json();
	assert.deepEqual([ud.scope, ud.action, ud.summary], ["users", "user.delete", "Deleted user bob (bookkeeper)"]);
	assert.ok(!(await call("GET", "/users")).json().data.some((u: any) => u.username === "bob"));
	assert.equal((await call("GET", `/journal-entries/${bobsEntry}`)).json().created_by, null);
	expectStatus(await request("GET", "/api/v1/auth/me", { cookie: bob }), 401);
	r = await call("POST", `/root-actions/users/${ud.id}/reverse`);
	expectStatus(r, 200);
	assert.equal((await call("GET", `/journal-entries/${bobsEntry}`)).json().created_by, "bob");
	r = await request("POST", "/api/v1/auth/login", { body: { username: "bob", password: "correct horse battery 2" } });
	expectStatus(r, 200);

	// Renaming, and reversing it.
	r = await call("PATCH", "/users/bob/root", { username: "robert" });
	expectStatus(r, 200);
	assert.equal((await call("GET", `/journal-entries/${bobsEntry}`)).json().created_by, "robert");
	expectStatus(await call("POST", `/root-actions/users/${r.json().id}/reverse`), 200);
	assert.equal((await call("GET", `/journal-entries/${bobsEntry}`)).json().created_by, "bob");
	assert.deepEqual((await call("GET", "/root-actions")).json().data.map((x: any) => x.action), ["user.update", "user.delete", "account.update", "account.delete"]);

	// Root mode off: the guards are back.
	await call("POST", "/auth/root", { on: false });
	expectStatus(await call("DELETE", "/accounts/6100"), 403);
	expectStatus(await call("POST", `/root-actions/books/${del.id}/reverse`), 403);
});

test("root console: a live stream of this session's requests and their SQL, secrets hidden", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call, port, token } = ta;
	const { request: httpRequest } = await import("node:http");
	const open = (path: string) =>
		new Promise<{ status: number; events: any[]; close: () => void }>((resolve) => {
			const events: any[] = [];
			const req = httpRequest({ host: "127.0.0.1", port, path: "/api/v1" + path, agent: false, headers: { Cookie: `${SESSION_COOKIE}=${token}` } }, (res) => {
				let buf = "";
				res.on("data", (d: Buffer) => {
					buf += d.toString("utf8");
					let i;
					while ((i = buf.indexOf("\n\n")) >= 0) {
						const chunk = buf.slice(0, i);
						buf = buf.slice(i + 2);
						if (chunk.startsWith("data: ")) events.push(JSON.parse(chunk.slice(6)));
					}
				});
				res.on("error", () => {});
				resolve({ status: res.statusCode!, events, close: () => req.destroy() });
			});
			req.on("error", () => {});
			req.end();
		});
	// Only in root mode.
	let c = await open("/root/console");
	assert.equal(c.status, 403);
	c.close();
	await call("POST", "/auth/root", { on: true });
	c = await open("/root/console");
	try {
	assert.equal(c.status, 200);
	await new Promise((r) => setTimeout(r, 100));
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	expectStatus(await call("POST", "/users", { username: "carol", password: "correct horse battery 3", role: "viewer" }), 201);
	await new Promise((r) => setTimeout(r, 200));
	const kinds = c.events.map((e) => e.kind);
	assert.equal(kinds[0], "info");
	assert.ok(c.events.some((e) => e.kind === "request" && e.text === "POST /api/v1/accounts"));
	assert.ok(c.events.some((e) => e.kind === "response" && e.text === "POST /api/v1/accounts → 201" && typeof e.ms === "number"));
	const insert = c.events.find((e) => e.kind === "sql" && /INSERT INTO accounts/.test(e.text));
	assert.ok(insert, "the INSERT is shown");
	assert.deepEqual(insert.params.slice(0, 4), ["1000", "Chequing", "asset", "CAD"]);
	assert.equal(insert.rows, 1);
	// The password hash of the new user, and the session token hash, are never shown.
	const all = JSON.stringify(c.events);
	assert.ok(!/\$2[aby]\$/.test(all), "no password hash");
	assert.ok(all.includes("<password hash>"));
	assert.ok(all.includes("<32 bytes>"));
	// A failing statement shows its error.
	expectStatus(await call("POST", "/accounts", { code: "1000", name: "Again", type: "asset", currency: "CAD" }), 409);
	await new Promise((r) => setTimeout(r, 100));
	assert.ok(c.events.some((e) => e.kind === "sql-error" && /duplicate key/.test(e.text)));
	// Turning root mode off closes the console.
	await call("POST", "/auth/root", { on: false });
	await new Promise((r) => setTimeout(r, 100));
	const n = c.events.length;
	await call("GET", "/accounts");
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(c.events.length, n, "nothing more after root mode is off");
	} finally {
		c.close();
	}
});

test("root mode: delete anything, unbalanced entries while working, and leaving it needs the books intact", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call, request } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "1100", "USD account", "asset", "USD");
	await createAccount(ta, "3000", "Equity", "equity", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	const post = async (date: string, what: string, ...lines: Line[]) => {
		const r = await call("POST", "/journal-entries", entry(date, what, ...lines));
		expectStatus(r, 201);
		return r.json();
	};
	const e1 = await post("2026-01-01", "Opening", dr("1000", 100000), cr("3000", 100000));
	const e2 = await post("2026-01-05", "Paper", dr("6100", 2500), cr("1000", 2500));
	const e3 = await post("2026-01-07", "Toner", dr("6100", 700), cr("1000", 700));
	// A module with records of its own, changed and deleted through ctx.root, and a check of its own.
	await app.db.query(`CREATE SCHEMA mod_notes; CREATE TABLE mod_notes.notes (id serial PRIMARY KEY, body text NOT NULL, entry_id bigint); INSERT INTO mod_notes.notes (body, entry_id) VALUES ('keep', 1), ('about toner', ${e3.id});`);
	await loadModules(t, app, {
		notes: `export default function (ctx) {
			ctx.route("GET", "/notes", async () => (await ctx.db.query("SELECT id, body FROM mod_notes.notes ORDER BY id")).rows);
			ctx.route("DELETE", "/notes/:id", (req) => ctx.root.remove(req, "notes", req.params.id, "Deleted a note"));
			ctx.route("GET", "/root", (req) => ({ root: req.user.root }));
			ctx.route("PATCH", "/notes/:id", (req) => ctx.root.update(req, "notes", req.params.id, req.body));
			ctx.root.onCheck(async () => (await ctx.db.query("SELECT n.id FROM mod_notes.notes n WHERE n.entry_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = n.entry_id)")).rows.map((r) => "note " + r.id + " points at an entry that is gone"));
		}`,
	});
	const balances = async () => Object.fromEntries((await call("GET", "/accounts")).json().data.map((a: any) => [a.code, a.balance_cents]));
	const before = await balances();

	// Not in root mode: nothing of this.
	expectStatus(await call("DELETE", `/journal-entries/${e2.id}/root`), 403);
	expectStatus(await call("DELETE", `/journal-entries/${e2.id}/lines/2/root`), 403);
	expectStatus(await call("DELETE", "/m/notes/notes/1"), 403);
	expectStatus(await call("PATCH", "/m/notes/notes/1", { body: "x" }), 403);

	assert.equal((await call("GET", "/m/notes/root")).json().root, false);
	await call("POST", "/auth/root", { on: true });
	assert.equal((await call("GET", "/m/notes/root")).json().root, true);
	// One line of an entry goes: the entry is left with a single line.
	let r = await call("DELETE", `/journal-entries/${e2.id}/lines/2/root`);
	expectStatus(r, 200);
	assert.match(r.json().summary, /Deleted line 2 of entry #\d+: 1000 Chequing, 25\.00 Cr/);
	assert.equal((await call("GET", `/journal-entries/${e2.id}`)).json().lines.length, 1);
	// A line moves to any account, even one in another currency, and its amount changes: the entry no longer balances.
	r = await call("PATCH", `/journal-entries/${e1.id}/lines/1/root`, { account_code: "1100", debit_cents: 90000, credit_cents: 0 });
	expectStatus(r, 200);
	assert.deepEqual((await call("GET", `/journal-entries/${e1.id}`)).json().lines.map((l: any) => [l.account_code, l.currency, l.debit_cents]), [["1100", "USD", 90000], ["3000", "CAD", 0]]);
	// A whole entry goes, and the module's records change.
	expectStatus(await call("DELETE", `/journal-entries/${e3.id}/root`), 200);
	expectStatus(await call("GET", `/journal-entries/${e3.id}`), 404);
	r = await call("PATCH", "/m/notes/notes/1", { body: "changed" });
	expectStatus(r, 200);
	assert.deepEqual([r.json().action, r.json().target], ["module.update", "notes:notes:1"]);
	expectStatus(await call("PATCH", "/m/notes/notes/1", { nope: 1 }), 422);

	// The books aren't intact: root mode can't simply be left.
	r = await call("GET", "/root/check");
	assert.equal(r.json().intact, false);
	assert.deepEqual(r.json().problems.sort(), [
		`NOTES: note 2 points at an entry that is gone`,
		`entry #${e1.id} doesn't balance in CAD: debits and credits differ by 1000.00`,
		`entry #${e1.id} doesn't balance in USD: debits and credits differ by 900.00`,
		`entry #${e2.id} has only one line`,
	].sort());
	r = await call("POST", "/auth/root", { on: false });
	expectStatus(r, 409);
	assert.equal(r.json().error.code, "root_not_intact");
	assert.equal(r.json().error.details.length, 4);
	assert.equal((await call("GET", "/auth/me")).json().root, true);

	// Leaving with `reverse` undoes everything done in this root session.
	r = await call("POST", "/auth/root", { on: false, reverse: true });
	expectStatus(r, 200);
	assert.equal(r.json().root, false);
	assert.deepEqual(await balances(), before);
	assert.deepEqual((await call("GET", "/journal-entries")).json().data.map((x: any) => x.id).sort(), [e1.id, e2.id, e3.id].sort());
	assert.deepEqual((await call("GET", `/journal-entries/${e1.id}`)).json().lines.map((l: any) => [l.account_code, l.currency, l.debit_cents]), [["1000", "CAD", 100000], ["3000", "CAD", 0]]);
	assert.deepEqual((await call("GET", "/m/notes/notes")).json(), [{ id: 1, body: "keep" }, { id: 2, body: "about toner" }]);
	const log = (await call("GET", "/root-actions")).json().data;
	assert.deepEqual(log.map((x: any) => [x.action, x.reversed_by]).sort(), [["entry.delete", "tester"], ["line.delete", "tester"], ["line.update", "tester"], ["module.update", "tester"]].sort());

	// A root session that puts things right itself is left normally, and what it did stays.
	await call("POST", "/auth/root", { on: true });
	expectStatus(await call("PATCH", `/journal-entries/${e2.id}/lines/1/root`, { debit_cents: 3000, credit_cents: 0 }), 200);
	expectStatus(await call("POST", "/auth/root", { on: false }), 409);
	expectStatus(await call("PATCH", `/journal-entries/${e2.id}/lines/2/root`, { debit_cents: 0, credit_cents: 3000 }), 200);
	expectStatus(await call("DELETE", "/m/notes/notes/1"), 200);
	expectStatus(await call("POST", "/auth/root", { on: false }), 200);
	assert.equal((await balances())["6100"], 3700);
	assert.deepEqual((await call("GET", "/m/notes/notes")).json().map((n: any) => n.id), [2]);
	// The deleted note can still be put back from the root log.
	await call("POST", "/auth/root", { on: true });
	const noteGone = (await call("GET", "/root-actions")).json().data.find((x: any) => x.action === "module.delete");
	expectStatus(await call("POST", `/root-actions/books/${noteGone.id}/reverse`), 200);
	assert.deepEqual((await call("GET", "/m/notes/notes")).json().map((n: any) => n.id), [1, 2]);
	expectStatus(await call("POST", "/auth/root", { on: false }), 200);

	// Logging out of root mode with the books broken reverses that root session.
	r = await request("POST", "/api/v1/auth/login", { body: { username: "tester", password: "correct horse battery" } });
	const other = `${SESSION_COOKIE}=${sessionFrom(r).value}`;
	expectStatus(await request("POST", "/api/v1/auth/root", { body: { on: true }, cookie: other }), 200);
	expectStatus(await request("DELETE", `/api/v1/journal-entries/${e1.id}/lines/2/root`, { cookie: other }), 200);
	assert.equal((await call("GET", `/journal-entries/${e1.id}`)).json().lines.length, 1);
	expectStatus(await request("POST", "/api/v1/auth/logout", { cookie: other }), 204);
	assert.equal((await call("GET", `/journal-entries/${e1.id}`)).json().lines.length, 2);

	// A root session whose login is gone (it timed out) is reversed when it left the books broken.
	r = await request("POST", "/api/v1/auth/login", { body: { username: "tester", password: "correct horse battery" } });
	const third = `${SESSION_COOKIE}=${sessionFrom(r).value}`;
	await request("POST", "/api/v1/auth/root", { body: { on: true }, cookie: third });
	expectStatus(await request("DELETE", `/api/v1/journal-entries/${e1.id}/lines/1/root`, { cookie: third }), 200);
	await app.main.query(`DELETE FROM sessions WHERE root`);
	const { sweepRootSessions } = await import("../src/root.ts");
	await sweepRootSessions(app);
	assert.equal((await call("GET", `/journal-entries/${e1.id}`)).json().lines.length, 2);
	assert.deepEqual(await balances(), { ...before, "6100": 3700, "1000": before["1000"] - 500 });
});

test("a background from Wallhaven: searched by the server, downloaded once, served by Ledger, each user's own", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call, request, token } = ta;
	const { createServer } = await import("node:http");
	const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
	const asked: string[] = [];
	let base = "";
	const wh = createServer((req, res) => {
		asked.push(req.url ?? "");
		const json = (o: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(o));
		const pic = (id: string, purity = "sfw") => ({ id, purity, resolution: "1920x1080", url: `${base}/w/${id}`, path: `${base}/full/${id}.png`, thumbs: { large: `${base}/th/${id}.jpg`, small: `${base}/th/s-${id}.jpg` } });
		if (req.url?.startsWith("/api/v1/search")) return json({ data: [pic("abc123"), pic("nsfw01", "nsfw"), { ...pic("evil01"), thumbs: { large: "https://elsewhere.example/x.jpg" } }], meta: { current_page: 2, last_page: 9 } });
		if (req.url === "/api/v1/w/abc123") return json({ data: pic("abc123") });
		if (req.url === "/api/v1/w/nsfw01") return json({ data: pic("nsfw01", "nsfw") });
		if (req.url === "/full/abc123.png") return res.writeHead(200, { "Content-Type": "image/png" }).end(png);
		res.writeHead(404).end();
	});
	await new Promise<void>((r) => wh.listen(0, "127.0.0.1", r));
	t.after(() => wh.close());
	base = `http://127.0.0.1:${(wh.address() as any).port}`;
	process.env.LEDGER_WALLHAVEN_URL = base;
	t.after(() => delete process.env.LEDGER_WALLHAVEN_URL);

	// Searching: safe-for-work only is asked for, and anything else that comes back is left out.
	let r = await call("GET", "/wallhaven/search?q=mountains&page=2");
	expectStatus(r, 200);
	assert.deepEqual(r.json(), { data: [{ id: "abc123", thumb: `${base}/th/abc123.jpg`, resolution: "1920x1080", url: `${base}/w/abc123` }], page: 2, last_page: 9 });
	const sent = new URL(asked[0]!, base).searchParams;
	assert.deepEqual([sent.get("q"), sent.get("purity"), sent.get("page"), sent.get("sorting")], ["mountains", "100", "2", "relevance"]);
	expectStatus(await call("GET", "/wallhaven/search?sorting=worst"), 422);

	// Nothing chosen yet.
	assert.equal((await call("GET", "/settings/background")).json().background, null);
	expectStatus(await call("GET", "/settings/background/image"), 404);
	// Choosing one downloads it to the server.
	r = await call("PUT", "/settings/background", { id: "abc123", dim: 60 });
	expectStatus(r, 200);
	const bg = r.json().background;
	assert.deepEqual([bg.id, bg.resolution, bg.dim, bg.url], ["abc123", "1920x1080", 60, `${base}/w/abc123`]);
	r = await call("GET", "/settings/background/image");
	assert.deepEqual([r.status, r.headers["content-type"], r.body.equals(png)], [200, "image/png", true]);
	// Only the veil changes; the picture isn't fetched again.
	const n = asked.length;
	r = await call("PUT", "/settings/background", { dim: 85 });
	assert.deepEqual([r.json().background.dim, r.json().background.version, asked.length], [85, bg.version, n]);
	expectStatus(await call("PUT", "/settings/background", { dim: 150 }), 422);
	expectStatus(await call("PUT", "/settings/background", { id: "../etc" }), 422);
	expectStatus(await call("PUT", "/settings/background", { id: "nsfw01" }), 422);
	expectStatus(await call("PUT", "/settings/background", { id: "gone99" }), 404);

	// Another user has none of it.
	expectStatus(await call("POST", "/users", { username: "dana", password: "correct horse battery 4", role: "viewer" }), 201);
	r = await request("POST", "/api/v1/auth/login", { body: { username: "dana", password: "correct horse battery 4" } });
	const dana = `${SESSION_COOKIE}=${sessionFrom(r).value}`;
	assert.equal((await request("GET", "/api/v1/settings/background", { cookie: dana })).json().background, null);
	expectStatus(await request("GET", "/api/v1/settings/background/image", { cookie: dana }), 404);

	// Removing it.
	expectStatus(await call("DELETE", "/settings/background"), 204);
	assert.equal((await call("GET", "/settings/background")).json().background, null);
	expectStatus(await call("GET", "/settings/background/image"), 404);
	void token;
});

test("tags on entries are shared: a tag one module sets, another module and people see", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "1200", "Receivable", "asset", "CAD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	const acme = (await call("POST", "/entities", { name: "Acme", is_customer: true })).json();
	const paper = (await call("POST", "/entities", { name: "Paper Co", is_vendor: true })).json();
	const inv = (await call("POST", "/journal-entries", entry("2026-03-01", "Invoice 12", dr("1200", 50000), cr("4000", 50000)))).json();
	const other = (await call("POST", "/journal-entries", entry("2026-03-02", "Invoice 13", dr("1200", 7000), cr("4000", 7000)))).json();
	await loadModules(t, app, {
		// "sales" tags its invoices; "collect" is another module that picks the tags up.
		sales: `export default function (ctx) {
			ctx.route("POST", "/tag", (req) => ctx.tags.set(req.body.entry, req.body.tag, { entity_id: req.body.entity_id, note: req.body.note }, req.user));
			ctx.route("POST", "/untag", (req) => ctx.tags.remove(req.body.entry, req.body.tag));
		}`,
		collect: `const heard = [];
		export default function (ctx) {
			ctx.tags.onChange((c) => heard.push([c.action, c.tag, c.entry_id, c.entity_id, c.module_id]));
			ctx.route("GET", "/heard", () => heard);
			ctx.route("GET", "/of/:id", (req) => ctx.tags.of(req.params.id));
			ctx.route("GET", "/entries", async (req) => (await ctx.tags.entries({ tag: req.query.get("tag") || undefined, entity_id: Number(req.query.get("entity")) || undefined })).map((e) => e.id));
			ctx.route("GET", "/standard", () => ctx.tags.standard);
			ctx.route("POST", "/paid/:id", (req) => ctx.tags.set(req.params.id, "paid"));
		}`,
	});
	assert.deepEqual((await call("GET", "/m/collect/standard")).json(), ["paid", "partially_paid", "unpaid", "billed", "overdue", "customer", "vendor", "rate"]);

	// Sales tags the invoice's entry billed, overdue, and to its customer.
	expectStatus(await call("POST", "/m/sales/tag", { entry: inv.id, tag: "billed", note: "Invoice 12" }), 200);
	expectStatus(await call("POST", "/m/sales/tag", { entry: inv.id, tag: "overdue" }), 200);
	let r = await call("POST", "/m/sales/tag", { entry: inv.id, tag: "customer", entity_id: acme.id });
	assert.deepEqual(r.json().map((x: any) => [x.tag, x.entity?.name ?? null, x.module_id, x.set_by, x.note]), [
		["billed", null, "sales", "tester", "Invoice 12"],
		["overdue", null, "sales", "tester", ""],
		["customer", "Acme", "sales", "tester", ""],
	]);
	// Setting it again changes nothing and isn't announced again.
	expectStatus(await call("POST", "/m/sales/tag", { entry: inv.id, tag: "overdue" }), 200);
	// What isn't a tag, or lacks its customer, is refused.
	for (const body of [{ tag: "Paid Up" }, { tag: "customer" }, { tag: "paid", entity_id: acme.id }, { tag: "customer", entity_id: paper.id }, { tag: "vendor", entity_id: 9999 }]) {
		expectStatus(await call("POST", "/m/sales/tag", { entry: inv.id, ...body }), 422);
	}
	expectStatus(await call("POST", "/m/sales/tag", { entry: 9999, tag: "paid" }), 404);

	// The other module sees them, finds entries by tag and by customer, and marks the invoice paid: overdue comes off.
	assert.deepEqual((await call("GET", `/m/collect/of/${inv.id}`)).json().map((x: any) => x.tag), ["billed", "overdue", "customer"]);
	assert.deepEqual((await call("GET", "/m/collect/entries?tag=overdue")).json(), [inv.id]);
	assert.deepEqual((await call("GET", `/m/collect/entries?entity=${acme.id}`)).json(), [inv.id]);
	r = await call("POST", `/m/collect/paid/${inv.id}`);
	assert.deepEqual(r.json().map((x: any) => [x.tag, x.module_id]), [["billed", "sales"], ["customer", "sales"], ["paid", "collect"]]);
	await new Promise((res) => setTimeout(res, 50));
	assert.deepEqual((await call("GET", "/m/collect/heard")).json(), [
		["set", "billed", inv.id, null, "sales"],
		["set", "overdue", inv.id, null, "sales"],
		["set", "customer", inv.id, acme.id, "sales"],
		["set", "paid", inv.id, null, "collect"],
		["removed", "overdue", inv.id, null, "collect"],
	]);

	// A person tags and untags on the entry's page; modules hear that too (module_id null).
	r = await call("POST", `/journal-entries/${other.id}/tags`, { tag: "disputed" });
	expectStatus(r, 200);
	assert.deepEqual(r.json().tags.map((x: any) => [x.tag, x.module_id, x.set_by]), [["disputed", null, "tester"]]);
	r = await call("DELETE", `/journal-entries/${inv.id}/tags/customer?entity_id=${acme.id}`);
	assert.deepEqual(r.json().tags.map((x: any) => x.tag), ["billed", "paid"]);
	await new Promise((res) => setTimeout(res, 50));
	assert.deepEqual((await call("GET", "/m/collect/heard")).json().slice(5), [["set", "disputed", other.id, null, null], ["removed", "customer", inv.id, acme.id, null]]);

	// The journal lists tags, filters by them, and knows which are in use.
	r = await call("GET", "/journal-entries?tag=paid");
	assert.deepEqual(r.json().data.map((e: any) => [e.id, e.tags.map((x: any) => x.tag)]), [[inv.id, ["billed", "paid"]]]);
	assert.deepEqual((await call("GET", "/tags")).json().data.map((x: any) => [x.tag, x.entries]), [["paid", 1], ["partially_paid", 0], ["unpaid", 0], ["billed", 1], ["overdue", 0], ["customer", 0], ["vendor", 0], ["rate", 0], ["disputed", 1]]);
	expectStatus(await call("GET", "/journal-entries?tag=Bad%20Tag"), 422);

	// So do an account's ledger and a reconciliation: each line carries its entry's tags.
	r = await call("GET", "/accounts/1200/ledger");
	assert.deepEqual(r.json().lines.map((l: any) => [l.journal_entry_id, l.tags.map((x: any) => x.tag)]), [[inv.id, ["billed", "paid"]], [other.id, ["disputed"]]]);
	r = await call("POST", "/reconciliations", { account_code: "1200", statement_date: "2026-03-01", statement_balance_cents: 50000 });
	expectStatus(r, 201);
	assert.deepEqual(r.json().lines.map((l: any) => [l.journal_entry_id, l.tags.map((x: any) => x.tag)]), [[inv.id, ["billed", "paid"]]]);
	expectStatus(await call("DELETE", `/reconciliations/${r.json().reconciliation.id}`), 204);

	// Deleting a tagged entry in root mode and reversing it brings its tags back.
	await call("POST", "/auth/root", { on: true });
	r = await call("DELETE", `/journal-entries/${inv.id}/root`);
	expectStatus(r, 200);
	expectStatus(await call("POST", `/root-actions/books/${r.json().id}/reverse`), 200);
	assert.deepEqual((await call("GET", `/journal-entries/${inv.id}`)).json().tags.map((x: any) => [x.tag, x.module_id]), [["billed", "sales"], ["paid", "collect"]]);
	expectStatus(await call("POST", "/auth/root", { on: false }), 200);
});

test("rate tags carry quantity and price for forms; batch tagging; dashboard layouts", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await createAccount(ta, "1200", "Receivable", "asset", "CAD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	const a = (await call("POST", "/journal-entries", entry("2026-04-01", "Consulting", dr("1200", 60000), cr("4000", 60000)))).json();
	const b = (await call("POST", "/journal-entries", entry("2026-04-02", "Consulting", dr("1200", 8000), cr("4000", 8000)))).json();
	const c = (await call("POST", "/journal-entries", entry("2026-04-03", "Fuel", dr("1200", 9000), cr("4000", 9000)))).json();
	await loadModules(t, app, {
		hours: `const heard = [];
		export default function (ctx) {
			ctx.tags.onChange((c) => heard.push([c.action, c.tag, c.entry_id]));
			ctx.route("GET", "/heard", () => heard);
			ctx.route("POST", "/rate/:id", (req) => ctx.tags.setRate(req.params.id, req.body));
			ctx.route("GET", "/rate/:id", (req) => ctx.tags.rate(req.params.id));
			ctx.route("POST", "/item/:id", (req) => ctx.tags.addRate(req.params.id, req.body));
			ctx.route("GET", "/items/:id", (req) => ctx.tags.rates(req.params.id));
			ctx.route("DELETE", "/item/:id/:item", (req) => ctx.tags.removeRate(req.params.id, Number(req.params.item)));
			ctx.route("POST", "/many", (req) => ctx.tags.setMany(req.body.ids, req.body.tag));
			ctx.route("POST", "/unmany", (req) => ctx.tags.removeMany(req.body.ids, req.body.tag));
		}`,
	});

	// A module tags an entry with its rate; another reads it back to fill in a form.
	let r = await call("POST", `/m/hours/rate/${a.id}`, { description: "  Labour ", quantity: "7.5", unit: "Hours", rate_cents: 8000 });
	expectStatus(r, 200);
	const first = r.json();
	assert.deepEqual(first, { id: first.id, description: "Labour", quantity: 7.5, unit: "hours", rate_cents: 8000, amount_cents: 60000 });
	assert.deepEqual((await call("GET", `/m/hours/rate/${b.id}`)).json(), null);
	// Changing an item (by its id) updates it in place, and is announced.
	r = await call("POST", `/m/hours/rate/${a.id}`, { id: first.id, description: "Labour", quantity: 8, unit: "hours", rate_cents: 7500 });
	assert.deepEqual([r.json().id, r.json().amount_cents], [first.id, 60000]);
	// An entry carries several items: description, quantity, rate each.
	r = await call("POST", `/m/hours/item/${a.id}`, { description: "Travel", quantity: 120, unit: "km", rate_cents: 50 });
	expectStatus(r, 200);
	const travel = r.json();
	r = await call("POST", `/journal-entries/${a.id}/tags`, { tag: "rate", description: "Parts, wiring", quantity: 2, rate_cents: 1250 });
	expectStatus(r, 200);
	assert.deepEqual(r.json().tags.filter((x: any) => x.tag === "rate").map((x: any) => [x.description, x.quantity, x.rate_cents]), [["Labour", 8, 7500], ["Travel", 120, 50], ["Parts, wiring", 2, 1250]]);
	assert.equal((await call("GET", `/m/hours/rate/${a.id}`)).json().description, "Labour");
	// One item comes off; the others stay.
	r = await call("DELETE", `/journal-entries/${a.id}/tags/rate?id=${travel.id}`);
	expectStatus(r, 200);
	assert.deepEqual(r.json().tags.filter((x: any) => x.tag === "rate").map((x: any) => x.description), ["Labour", "Parts, wiring"]);
	const parts = r.json().tags.find((x: any) => x.description === "Parts, wiring");
	assert.deepEqual((await call("DELETE", `/m/hours/item/${a.id}/${parts.id}`)).json().map((x: any) => x.description), ["Labour"]);
	assert.deepEqual((await call("GET", `/m/hours/items/${a.id}`)).json().map((x: any) => x.id), [first.id]);
	// An item of another entry can't be changed through this one.
	expectStatus(await call("POST", `/journal-entries/${b.id}/tags`, { tag: "rate", id: first.id, quantity: 1 }), 422);
	expectStatus(await call("POST", `/journal-entries/${b.id}/tags`, { tag: "rate", description: "x".repeat(101), quantity: 1 }), 422);
	expectStatus(await call("POST", `/journal-entries/${b.id}/tags`, { tag: "paid", description: "Labour" }), 422);
	// People set it too: quantity alone is fine; the entry shows the values.
	r = await call("POST", `/journal-entries/${c.id}/tags`, { tag: "rate", quantity: 45.123, unit: "litres" });
	expectStatus(r, 200);
	assert.deepEqual(r.json().tags.map((x: any) => [x.tag, x.quantity, x.unit, x.rate_cents]), [["rate", 45.123, "litres", null]]);
	// Refused: no values, too many decimals, a negative price, values on another tag.
	for (const body of [{ tag: "rate" }, { tag: "rate", quantity: 1.23456 }, { tag: "rate", rate_cents: -1 }, { tag: "paid", quantity: 2 }, { tag: "rate", quantity: 1, unit: "far too long a unit name" }]) {
		expectStatus(await call("POST", `/journal-entries/${b.id}/tags`, body), 422);
	}

	// Batch: tag several entries at once, all or none.
	r = await call("POST", "/journal-entries/tags", { entry_ids: [a.id, b.id, c.id], action: "set", tag: "billed" });
	expectStatus(r, 200);
	assert.deepEqual(r.json(), { entries: 3, changed: 3 });
	r = await call("POST", "/journal-entries/tags", { entry_ids: [a.id, b.id], action: "set", tag: "billed" });
	assert.deepEqual(r.json(), { entries: 2, changed: 0 });
	expectStatus(await call("POST", "/journal-entries/tags", { entry_ids: [a.id, 99999], action: "set", tag: "paid" }), 422);
	assert.deepEqual((await call("GET", `/journal-entries/${a.id}`)).json().tags.map((x: any) => x.tag), ["rate", "billed"]);
	expectStatus(await call("POST", "/journal-entries/tags", { entry_ids: [], action: "set", tag: "paid" }), 422);
	expectStatus(await call("POST", "/journal-entries/tags", { entry_ids: [a.id], action: "flip", tag: "paid" }), 422);
	// Batch rates: the same quantity and price on each.
	r = await call("POST", "/journal-entries/tags", { entry_ids: [b.id], action: "set", tag: "rate", quantity: 1, unit: "hours", rate_cents: 8000 });
	assert.deepEqual(r.json(), { entries: 1, changed: 1 });
	r = await call("POST", "/journal-entries/tags", { entry_ids: [a.id, b.id, c.id], action: "remove", tag: "billed" });
	assert.deepEqual(r.json(), { entries: 3, changed: 3 });
	// Modules batch too.
	assert.deepEqual((await call("POST", "/m/hours/many", { ids: [a.id, c.id], tag: "overdue" })).json(), { entries: 2, changed: 2 });
	assert.deepEqual((await call("POST", "/m/hours/unmany", { ids: [a.id, b.id, c.id], tag: "overdue" })).json(), { entries: 3, changed: 2 });
	await new Promise((res) => setTimeout(res, 50));
	const heard = (await call("GET", "/m/hours/heard")).json();
	assert.deepEqual(heard.slice(0, 4), [["set", "rate", a.id], ["set", "rate", a.id], ["set", "rate", a.id], ["set", "rate", a.id]]);
	assert.deepEqual(heard.filter((h: any) => h[0] === "removed" && h[1] === "rate").length, 2);
	assert.equal(heard.filter((h: any) => h[1] === "billed").length, 6);

	// Dashboard layout: each user's own; empty is the standard one.
	assert.deepEqual((await call("GET", "/settings/dashboard-layout")).json(), { tiles: [] });
	const tiles = [
		{ id: "entries", x: 1, y: 1, w: 12, h: 6, hidden: false },
		{ id: "todos", x: 1, y: 7, w: 4, h: 5, hidden: true },
	];
	r = await call("PUT", "/settings/dashboard-layout", { tiles });
	expectStatus(r, 200);
	assert.deepEqual((await call("GET", "/settings/dashboard-layout")).json(), { tiles });
	for (const bad of [[{ id: "nope", x: 1, y: 1, w: 1, h: 1 }], [{ id: "todos", x: 10, y: 1, w: 6, h: 2 }], [{ id: "todos", x: 1, y: 1, w: 2, h: 0 }], [tiles[0], tiles[0]]]) {
		expectStatus(await call("PUT", "/settings/dashboard-layout", { tiles: bad }), 422);
	}
	expectStatus(await call("PUT", "/settings/dashboard-layout", { tiles: [] }), 200);
	assert.deepEqual((await call("GET", "/settings/dashboard-layout")).json(), { tiles: [] });
});

test("linked entries: an entry shows every entry linked to it, by people, modules, shared records and reversals", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "1200", "Receivable", "asset", "CAD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	const post = async (date: string, what: string, ...lines: any[]) => (await call("POST", "/journal-entries", entry(date, what, ...lines))).json();
	const inv = await post("2026-03-01", "Invoice 12", dr("1200", 50000), cr("4000", 50000));
	const pay = await post("2026-03-10", "Payment", dr("1000", 50000), cr("1200", 50000));
	const fee = await post("2026-03-11", "Bank fee refund", dr("1000", 500), cr("4000", 500));
	const lone = await post("2026-03-12", "Unrelated", dr("1000", 100), cr("4000", 100));
	await loadModules(t, app, {
		sales: `export default function (ctx) {
			ctx.route("POST", "/record", (req) => ctx.ledger.linkJournalEntry(req.body.entry, { ref: "invoice:12", label: "Invoice 12", href: "/apps/sales?invoice=12" }, req.user));
			ctx.route("POST", "/relate", (req) => ctx.ledger.relateEntries(req.body.a, req.body.b, { note: req.body.note }, req.user));
			ctx.route("POST", "/unrelate", async (req) => ({ removed: await ctx.ledger.unrelateEntries(req.body.a, req.body.b) }));
			ctx.route("GET", "/related/:id", (req) => ctx.ledger.relatedEntries(req.params.id));
		}`,
	});
	const shown = (e: any) => e.related.map((r: any) => [r.id, r.direct, r.why.map((w: any) => w.kind)]);
	assert.deepEqual((await call("GET", `/journal-entries/${inv.id}`)).json().related, []);

	// A person links the payment to the invoice: each shows on the other.
	let r = await call("POST", `/journal-entries/${pay.id}/related`, { entry_id: inv.id, note: "payment of invoice 12" });
	expectStatus(r, 200);
	assert.deepEqual(r.json().related.map((x: any) => [x.id, x.entry_date, x.description, x.totals[0].amount_cents, x.direct, x.why[0].kind, x.why[0].note, x.why[0].set_by, x.why[0].module_id]), [
		[inv.id, "2026-03-01", "Invoice 12", 50000, true, "linked", "payment of invoice 12", "tester", null],
	]);
	assert.deepEqual(shown((await call("GET", `/journal-entries/${inv.id}`)).json()), [[pay.id, true, ["linked"]]]);
	// Linking the same pair again, either way round, only changes the note.
	r = await call("POST", `/journal-entries/${inv.id}/related`, { entry_id: pay.id, note: "paid in full" });
	assert.deepEqual(r.json().related.map((x: any) => x.why[0].note), ["paid in full"]);
	// The list of entries doesn't carry them: only one entry fetched does.
	assert.equal((await call("GET", "/journal-entries")).json().data[0].related, undefined);

	// What can't be linked.
	expectStatus(await call("POST", `/journal-entries/${inv.id}/related`, { entry_id: inv.id }), 422);
	expectStatus(await call("POST", `/journal-entries/${inv.id}/related`, { entry_id: 9999 }), 422);
	expectStatus(await call("POST", `/journal-entries/${inv.id}/related`, { entry_id: "x" }), 422);
	expectStatus(await call("POST", `/journal-entries/${inv.id}/related`, { entry_id: pay.id, note: "x".repeat(201) }), 422);
	expectStatus(await call("POST", `/journal-entries/9999/related`, { entry_id: pay.id }), 404);
	expectStatus(await call("DELETE", `/journal-entries/${inv.id}/related/${lone.id}`), 404);

	// A module links the refund to the payment: the invoice sees it through the payment, with its tags.
	expectStatus(await call("POST", `/journal-entries/${fee.id}/tags`, { tag: "paid" }), 200);
	r = await call("POST", "/m/sales/relate", { a: pay.id, b: fee.id, note: "refund" });
	expectStatus(r, 200);
	assert.deepEqual(r.json().map((x: any) => [x.id, x.why[0].kind, x.why[0].module_id]), [[inv.id, "linked", null], [fee.id, "linked", "sales"]]);
	r = await call("GET", `/journal-entries/${inv.id}`);
	assert.deepEqual(r.json().related.map((x: any) => [x.id, x.direct, x.why[0].kind, x.why[0].through, x.tags.map((g: any) => g.tag)]), [
		[pay.id, true, "linked", null, []],
		[fee.id, false, "chain", pay.id, ["paid"]],
	]);

	// Entries of the same module record show with each other, and so does a reversal.
	expectStatus(await call("POST", "/m/sales/record", { entry: inv.id }), 200);
	expectStatus(await call("POST", "/m/sales/record", { entry: lone.id }), 200);
	const rev = (await call("POST", `/journal-entries/${lone.id}/reverse`, {})).json();
	r = await call("GET", `/journal-entries/${lone.id}`);
	assert.deepEqual(r.json().related.map((x: any) => [x.id, x.direct, x.reversed, x.why.map((w: any) => [w.kind, w.label, w.href])]), [
		[inv.id, false, false, [["record", "Invoice 12", "/apps/sales?invoice=12"]]],
		[rev.id, false, true, [["reversed_by", "", ""]]],
	]);
	assert.deepEqual(shown((await call("GET", `/journal-entries/${rev.id}`)).json()), [[lone.id, false, ["reverses"]]]);
	// An entry both linked and on the same record says both.
	assert.deepEqual((await call("GET", `/m/sales/related/${inv.id}`)).json().find((x: any) => x.id === lone.id).why.map((w: any) => w.kind), ["record"]);
	expectStatus(await call("POST", `/journal-entries/${inv.id}/related`, { entry_id: lone.id }), 200);
	assert.deepEqual((await call("GET", `/m/sales/related/${inv.id}`)).json().find((x: any) => x.id === lone.id).why.map((w: any) => w.kind), ["linked", "record"]);

	// Taking a link off, by a module or a person, whoever made it.
	assert.deepEqual((await call("POST", "/m/sales/unrelate", { a: lone.id, b: inv.id })).json(), { removed: true });
	assert.deepEqual((await call("POST", "/m/sales/unrelate", { a: lone.id, b: inv.id })).json(), { removed: false });
	r = await call("DELETE", `/journal-entries/${fee.id}/related/${pay.id}`);
	expectStatus(r, 200);
	assert.deepEqual(r.json().related, []);

	// Deleting a linked entry in root mode takes its links with it; reversing that brings them back.
	await call("POST", "/auth/root", { on: true });
	r = await call("DELETE", `/journal-entries/${pay.id}/root`);
	expectStatus(r, 200);
	assert.deepEqual(shown((await call("GET", `/journal-entries/${inv.id}`)).json()), [[lone.id, false, ["record"]]]);
	expectStatus(await call("POST", `/root-actions/books/${r.json().id}/reverse`), 200);
	assert.deepEqual(shown((await call("GET", `/journal-entries/${inv.id}`)).json()), [[pay.id, true, ["linked"]], [lone.id, false, ["record"]]]);
	expectStatus(await call("POST", "/auth/root", { on: false }), 200);
});

test("editing an entry: every field in one go, each change logged", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	await createAccount(ta, "1000", "Chequing", "asset", "CAD");
	await createAccount(ta, "1100", "USD account", "asset", "USD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	await createAccount(ta, "6200", "Repairs", "expense", "CAD");
	const staples = (await call("POST", "/entities", { name: "Staples", is_vendor: true })).json();
	const depot = (await call("POST", "/entities", { name: "Home Depot", is_vendor: true })).json();
	let r = await call("POST", "/journal-entries", { ...entry("2026-03-02", "Paper", { ...dr("6100", 2500), memo: "ream" }, cr("1000", 2500)), reference: "INV-1", entity_id: staples.id });
	expectStatus(r, 201);
	const id = r.json().id;
	const edit = (body: unknown) => call("PATCH", `/journal-entries/${id}`, body);

	// Everything at once.
	r = await edit({
		entry_date: "2026-03-04",
		description: " Lumber ",
		reference: "INV-2",
		entity_id: depot.id,
		lines: [
			{ line_number: 1, account_code: "6200", memo: "2x4s", debit_cents: 3000, credit_cents: 0 },
			{ line_number: 2, debit_cents: 0, credit_cents: 3000 },
		],
		reason: "wrong receipt",
	});
	expectStatus(r, 200);
	let e = r.json();
	assert.deepEqual([e.entry_date, e.description, e.reference, e.entity.name, e.amended], ["2026-03-04", "Lumber", "INV-2", "Home Depot", true]);
	assert.deepEqual(e.lines.map((l: any) => [l.account_code, l.memo, l.debit_cents, l.credit_cents]), [["6200", "2x4s", 3000, 0], ["1000", "", 0, 3000]]);
	assert.deepEqual(e.edits.map((x: any) => [x.field, x.line_number, x.old_value, x.new_value, x.reason, x.changed_by]), [
		["description", null, "Paper", "Lumber", "wrong receipt", "tester"],
		["reference", null, "INV-1", "INV-2", "wrong receipt", "tester"],
		["entity", null, "Staples", "Home Depot", "wrong receipt", "tester"],
		["memo", 1, "ream", "2x4s", "wrong receipt", "tester"],
	]);
	assert.deepEqual(e.date_changes.map((x: any) => [x.old_date, x.new_date]), [["2026-03-02", "2026-03-04"]]);
	assert.deepEqual(e.moves.map((x: any) => [x.line_number, x.from_code, x.to_code]), [[1, "6100", "6200"]]);
	assert.deepEqual(e.changes.map((x: any) => [x.line_number, x.old_debit_cents + x.old_credit_cents, x.new_debit_cents + x.new_credit_cents]), [[1, 2500, 3000], [2, 2500, 3000]]);
	assert.equal((await call("GET", "/accounts/6200")).json().balance_cents, 3000);

	// What is sent unchanged isn't logged; taking the customer or vendor off is.
	r = await edit({ description: "Lumber", entity_id: null, lines: [{ line_number: 1, account_code: "6200", memo: "2x4s", debit_cents: 3000, credit_cents: 0 }] });
	expectStatus(r, 200);
	e = r.json();
	assert.equal(e.entity, null);
	assert.deepEqual(e.edits.slice(4).map((x: any) => [x.field, x.old_value, x.new_value]), [["entity", "Home Depot", ""]]);
	assert.equal(e.changes.length, 2);

	// Refused, and nothing of the request is kept: nothing changed, out of balance, another currency, no such line, an empty description.
	expectStatus(await edit({ description: "Lumber" }), 422);
	expectStatus(await edit({ description: "Kept?", lines: [{ line_number: 1, debit_cents: 9999, credit_cents: 0 }] }), 422);
	expectStatus(await edit({ lines: [{ line_number: 1, account_code: "1100" }] }), 422);
	expectStatus(await edit({ lines: [{ line_number: 1, account_code: "nope" }] }), 422);
	expectStatus(await edit({ lines: [{ line_number: 3, memo: "x" }] }), 422);
	expectStatus(await edit({ description: "  " }), 422);
	expectStatus(await edit({ entry_date: "2026-02-30" }), 422);
	expectStatus(await edit({ entity_id: 999999 }), 422);
	expectStatus(await edit({ colour: "red" }), 400);
	assert.equal((await call("GET", `/journal-entries/${id}`)).json().description, "Lumber");

	// A line ticked on a reconciliation keeps its amount, its account and the entry's date; the words can still change.
	r = await call("POST", "/reconciliations", { account_code: "1000", statement_date: "2026-03-31", statement_balance_cents: -3000 });
	expectStatus(r, 201);
	const rec = r.json();
	await call("POST", `/reconciliations/${rec.reconciliation.id}/cleared`, { clear: [e.lines[1].id] });
	r = await edit({ entry_date: "2026-03-05" });
	expectStatus(r, 409);
	assert.match(r.json().error.message, /line 2 is ticked on the reconciliation to 2026-03-31; untick it there before changing the entry's date/);
	r = await edit({ lines: [{ line_number: 1, debit_cents: 3100, credit_cents: 0 }, { line_number: 2, debit_cents: 0, credit_cents: 3100 }] });
	expectStatus(r, 409);
	assert.match(r.json().error.message, /before changing its amount/);
	expectStatus(await edit({ description: "Lumber and nails", lines: [{ line_number: 2, memo: "debit card" }, { line_number: 1, account_code: "6100" }] }), 200);
	await call("POST", `/reconciliations/${rec.reconciliation.id}/cleared`, { unclear: [e.lines[1].id] });

	// A reversed entry keeps its amounts and accounts; its words can change.
	expectStatus(await call("POST", `/journal-entries/${id}/reverse`, { entry_date: "2026-03-06" }), 201);
	expectStatus(await edit({ lines: [{ line_number: 1, account_code: "6200" }] }), 409);
	r = await edit({ reference: "void" });
	expectStatus(r, 200);
	assert.equal(r.json().reference, "void");

	// Root mode still deletes an edited entry, and puts it back with its log.
	await call("POST", "/auth/root", { on: true });
	r = await call("DELETE", `/journal-entries/${id}/root`);
	expectStatus(r, 200);
	expectStatus(await call("POST", `/root-actions/books/${r.json().id}/reverse`), 200);
	assert.equal((await call("GET", `/journal-entries/${id}`)).json().edits.length, 8);
	expectStatus(await call("POST", "/auth/root", { on: false }), 200);
});

test("customers' and vendors' own accounts: posted to, paid, read as tags, renamed and moved with the entry", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	await createAccount(ta, "1000", "Bank", "asset", "CAD");
	await createAccount(ta, "1010", "Bank USD", "asset", "USD");
	await createAccount(ta, "4000", "Sales", "revenue", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	expectStatus(await call("POST", "/accounts", { code: "1200", name: "Accounts receivable", type: "asset", currency: "CAD", description: "", kind: "receivable" }), 201);
	expectStatus(await call("POST", "/accounts", { code: "2000", name: "Accounts payable", type: "liability", currency: "CAD", description: "", kind: "payable" }), 201);
	const acme = (await call("POST", "/entities", { name: "Acme", is_customer: true })).json();
	const hydro = (await call("POST", "/entities", { name: "Hydro", is_vendor: true })).json();
	assert.deepEqual(acme.accounts, []);

	// An invoice posted with its customer to accounts receivable lands in the customer's own account.
	let r = await call("POST", "/journal-entries", { ...entry("2026-04-01", "Invoice 1", dr("1200", 50000), cr("4000", 50000)), entity_id: acme.id });
	expectStatus(r, 201);
	const invoice = r.json();
	const acmeCode = `1200-${acme.id}`;
	assert.equal(invoice.lines[0].account_code, acmeCode);
	assert.deepEqual(invoice.tags.map((x: any) => [x.tag, x.entity.name, x.account_code]), [["customer", "Acme", acmeCode]]);
	r = await call("GET", `/accounts/${acmeCode}`);
	assert.deepEqual([r.json().name, r.json().parent_code, r.json().kind, r.json().entity, r.json().balance_cents], ["Acme", "1200", null, { id: acme.id, name: "Acme", role: "customer" }, 50000]);
	assert.equal((await call("GET", "/accounts/1200")).json().total_balance_cents, 50000);
	expectStatus(await call("PATCH", `/accounts/${acmeCode}`, { kind: "receivable" }), 422);

	// A vendor's entry isn't routed into receivables, and a customer's not into payables.
	r = await call("POST", "/journal-entries", { ...entry("2026-04-01", "Odd", dr("1200", 100), cr("4000", 100)), entity_id: hydro.id });
	assert.equal(r.json().lines[0].account_code, "1200");

	// An entry between receivables and the customer's own account is posted as written.
	r = await call("POST", "/journal-entries", { ...entry("2026-04-01", "Deposit applied", dr("1200", 300), cr(acmeCode, 300)), entity_id: acme.id });
	assert.deepEqual(r.json().lines.map((l: any) => l.account_code), ["1200", acmeCode]);
	expectStatus(await call("POST", "/journal-entries", { ...entry("2026-04-01", "And back", dr(acmeCode, 300), cr("1200", 300)), entity_id: acme.id }), 201);

	// Receive payment: the bank is debited, the customer's account credited.
	r = await call("POST", `/entities/${acme.id}/payments`, { role: "customer", account_code: "1000", entry_date: "2026-04-10", amount_cents: 20000, reference: "chq 12" });
	expectStatus(r, 201);
	assert.deepEqual(r.json().lines.map((l: any) => [l.account_code, l.debit_cents, l.credit_cents]), [["1000", 20000, 0], [acmeCode, 0, 20000]]);
	assert.deepEqual([r.json().description, r.json().reference, r.json().entity.name], ["Payment received - Acme", "chq 12", "Acme"]);
	r = await call("GET", `/entities/${acme.id}`);
	assert.deepEqual(r.json().accounts, [{ role: "customer", code: acmeCode, currency: "CAD", owed_cents: 30000 }]);

	// Pay bill: a bill waits in the vendor's account, the payment clears it. A payment in USD makes the USD accounts.
	expectStatus(await call("POST", "/journal-entries", { ...entry("2026-04-02", "Hydro bill", dr("6100", 8000), cr("2000", 8000)), entity_id: hydro.id }), 201);
	r = await call("POST", `/entities/${hydro.id}/payments`, { role: "vendor", account_code: "1000", entry_date: "2026-04-12", amount_cents: 8000 });
	expectStatus(r, 201);
	assert.deepEqual(r.json().lines.map((l: any) => [l.account_code, l.debit_cents, l.credit_cents]), [[`2000-${hydro.id}`, 8000, 0], ["1000", 0, 8000]]);
	r = await call("POST", `/entities/${hydro.id}/payments`, { role: "vendor", account_code: "1010", entry_date: "2026-04-12", amount_cents: 500 });
	expectStatus(r, 201);
	r = await call("GET", "/entities?role=vendor");
	const usd = r.json().data[0].accounts.find((a: any) => a.currency === "USD");
	assert.deepEqual(r.json().data[0].accounts.map((a: any) => [a.currency, a.owed_cents]), [["CAD", 0], ["USD", -500]]);
	r = await call("GET", `/accounts/${usd.code}`);
	assert.equal((await call("GET", `/accounts/${r.json().parent_code}`)).json().kind, "payable");
	// Refused: a customer isn't paid as a vendor, an amount of zero, an account that isn't a bank.
	expectStatus(await call("POST", `/entities/${acme.id}/payments`, { role: "vendor", account_code: "1000", entry_date: "2026-04-12", amount_cents: 100 }), 422);
	expectStatus(await call("POST", `/entities/${hydro.id}/payments`, { role: "vendor", account_code: "1000", entry_date: "2026-04-12", amount_cents: 0 }), 422);
	expectStatus(await call("POST", `/entities/${hydro.id}/payments`, { role: "vendor", account_code: "6100", entry_date: "2026-04-12", amount_cents: 100 }), 422);
	expectStatus(await call("POST", `/entities/999999/payments`, { role: "vendor", account_code: "1000", entry_date: "2026-04-12", amount_cents: 100 }), 404);

	// Tagging an entry "customer" moves its receivable line; no tag is kept apart. Taking it off moves it back.
	r = await call("POST", "/journal-entries", entry("2026-04-03", "Invoice 2", dr("1200", 7000), cr("4000", 7000)));
	const inv2 = r.json();
	r = await call("POST", `/journal-entries/${inv2.id}/tags`, { tag: "customer", entity_id: acme.id });
	expectStatus(r, 200);
	assert.equal(r.json().lines[0].account_code, acmeCode);
	assert.deepEqual(r.json().tags.map((x: any) => [x.id, x.tag, x.account_code]), [[0, "customer", acmeCode]]);
	assert.equal(r.json().moves.length, 1);
	assert.equal(await ta.countRows("journal_entry_tags"), 0);
	r = await call("GET", `/journal-entries?entity_id=${acme.id}`);
	assert.deepEqual(r.json().data.map((e: any) => e.description).sort(), ["And back", "Deposit applied", "Invoice 1", "Invoice 2", "Payment received - Acme"]);
	r = await call("GET", `/journal-entries?tag=customer`);
	assert.equal(r.json().data.length, 5);
	assert.equal((await call("GET", "/tags")).json().data.find((x: any) => x.tag === "customer").entries, 5);
	r = await call("DELETE", `/journal-entries/${inv2.id}/tags/customer?entity_id=${acme.id}`);
	expectStatus(r, 200);
	assert.deepEqual([r.json().lines[0].account_code, r.json().tags], ["1200", []]);
	// An entry with no receivable line keeps the tag itself.
	r = await call("POST", "/journal-entries", entry("2026-04-04", "Cash sale", dr("1000", 900), cr("4000", 900)));
	r = await call("POST", `/journal-entries/${r.json().id}/tags`, { tag: "customer", entity_id: acme.id });
	assert.deepEqual(r.json().tags.map((x: any) => [x.tag, x.account_code]), [["customer", null]]);

	// Changing an entry's customer moves its line to the other customer's account; reversing mirrors it.
	const zed = (await call("POST", "/entities", { name: "Zed", is_customer: true })).json();
	r = await call("PATCH", `/journal-entries/${invoice.id}`, { entity_id: zed.id });
	expectStatus(r, 200);
	assert.equal(r.json().lines[0].account_code, `1200-${zed.id}`);
	r = await call("POST", `/journal-entries/${invoice.id}/reverse`, { entry_date: "2026-04-20" });
	assert.equal(r.json().lines[0].account_code, `1200-${zed.id}`);
	assert.equal((await call("GET", `/entities/${zed.id}`)).json().accounts[0].owed_cents, 0);
	// Tagged another customer afterwards, a reversed entry and its reversal move together.
	r = await call("POST", `/journal-entries/${invoice.id}/tags`, { tag: "customer", entity_id: acme.id });
	assert.equal(r.json().lines[0].account_code, `1200-${zed.id}`); // already Zed's: Acme is kept as a tag
	expectStatus(await call("PATCH", `/journal-entries/${invoice.id}`, { entity_id: null }), 200);
	r = await call("GET", `/journal-entries/${invoice.id}`);
	assert.equal(r.json().lines[0].account_code, "1200");
	assert.equal((await call("GET", `/journal-entries/${r.json().reversed_by_id}`)).json().lines[0].account_code, "1200");

	// The account follows the customer's name; the account is found again whatever its code.
	expectStatus(await call("PATCH", `/entities/${acme.id}`, { name: "Acme Ltd" }), 200);
	assert.equal((await call("GET", `/accounts/${acmeCode}`)).json().name, "Acme Ltd");
	expectStatus(await call("PATCH", `/accounts/${acmeCode}`, { code: "1205" }), 200);
	r = await call("POST", `/entities/${acme.id}/account`, { role: "customer", currency: "CAD" });
	expectStatus(r, 200);
	assert.equal(r.json().code, "1205");
	expectStatus(await call("POST", `/entities/${acme.id}/account`, { role: "vendor", currency: "CAD" }), 422);
});

test("migration 034: customers' and vendors' tagged entries move to their own accounts", async (t) => {
	const adminURL = process.env.TEST_DATABASE_URL;
	if (!adminURL) return t.skip("TEST_DATABASE_URL not set");
	const pg = (await import("pg")).default;
	const admin = new pg.Client({ connectionString: adminURL });
	await admin.connect();
	const dbName = `ledger_test_m34_${process.hrtime.bigint()}`;
	await admin.query(`CREATE DATABASE ${dbName}`);
	const url = new URL(adminURL);
	url.pathname = "/" + dbName;
	const db = new pg.Client({ connectionString: url.toString() });
	await db.connect();
	t.after(async () => {
		await db.end();
		await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
		await admin.end();
	});
	const repo = path.resolve(import.meta.dirname, "..", "..");
	await db.query(await readFile(path.join(repo, "db", "schema.sql"), "utf8"));
	const files = (await readdir(path.join(repo, "db", "migrations"))).filter((n) => /^\d+.*\.sql$/.test(n)).sort();
	for (const f of files.filter((n) => n < "034")) await db.query(await readFile(path.join(repo, "db", "migrations", f), "utf8"));

	// Books as they were: lines in receivables and payables, and tags (or the entry's own customer or vendor) saying whose.
	await db.query(`
		INSERT INTO accounts (code, name, type, currency, kind) VALUES
			('1000', 'Bank', 'asset', 'CAD', NULL), ('1200', 'Accounts receivable', 'asset', 'CAD', 'receivable'),
			('2000', 'Accounts payable', 'liability', 'CAD', 'payable'), ('4000', 'Sales', 'revenue', 'CAD', NULL), ('6100', 'Supplies', 'expense', 'CAD', NULL);
		INSERT INTO entities (name, is_customer, is_vendor) VALUES ('Acme', true, false), ('Hydro', false, true), ('Both', true, true);`);
	const ids = Object.fromEntries((await db.query(`SELECT code, id FROM accounts`)).rows.map((r) => [r.code, r.id]));
	const ent = Object.fromEntries((await db.query(`SELECT name, id FROM entities`)).rows.map((r) => [r.name, r.id]));
	const post = async (description: string, lines: [string, number][], o: { entity?: string; reverses?: string; tags?: [string, string][] } = {}) => {
		await db.query("BEGIN");
		const id = (await db.query(`INSERT INTO journal_entries (entry_date, description, entity_id, reverses_id) VALUES ('2026-01-05', $1, $2, $3) RETURNING id`, [description, o.entity ? ent[o.entity] : null, o.reverses ?? null])).rows[0].id;
		for (const [i, [code, amount]] of lines.entries()) await db.query(`INSERT INTO transactions (journal_entry_id, account_id, currency, line_number, amount) VALUES ($1, $2, 'CAD', $3, $4)`, [id, ids[code], i + 1, amount]);
		for (const [tag, who] of o.tags ?? []) await db.query(`INSERT INTO journal_entry_tags (entry_id, tag, entity_id) VALUES ($1, $2, $3)`, [id, tag, ent[who]]);
		await db.query("COMMIT");
		return id as string;
	};
	const tagged = await post("Invoice, tagged", [["1200", 5000], ["4000", -5000]], { tags: [["customer", "Acme"]] });
	const payment = await post("Payment, tagged", [["1000", 5000], ["1200", -5000]], { tags: [["customer", "Acme"]] });
	const bill = await post("Bill, posted with its vendor", [["6100", 900], ["2000", -900]], { entity: "Hydro" });
	const reversal = await post("Reversal of the bill", [["6100", -900], ["2000", 900]], { reverses: bill });
	const two = await post("Two customers", [["1200", 300], ["4000", -300]], { tags: [["customer", "Acme"], ["customer", "Both"]] });
	const cash = await post("Cash sale, tagged", [["1000", 700], ["4000", -700]], { tags: [["customer", "Acme"], ["paid", ""]].filter((x) => x[1]) as [string, string][] });
	const wrong = await post("A vendor in receivables", [["1200", 100], ["4000", -100]], { entity: "Hydro" });
	const plain = await post("No one's", [["1200", 40], ["4000", -40]]);

	await db.query(await readFile(path.join(repo, "db", "migrations", files.find((n) => n.startsWith("034"))!), "utf8"));

	const line = async (entry: string, n: number) => (await db.query(`SELECT a.code, a.entity_id, a.entity_role, a.name, p.code AS parent FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN accounts p ON p.id = a.parent_id WHERE t.journal_entry_id = $1 AND t.line_number = $2`, [entry, n])).rows[0];
	assert.deepEqual(await line(tagged, 1), { code: `1200-${ent.Acme}`, entity_id: ent.Acme, entity_role: "customer", name: "Acme", parent: "1200" });
	assert.equal((await line(payment, 2)).code, `1200-${ent.Acme}`);
	assert.deepEqual([(await line(bill, 2)).code, (await line(bill, 2)).entity_role, (await line(reversal, 2)).code], [`2000-${ent.Hydro}`, "vendor", `2000-${ent.Hydro}`]);
	assert.deepEqual([(await line(two, 1)).code, (await line(wrong, 1)).code, (await line(plain, 1)).code], ["1200", "1200", "1200"]);
	// Balances: Acme owes nothing (invoice paid), Hydro is owed nothing (bill reversed), the rest stays in 1200.
	const bal = Object.fromEntries((await db.query(`SELECT a.code, COALESCE(sum(t.amount), 0)::int AS b FROM accounts a LEFT JOIN transactions t ON t.account_id = a.id GROUP BY a.code`)).rows.map((r) => [r.code, r.b]));
	assert.deepEqual([bal[`1200-${ent.Acme}`], bal[`2000-${ent.Hydro}`], bal["1200"], bal["2000"]], [0, 0, 440, 0]);
	// The tags the accounts now express are gone; the others stay.
	const tags = (await db.query(`SELECT entry_id, tag FROM journal_entry_tags ORDER BY entry_id, tag, entity_id`)).rows.map((r) => `${r.entry_id}:${r.tag}`);
	assert.deepEqual(tags, [`${two}:customer`, `${two}:customer`, `${cash}:customer`]);
	// Every move is logged on its entry.
	assert.equal(Number((await db.query(`SELECT count(*) AS n FROM transaction_moves WHERE reason LIKE 'Moved to the customer%' AND changed_by IS NULL`)).rows[0].n), 4);
});

test("linked payments: an entry shows its payments, what is left, and is tagged unpaid, partially paid or paid", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { call } = ta;
	await createAccount(ta, "1000", "Bank", "asset", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	expectStatus(await call("POST", "/accounts", { code: "2000", name: "Accounts payable", type: "liability", currency: "CAD", description: "", kind: "payable" }), 201);
	const hydro = (await call("POST", "/entities", { name: "Hydro", is_vendor: true })).json();
	const bill = (await call("POST", "/journal-entries", { ...entry("2026-05-01", "Hydro bill", dr("6100", 10000), cr("2000", 10000)), entity_id: hydro.id })).json();
	const pay = async (cents: number) => (await call("POST", `/entities/${hydro.id}/payments`, { role: "vendor", account_code: "1000", entry_date: "2026-05-10", amount_cents: cents })).json();
	const tagsOf = (e: any) => e.tags.map((x: any) => x.tag).filter((x: string) => x !== "vendor");
	assert.equal(bill.payments, null);

	// A first payment for part of it: neither entry changes, the bill reads partially paid.
	const p1 = await pay(4000);
	let r = await call("POST", `/journal-entries/${bill.id}/related`, { entry_id: p1.id, payment: true, note: "cheque 1" });
	expectStatus(r, 200);
	assert.deepEqual(r.json().lines.map((l: any) => l.account_code), bill.lines.map((l: any) => l.account_code));
	assert.deepEqual([r.json().payments.due_cents, r.json().payments.paid_cents, r.json().payments.left_cents, r.json().payments.status], [10000, 4000, 6000, "partially_paid"]);
	assert.deepEqual(tagsOf(r.json()), ["partially_paid"]);
	assert.deepEqual(r.json().related.map((x: any) => [x.id, x.why[0].kind, x.why[0].amount_cents, x.why[0].note]), [[p1.id, "payment", 4000, "cheque 1"]]);
	r = await call("GET", `/journal-entries/${p1.id}`);
	assert.deepEqual([r.json().related[0].why[0].kind, r.json().payments, r.json().lines[0].account_code], ["pays", null, `2000-${hydro.id}`]);

	// A payment of 9000 of which 6000 goes to this bill: paid, and paid takes the other two off.
	const p2 = await pay(9000);
	r = await call("POST", `/journal-entries/${bill.id}/related`, { entry_id: p2.id, payment: true, amount_cents: 6000 });
	assert.deepEqual([r.json().payments.paid_cents, r.json().payments.left_cents, tagsOf(r.json())], [10000, 0, ["paid"]]);
	// The same pair with only a note keeps it a payment; a plain link takes the payment off.
	r = await call("POST", `/journal-entries/${bill.id}/related`, { entry_id: p2.id, note: "second" });
	assert.equal(r.json().payments.paid_cents, 10000);
	r = await call("POST", `/journal-entries/${bill.id}/related`, { entry_id: p2.id, payment: false });
	assert.deepEqual([r.json().payments.paid_cents, tagsOf(r.json()), r.json().related.length], [4000, ["partially_paid"], 2]);
	// A reversed payment isn't counted; unlinking the last one leaves the bill unpaid.
	expectStatus(await call("POST", `/journal-entries/${p1.id}/reverse`, { entry_date: "2026-05-11" }), 201);
	r = await call("GET", `/journal-entries/${bill.id}`);
	assert.deepEqual([r.json().payments.paid_cents, r.json().payments.payments[0].counted, tagsOf(r.json())], [0, false, ["unpaid"]]);
	r = await call("DELETE", `/journal-entries/${bill.id}/related/${p1.id}`);
	assert.deepEqual([r.json().payments, tagsOf(r.json())], [null, ["unpaid"]]);
	// Tags: each of the three takes the other two off.
	r = await call("POST", `/journal-entries/${bill.id}/tags`, { tag: "paid" });
	assert.deepEqual(tagsOf(r.json()), ["paid"]);
	r = await call("POST", `/journal-entries/${bill.id}/tags`, { tag: "unpaid" });
	assert.deepEqual(tagsOf(r.json()), ["unpaid"]);
	expectStatus(await call("POST", `/journal-entries/${bill.id}/related`, { entry_id: p2.id, amount_cents: 5 }), 422);
	expectStatus(await call("POST", `/journal-entries/${bill.id}/related`, { entry_id: p2.id, payment: true, amount_cents: 0 }), 422);
});

test("a vendor's statement: reconciled against the vendor's own account, lines matched, the rest stays", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	await createAccount(ta, "1000", "Bank", "asset", "CAD");
	await createAccount(ta, "6100", "Supplies", "expense", "CAD");
	expectStatus(await call("POST", "/accounts", { code: "2000", name: "Accounts payable", type: "liability", currency: "CAD", description: "", kind: "payable" }), 201);
	const hydro = (await call("POST", "/entities", { name: "Hydro", is_vendor: true })).json();
	const bill = async (date: string, cents: number) => (await call("POST", "/journal-entries", { ...entry(date, "Bill", dr("6100", cents), cr("2000", cents)), entity_id: hydro.id })).json();
	await bill("2026-06-03", 10000);
	await bill("2026-06-12", 2500);
	const late = await bill("2026-06-28", 700); // not on the vendor's statement yet
	expectStatus(await call("POST", `/entities/${hydro.id}/payments`, { role: "vendor", account_code: "1000", entry_date: "2026-06-20", amount_cents: 10000 }), 201);
	const code = `2000-${hydro.id}`;

	// The module read the statement itself: invoices up, payments down, and one invoice the books don't have.
	const d = await (() =>
		startReconciliation(app, { account_code: code, statement_date: "2026-06-30", statement_balance_cents: 2900, opening_balance_cents: 0,
			lines: [{ date: "2026-06-03", description: "Invoice 1", amount_cents: 10000 }, { date: "2026-06-12", description: "Invoice 2", amount_cents: 2500 }, { date: "2026-06-21", description: "Payment, thank you", amount_cents: -10000 }, { date: "2026-06-25", description: "Invoice 3", amount_cents: 400 }] }, null))();
	assert.deepEqual([d.reconciliation.entity_role, d.reconciliation.account_code, d.reading!.adds_up, d.reading!.matched.length, d.reading!.unmatched], ["vendor", code, true, 3, [3]]);
	assert.deepEqual([d.lines.filter((l) => l.cleared).length, d.lines.length, Number(d.difference_cents)], [3, 4, 400]);
	// Asked again, the one in progress comes back.
	assert.equal((await startReconciliation(app, { account_code: code, statement_date: "2026-07-31", statement_balance_cents: 0 }, null)).reconciliation.id, d.reconciliation.id);

	// Finished with the difference posted: the missing invoice is in the books (against Unreconciled), and the unticked bill stays with the vendor.
	let r = await call("POST", `/reconciliations/${d.reconciliation.id}/finish`, { post_difference: true });
	expectStatus(r, 200);
	assert.equal(r.json().reconciliation.status, "finished");
	r = await call("GET", `/journal-entries/${late.id}`);
	assert.equal(r.json().lines[1].account_code, code);
	assert.equal((await call("GET", `/entities/${hydro.id}`)).json().accounts[0].owed_cents, 3600);
	// An earlier statement after that one: asked about first (409 out_of_order), started once confirmed.
	const may = { account_code: code, statement_date: "2026-05-31", statement_balance_cents: 0, lines: [] };
	await assert.rejects(startReconciliation(app, may, null), (e: unknown) => (e as { status?: number; code?: string }).status === 409 && (e as { code?: string }).code === "out_of_order");
	const early = await startReconciliation(app, { ...may, out_of_order: true }, null);
	assert.deepEqual([early.reconciliation.status, early.reconciliation.statement_date], ["open", "2026-05-31"]);
});

test("DocWiki: documents are copied over HTTPS, trusting DocWiki's own root, and a bad token stops the copies", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	const dw = await fakeDocwiki(t);
	if (!dw) return t.skip("openssl is not installed");
	await mkdir(app.integrations.dir, { mode: 0o700 });
	const by = { source: "user", userId: null };
	const pdf = (s: string) => Buffer.from(`%PDF-1.4\n${s}\n%%EOF\n`);
	const hydro = await addDocument(app, { kind: "receipt", filename: "Hydro March.pdf", data: pdf("hydro") }, by);
	const csv = await addDocument(app, { kind: "statement", filename: "chequing.csv", data: Buffer.from("date,amount\n2026-03-01,4.00\n") }, by);
	const invoice = await addDocument(app, { kind: "invoice", filename: "INV-0031.pdf", data: pdf("invoice 31") }, by);
	const copy = async () => {
		expectStatus(await call("POST", "/integrations/docwiki/copy"), 202);
		await app.docwiki.running;
		return (await call("GET", "/integrations/docwiki")).json();
	};

	let r = await call("GET", "/integrations/docwiki");
	expectStatus(r, 200);
	assert.equal(r.json().config.configured, false);
	assert.equal(r.json().documents.waiting, 3);
	expectStatus(await call("POST", "/integrations/docwiki/copy"), 409);

	// Only https:// addresses, only a root certificate.
	for (const bad of [{ url: "http://dms.lan:8080" }, { url: "dms.lan" }, { ca_pem: "not a cert" }, { kinds: ["photos"] }, { token: "has space" }, { colour: "red" }]) {
		expectStatus(await call("PUT", "/integrations/docwiki", bad), 422);
	}
	r = await call("PUT", "/integrations/docwiki", { url: dw.base + "/api/v1/", token: dw.token, kinds: ["receipt", "statement"] });
	expectStatus(r, 200);
	assert.deepEqual([r.json().config.url, r.json().config.has_token, r.json().config.ca], [dw.base, true, null]);
	assert.equal(JSON.stringify(r.json()).includes(dw.token), false); // the token never leaves the server

	// Without DocWiki's root its certificate is not trusted: said so, and nothing is sent.
	r = await call("POST", "/integrations/docwiki/test");
	expectStatus(r, 502);
	assert.match(r.json().error.message, /certificate not trusted: install DocWiki's root/);
	let info = await copy();
	assert.match(info.last_run.error, /certificate not trusted/);
	assert.equal(dw.requests, 0);

	r = await call("PUT", "/integrations/docwiki", { ca_pem: dw.ca });
	expectStatus(r, 200);
	assert.match(r.json().config.ca.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
	assert.equal(r.json().config.has_token, true);
	r = await call("POST", "/integrations/docwiki/test");
	expectStatus(r, 200);
	assert.deepEqual([r.json().version, r.json().nas_ok], ["0.2.0", true]);

	// Receipts and statements: the PDF is copied, the CSV statement skipped, the invoice left alone.
	info = await copy();
	assert.deepEqual([info.last_run.copied, info.last_run.skipped, info.last_run.error], [1, 1, null]);
	assert.deepEqual(dw.uploads.map((u) => [u.name, u.type, u.data.toString(), u.local_only]), [["Hydro March.pdf", "application/pdf", pdf("hydro").toString(), false]]);
	assert.deepEqual([info.documents.copied, info.documents.skipped, info.documents.waiting], [1, 1, 0]);
	assert.deepEqual(info.documents.problems.map((p: any) => [p.document_id, p.status]), [[Number(csv.id), "skipped"]]);
	const row = (await app.db.query(`SELECT docwiki_id FROM docwiki_copies WHERE document_id = $1`, [hydro.id])).rows[0];
	assert.equal(Number(row.docwiki_id), 101);

	// Nothing is copied twice; a NAS that is away stops the run and the document waits.
	await call("PUT", "/integrations/docwiki", { kinds: ["receipt", "statement", "invoice"], local_only: true });
	dw.failUploads = 503;
	info = await copy();
	assert.match(info.last_run.error, /can't take files right now/);
	assert.equal(info.documents.waiting, 1);
	dw.failUploads = null;
	info = await copy();
	assert.deepEqual([info.last_run.copied, dw.uploads.length, dw.uploads[1]!.local_only, info.documents.waiting], [1, 2, true, 0]);
	assert.equal((await app.db.query(`SELECT count(*)::int AS n FROM docwiki_copies WHERE document_id = $1 AND status = 'copied'`, [invoice.id])).rows[0].n, 1);

	// A file DocWiki already has is a success (Ledger forgot it had copied it).
	await app.db.query(`DELETE FROM docwiki_copies WHERE document_id = $1`, [hydro.id]);
	info = await copy();
	assert.deepEqual([info.last_run.copied, info.last_run.duplicates, dw.uploads.length], [1, 1, 2]);

	// Retry lets skipped ones be tried again.
	r = await call("POST", "/integrations/docwiki/retry");
	expectStatus(r, 200);
	assert.equal(r.json().documents.waiting, 1);

	// A refused token stops automatic copies until a new one is saved.
	await addDocument(app, { kind: "receipt", filename: "fuel.pdf", data: pdf("fuel") }, by);
	dw.token = "dwk_new";
	info = await copy();
	assert.match(info.last_run.error, /refused the token/);
	assert.equal(info.config.auth_failed, true);
	const asked = dw.requests;
	await docwikiSweep(app);
	assert.equal(dw.requests, asked);
	r = await call("PUT", "/integrations/docwiki", { token: "dwk_new" });
	assert.equal(r.json().config.auth_failed, false);
	await docwikiSweep(app);
	assert.deepEqual(dw.uploads.at(-1)!.name, "fuel.pdf");

	// Modules: only one an admin allowed may send a file of its own, and nothing is filed in Ledger.
	await loadModules(t, app, {
		scanner: `export default function (ctx) {
			ctx.route("GET", "/dw", () => ctx.docwiki.status());
			ctx.route("POST", "/dw", (req) => ctx.docwiki.send({ filename: req.body.name, data: Buffer.from(req.body.text), content_type: req.body.type }));
		}`,
	});
	r = await call("GET", "/m/scanner/dw");
	expectStatus(r, 200);
	assert.deepEqual([r.json().configured, r.json().allowed], [true, false]);
	expectStatus(await call("POST", "/m/scanner/dw", { name: "letter.pdf", text: "%PDF-1.4 letter", type: "application/pdf" }), 403);
	r = await call("PUT", "/integrations/docwiki", { allow_modules: ["scanner"] });
	assert.deepEqual([r.json().config.allow_modules, r.json().modules.map((m: any) => m.id)], [["scanner"], ["scanner"]]);
	const docsBefore = await ta.countRows("documents");
	r = await call("POST", "/m/scanner/dw", { name: "letter.pdf", text: "%PDF-1.4 letter", type: "application/pdf" });
	expectStatus(r, 200);
	assert.equal(r.json().url, `${dw.base}/documents/${r.json().id}`);
	assert.deepEqual([dw.uploads.at(-1)!.name, dw.uploads.at(-1)!.local_only, await ta.countRows("documents")], ["letter.pdf", true, docsBefore]);
	expectStatus(await call("POST", "/m/scanner/dw", { name: "notes.csv", text: "a,b", type: "text/csv" }), 422);
	dw.failUploads = 503;
	expectStatus(await call("POST", "/m/scanner/dw", { name: "two.pdf", text: "%PDF-1.4 two", type: "application/pdf" }), 503);
	dw.failUploads = null;

	// A new address forgets the token: it only goes to the server it was saved for.
	r = await call("PUT", "/integrations/docwiki", { url: "https://other.lan" });
	assert.deepEqual([r.json().config.has_token, r.json().config.configured], [false, false]);
});

test("projects: one list for Ledger and its modules (ctx.projects), closed never deleted", async (t) => {
	const ta = await setupTestApp(t);
	if (!ta) return;
	const { app, call } = ta;
	const acme = (await call("POST", "/entities", { name: "Acme", is_customer: true })).json();
	const hydro = (await call("POST", "/entities", { name: "Hydro One", is_vendor: true })).json();
	let r = await call("POST", "/projects", { name: "Website", entity_id: acme.id, code: "J-12" });
	expectStatus(r, 201);
	const web = r.json();
	assert.deepEqual([web.customer, web.status, web.module_id], [{ id: acme.id, name: "Acme" }, "active", ""]);
	expectStatus(await call("POST", "/projects", { name: " website ", entity_id: acme.id }), 409);
	expectStatus(await call("POST", "/projects", { name: "Website" }), 201); // internal: another customer
	expectStatus(await call("POST", "/projects", { name: "Power", entity_id: hydro.id }), 422); // not a customer
	expectStatus(await call("POST", "/projects", { name: "" }), 422);
	expectStatus(await call("POST", "/projects", { name: "X", color: "red" }), 422);
	expectStatus(await call("GET", "/projects/999"), 404);
	await loadModules(t, app, {
		sales: {
			manifest: {},
			code: `export default function (ctx) {
				const heard = [];
				ctx.projects.onChange((c) => heard.push(c.action + ":" + (c.module_id ?? "person")));
				ctx.route("POST", "/run", async () => {
					const acme = await ctx.entities.find("Acme");
					const a = await ctx.projects.ensure("Mobile app", acme.id);
					const b = await ctx.projects.ensure("mobile app", acme.id);
					const found = await ctx.projects.find("WEBSITE", acme.id);
					const internal = await ctx.projects.list({ entity_id: 0 });
					return { same: a.id === b.id, by: a.module_id, found: found?.code, internal: internal.map((p) => p.name) };
				});
				ctx.route("GET", "/heard", async () => heard);
			}`,
		},
	});
	r = await call("POST", "/m/sales/run", {});
	expectStatus(r, 200);
	assert.deepEqual(r.json(), { same: true, by: "sales", found: "J-12", internal: ["Website"] });
	r = await call("PATCH", `/projects/${web.id}`, { status: "closed" });
	assert.equal(r.json().status, "closed");
	assert.deepEqual((await call("GET", `/projects?entity_id=${acme.id}`)).json().data.map((p: { name: string }) => p.name), ["Mobile app"]);
	assert.equal((await call("GET", "/projects?status=all")).json().data.length, 3);
	expectStatus(await call("GET", "/projects?status=gone"), 422);
	await new Promise((res) => setTimeout(res, 50));
	assert.deepEqual((await call("GET", "/m/sales/heard")).json(), ["created:sales", "updated:person"]);
});
