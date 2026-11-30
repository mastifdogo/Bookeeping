// Bills (migration 037): a vendor's invoice as a record of its own, for the
// Bills page and for modules (ctx.bills). A bill is posted as one journal
// entry: its lines (expenses, mostly) debited and the vendor's own account
// under accounts payable credited. The lines live in that entry; the bill
// keeps what the entry has no room for (the vendor's number, due date, the
// document, who made it, whether it is void).
//
// Payments are entries linked to the bill's entry as payments (migration
// 035), so a bill can be paid in parts, by Pay bill here or by linking an
// entry that is already in the books. What is paid and left, and the tags
// unpaid / partially_paid / paid on the entry, come from those links.
//
// While nothing is paid a bill can change: its lines, vendor and date too
// (the entry is edited in place, logged, or reversed and posted again when
// lines are added or taken away or the vendor changes). Voiding reverses its
// entry, and is refused while payments count.

import type { App } from "./app.ts";
import { queryRow, queryRows, withTx, type Queryable } from "./db.ts";
import { dateYear, parseDate, today } from "./date.ts";
import { getDocument, updateDocument } from "./documents.ts";
import { ensureEntityAccount } from "./entity-accounts.ts";
import { ConflictError, NotFoundError, ValidationError } from "./errors.ts";
import { checkLinesPostable, editJournalEntry, insertJournalEntry, jsonFieldNames, lockAccounts, validateEntry } from "./ledger.ts";
import { log } from "./log.ts";
import { MAX_CENTS } from "./money.ts";
import { relateEntries, syncPaidTag, unrelateEntries } from "./related.ts";
import { removeTag, setTag } from "./tags.ts";
import { checkText, trimSpace } from "./text.ts";
import { isCurrency, type Currency, type JournalEntryCreate } from "./types.ts";

export type BillStatus = "open" | "partially_paid" | "paid" | "void";

export interface Bill {
	id: number;
	vendor: { id: number; name: string };
	/** The vendor's own number for it ('' when none). */
	number: string;
	bill_date: string;
	due_date: string | null;
	currency: Currency;
	/** The entry's description. */
	description: string;
	memo: string;
	total_cents: bigint;
	paid_cents: bigint;
	/** Never below zero. */
	left_cents: bigint;
	status: BillStatus;
	/** Past its due date and not paid in full. */
	overdue: boolean;
	entry_id: number | null;
	void_entry_id: number | null;
	voided_at: Date | null;
	voided_by: string | null;
	void_reason: string;
	document_id: number | null;
	document_title: string | null;
	module_id: string | null;
	created_by: string | null;
	created_at: Date;
	updated_at: Date;
}

export interface BillLine {
	line_number: number;
	account_code: string;
	account_name: string;
	/** Debit positive: what the bill is for; a credit (a discount, say) is negative. */
	amount_cents: bigint;
	memo: string;
}

export interface BillPayment {
	entry_id: number;
	entry_date: string;
	description: string;
	/** How much of the payment goes to this bill. */
	amount_cents: bigint;
	/** False when the payment was reversed: it no longer counts. */
	counted: boolean;
	note: string;
}

export interface BillDetail extends Bill {
	lines: BillLine[];
	payments: BillPayment[];
}

export interface BillLineInput {
	account_code: string;
	amount_cents: bigint;
	memo?: string;
}

export interface BillCreate {
	entity_id: number;
	number?: string;
	bill_date: string;
	due_date?: string | null;
	/** Left out: the currency of the first line's account. */
	currency?: string;
	description?: string;
	memo?: string;
	document_id?: number | null;
	lines: BillLineInput[];
}

export interface BillUpdate {
	entity_id?: number;
	number?: string;
	bill_date?: string;
	due_date?: string | null;
	description?: string;
	memo?: string;
	document_id?: number | null;
	lines?: BillLineInput[];
	/** Why it changed (logged with the entry's edit). */
	reason?: string;
}

/** Pay bill (account_code, entry_date, amount_cents), or an entry already in the books (entry_id). */
export interface BillPay {
	account_code?: string;
	entry_date?: string;
	amount_cents?: bigint;
	reference?: string;
	description?: string;
	entry_id?: number;
	note?: string;
}

export interface BillFilter {
	entity_id?: number | null;
	/** open: open or partially paid; also overdue, paid, void. */
	status?: string | null;
	from?: string | null;
	to?: string | null;
	q?: string | null;
	limit?: number;
	offset?: number;
}

export interface BillChange {
	bill_id: number;
	action: "created" | "updated" | "paid" | "payment_removed" | "voided";
	entry_id: number | null;
	module_id: string | null;
}

export type By = { moduleId: string | null; userId: number | null };

export const MAX_BILL_LINES = 100;
export const BILL_STATUSES = ["open", "overdue", "partially_paid", "paid", "void", "all"] as const;

// What a bill's entry is for (its line in the vendor's own account) and what
// its counted payments come to: the same sums as paymentsOf (related.ts).
const SELECT = `
	WITH b AS (
	  SELECT b.*, en.name AS vendor_name, cu.username AS created_by_name, vu.username AS voided_by_name,
	         je.description AS entry_description, d.title AS document_title,
	         (SELECT r.id FROM journal_entries r WHERE r.reverses_id = b.entry_id LIMIT 1) AS reversal_id,
	         coalesce((SELECT -sum(t.amount) FROM transactions t JOIN accounts a ON a.id = t.account_id
	                    WHERE t.journal_entry_id = b.entry_id AND a.entity_id IS NOT NULL), 0)::bigint AS total,
	         coalesce((SELECT sum(coalesce(r.amount,
	                          (SELECT sum(t.amount) FROM transactions t WHERE t.journal_entry_id = p.id AND t.amount > 0 AND t.currency = b.currency)))
	                     FROM journal_entry_relations r
	                     JOIN journal_entries p ON p.id = CASE WHEN r.entry_id = r.payment_of THEN r.related_id ELSE r.entry_id END
	                    WHERE r.payment_of = b.entry_id AND p.reverses_id IS NULL
	                      AND NOT EXISTS (SELECT 1 FROM journal_entries x WHERE x.reverses_id = p.id)), 0)::bigint AS paid
	    FROM bills b
	    JOIN entities en ON en.id = b.entity_id
	    LEFT JOIN journal_entries je ON je.id = b.entry_id
	    LEFT JOIN documents d ON d.id = b.document_id
	    LEFT JOIN users cu ON cu.id = b.created_by
	    LEFT JOIN users vu ON vu.id = b.voided_by
	), s AS (
	  SELECT b.*, CASE WHEN b.voided_at IS NOT NULL OR b.entry_id IS NULL OR b.reversal_id IS NOT NULL THEN 'void'
	                   WHEN b.paid >= b.total AND b.total > 0 THEN 'paid'
	                   WHEN b.paid > 0 THEN 'partially_paid'
	                   ELSE 'open' END AS status
	    FROM b
	)
	SELECT s.*, (s.status IN ('open', 'partially_paid') AND s.due_date IS NOT NULL AND s.due_date < $1::date) AS overdue FROM s`;

interface Row {
	id: bigint;
	entity_id: bigint;
	vendor_name: string;
	number: string;
	bill_date: string;
	due_date: string | null;
	currency: string;
	memo: string;
	document_id: bigint | null;
	document_title: string | null;
	entry_id: bigint | null;
	void_entry_id: bigint | null;
	reversal_id: bigint | null;
	voided_at: Date | null;
	voided_by_name: string | null;
	void_reason: string;
	module_id: string | null;
	created_by_name: string | null;
	created_at: Date;
	updated_at: Date;
	entry_description: string | null;
	total: bigint;
	paid: bigint;
	status: BillStatus;
	overdue: boolean;
}

const num = (v: bigint | null) => (v === null ? null : Number(v));

function toBill(r: Row): Bill {
	return {
		id: Number(r.id),
		vendor: { id: Number(r.entity_id), name: r.vendor_name },
		number: r.number,
		bill_date: r.bill_date,
		due_date: r.due_date,
		currency: r.currency.trim() as Currency,
		description: r.entry_description ?? "",
		memo: r.memo,
		total_cents: r.total,
		paid_cents: r.paid,
		left_cents: r.status === "void" || r.paid >= r.total ? 0n : r.total - r.paid,
		status: r.status,
		overdue: r.overdue,
		entry_id: num(r.entry_id),
		void_entry_id: num(r.void_entry_id ?? r.reversal_id),
		voided_at: r.voided_at,
		voided_by: r.voided_by_name,
		void_reason: r.void_reason,
		document_id: num(r.document_id),
		document_title: r.document_title,
		module_id: r.module_id,
		created_by: r.created_by_name,
		created_at: r.created_at,
		updated_at: r.updated_at,
	};
}

async function loadRow(db: Queryable, id: number): Promise<Row> {
	const r = Number.isSafeInteger(id) && id > 0 ? await queryRow<Row>(db, SELECT + ` WHERE s.id = $2`, [today(), id]) : undefined;
	if (!r) throw new NotFoundError();
	return r;
}

export async function listBills(app: App, f: BillFilter = {}): Promise<Bill[]> {
	const v = new ValidationError();
	const status = f.status ?? "all";
	if (!(BILL_STATUSES as readonly string[]).includes(status)) v.add("status", `must be one of ${BILL_STATUSES.join(", ")}`);
	v.throwIfAny();
	const rows = await queryRows<Row>(
		app.db,
		SELECT +
			` WHERE ($2::bigint IS NULL OR s.entity_id = $2)
			    AND ($3::date IS NULL OR s.bill_date >= $3) AND ($4::date IS NULL OR s.bill_date <= $4)
			    AND ($5::text = 'all' OR ($5 = 'open' AND s.status IN ('open', 'partially_paid'))
			         OR ($5 = 'overdue' AND s.status IN ('open', 'partially_paid') AND s.due_date < $1::date) OR s.status = $5)
			    AND ($6::text IS NULL OR s.number ILIKE '%' || $6 || '%' OR s.vendor_name ILIKE '%' || $6 || '%' OR s.entry_description ILIKE '%' || $6 || '%')
			  ORDER BY s.bill_date DESC, s.id DESC LIMIT $7 OFFSET $8`,
		[
			today(),
			f.entity_id ?? null,
			f.from ?? null,
			f.to ?? null,
			status,
			f.q ? f.q.replace(/[\\%_]/g, (c) => `\\${c}`) : null,
			Math.min(Math.max(Math.trunc(Number(f.limit)) || 200, 1), 1000),
			Math.max(Math.trunc(Number(f.offset)) || 0, 0),
		],
	);
	return rows.map(toBill);
}

export async function getBill(app: App, id: number, db: Queryable = app.db): Promise<BillDetail> {
	const r = await loadRow(db, id);
	const lines =
		r.entry_id === null
			? []
			: await queryRows<{ line_number: number; code: string; name: string; amount: bigint; memo: string }>(
					db,
					`SELECT t.line_number, a.code, a.name, t.amount, t.memo FROM transactions t JOIN accounts a ON a.id = t.account_id
					  WHERE t.journal_entry_id = $1 AND a.entity_id IS NULL ORDER BY t.line_number`,
					[r.entry_id],
				);
	const payments =
		r.entry_id === null
			? []
			: await queryRows<{ id: bigint; entry_date: string; description: string; amount: bigint | null; total: bigint | null; note: string; reversed: boolean }>(
					db,
					`SELECT p.id, p.entry_date, p.description, r.amount, r.note,
					        (SELECT sum(t.amount) FROM transactions t WHERE t.journal_entry_id = p.id AND t.amount > 0 AND t.currency = $2)::bigint AS total,
					        (p.reverses_id IS NOT NULL OR EXISTS (SELECT 1 FROM journal_entries x WHERE x.reverses_id = p.id)) AS reversed
					   FROM journal_entry_relations r
					   JOIN journal_entries p ON p.id = CASE WHEN r.entry_id = r.payment_of THEN r.related_id ELSE r.entry_id END
					  WHERE r.payment_of = $1 ORDER BY p.entry_date, p.id`,
					[r.entry_id, r.currency],
				);
	return {
		...toBill(r),
		lines: lines.map((l) => ({ line_number: l.line_number, account_code: l.code, account_name: l.name, amount_cents: l.amount, memo: l.memo })),
		payments: payments.map((p) => ({ entry_id: Number(p.id), entry_date: p.entry_date, description: p.description, amount_cents: p.amount ?? p.total ?? 0n, counted: !p.reversed, note: p.note })),
	};
}

/** The bill whose entry this is, if any (so the entry page can say so). */
export async function billOfEntry(app: App, entryId: bigint): Promise<number | null> {
	const r = await queryRow<{ id: bigint }>(app.db, `SELECT id FROM bills WHERE entry_id = $1 OR void_entry_id = $1 LIMIT 1`, [entryId]);
	return r ? Number(r.id) : null;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

function checkDate(v: ValidationError, field: string, d: unknown): string | null {
	let ok = false;
	try {
		ok = typeof d === "string" && parseDate(d) === d && dateYear(d) >= 1900 && dateYear(d) <= 9999;
	} catch {
		// not a date
	}
	if (!ok) v.add(field, "must be a date (YYYY-MM-DD)");
	return ok ? (d as string) : null;
}

async function checkVendor(db: Queryable, v: ValidationError, id: unknown): Promise<string | null> {
	const who = Number.isSafeInteger(id) && (id as number) > 0 ? await queryRow<{ name: string; is_vendor: boolean; is_active: boolean }>(db, `SELECT name, is_vendor, is_active FROM entities WHERE id = $1`, [id]) : null;
	if (!who) v.add("entity_id", "there is no such vendor");
	else if (!who.is_vendor) v.add("entity_id", `${who.name} is not a vendor`);
	else if (!who.is_active) v.add("entity_id", `${who.name} is inactive`);
	return who?.name ?? null;
}

async function checkDocument(db: Queryable, v: ValidationError, id: number | null | undefined): Promise<void> {
	if (id === null || id === undefined) return;
	if (!(Number.isSafeInteger(id) && id > 0 && (await queryRow(db, `SELECT 1 FROM documents WHERE id = $1`, [id])))) v.add("document_id", "there is no such document");
}

/** The lines' accounts: postable, nobody's own, all in one currency; returns that currency. */
async function checkLines(db: Queryable, v: ValidationError, lines: unknown, currency: string | undefined): Promise<Currency | null> {
	if (!Array.isArray(lines) || lines.length === 0) {
		v.add("lines", "give at least one line (an account and an amount)");
		return null;
	}
	if (lines.length > MAX_BILL_LINES) {
		v.add("lines", `at most ${MAX_BILL_LINES} lines`);
		return null;
	}
	const codes = lines.map((l: BillLineInput) => (typeof l?.account_code === "string" ? l.account_code : ""));
	const accs = new Map(
		(
			await queryRows<{ code: string; currency: string; is_active: boolean; entity_id: bigint | null; kind: string | null }>(
				db,
				`SELECT code, currency, is_active, entity_id, kind FROM accounts WHERE code = ANY($1)`,
				[codes],
			)
		).map((a) => [a.code, a]),
	);
	let cur: string | null = currency ?? null;
	if (cur !== null && !isCurrency(cur)) {
		v.add("currency", "is not a currency Ledger knows");
		cur = null;
	}
	let total = 0n;
	lines.forEach((l: BillLineInput, i) => {
		const f = `lines[${i}]`;
		const a = accs.get(codes[i]);
		if (!a) v.add(`${f}.account_code`, codes[i] ? `account ${JSON.stringify(codes[i])} does not exist` : "choose an account");
		else if (!a.is_active) v.add(`${f}.account_code`, "that account is inactive");
		else if (a.entity_id !== null || a.kind === "payable") v.add(`${f}.account_code`, "choose what the bill is for (an expense, say), not accounts payable or someone's own account");
		else {
			cur ??= a.currency.trim();
			if (a.currency.trim() !== cur) v.add(`${f}.account_code`, `must be a ${cur} account, like the bill`);
		}
		if (typeof l?.amount_cents !== "bigint" || l.amount_cents === 0n) v.add(`${f}.amount_cents`, "must not be zero");
		else if (l.amount_cents > MAX_CENTS || l.amount_cents < -MAX_CENTS) v.add(`${f}.amount_cents`, "the amount is too large");
		else total += l.amount_cents;
		if (l?.memo !== undefined) checkText(v, `${f}.memo`, String(l.memo), 0, 500);
	});
	if (v.size === 0 && total <= 0n) v.add("lines", "the bill's total must be more than zero");
	if (total > MAX_CENTS) v.add("lines", "the bill's total is too large");
	return cur as Currency | null;
}

function checkHead(v: ValidationError, input: { number?: string; description?: string; memo?: string; due_date?: string | null }) {
	if (input.number !== undefined) checkText(v, "number", trimSpace(String(input.number)), 0, 100);
	if (input.description !== undefined) checkText(v, "description", trimSpace(String(input.description)), 0, 500);
	if (input.memo !== undefined) checkText(v, "memo", String(input.memo), 0, 2000);
	if (input.due_date !== undefined && input.due_date !== null) checkDate(v, "due_date", input.due_date);
}

async function checkNumberFree(db: Queryable, entityId: number, number: string, exceptId: number | null): Promise<void> {
	if (number === "") return;
	const dup = await queryRow<{ id: bigint }>(
		db,
		`SELECT id FROM bills WHERE entity_id = $1 AND lower(number) = lower($2) AND voided_at IS NULL AND ($3::bigint IS NULL OR id <> $3) LIMIT 1`,
		[entityId, number, exceptId],
	);
	if (dup) throw new ConflictError(`this vendor already has a bill numbered ${JSON.stringify(number)} (bill ${dup.id})`);
}

const describe = (description: string | undefined, number: string, vendor: string) =>
	trimSpace(description ?? "") || `Bill${number ? ` ${number}` : ""} - ${vendor}`.slice(0, 500);

/** The bill's entry: its lines debited, the vendor's own account credited with the total. */
async function billEntry(tx: Queryable, b: { entity_id: number; currency: Currency; bill_date: string; number: string; description: string; lines: BillLineInput[] }) {
	const own = await ensureEntityAccount(tx, b.entity_id, "vendor", b.currency);
	const total = b.lines.reduce((t, l) => t + l.amount_cents, 0n);
	const e: JournalEntryCreate = {
		entry_date: b.bill_date,
		description: b.description,
		reference: b.number,
		entity_id: b.entity_id,
		lines: [
			...b.lines.map((l) => ({ account_code: l.account_code, debit_cents: l.amount_cents > 0n ? l.amount_cents : 0n, credit_cents: l.amount_cents < 0n ? -l.amount_cents : 0n, memo: trimSpace(l.memo ?? "") })),
			{ account_code: own.code, debit_cents: 0n, credit_cents: total, memo: "" },
		],
	};
	const v = new ValidationError();
	validateEntry(v, e, jsonFieldNames);
	const accounts = await lockAccounts(tx, e.lines.map((l) => l.account_code));
	if (v.size === 0) checkLinesPostable(v, e, accounts, jsonFieldNames);
	v.throwIfAny();
	return { e, accounts, own };
}

function announce(app: App, change: BillChange): void {
	for (const m of app.modules.modules.values()) {
		if (m.error) continue;
		for (const fn of m.billListeners ?? []) {
			Promise.resolve()
				.then(() => fn(change))
				.catch((err: Error) => log.error("module bill listener failed", { module: m.manifest.id, err: err.message }));
		}
	}
}

const ACTIVE = (r: Row) => {
	if (r.status === "void") throw new ConflictError(`bill ${r.id} is void`);
};

// ---------------------------------------------------------------------------
// Creating, changing, paying and voiding
// ---------------------------------------------------------------------------

export async function createBill(app: App, input: BillCreate, by: By): Promise<BillDetail> {
	const made = await withTx(app.db, {}, (tx) => insertBill(tx, input, by));
	await billCreated(app, made, by);
	return getBill(app, made.bill);
}

/** createBill's work inside a transaction the caller holds; call billCreated after it commits. */
export async function insertBill(tx: Queryable, input: BillCreate, by: By): Promise<{ bill: number; entry: bigint }> {
	const v = new ValidationError();
	const billDate = checkDate(v, "bill_date", input.bill_date);
	checkHead(v, input);
	if (billDate && input.due_date && input.due_date < billDate) v.add("due_date", "must not be before the bill date");
	const number = trimSpace(input.number ?? "");
	const vendor = await checkVendor(tx, v, input.entity_id);
	const currency = await checkLines(tx, v, input.lines, input.currency);
	await checkDocument(tx, v, input.document_id);
	v.throwIfAny();
	await checkNumberFree(tx, input.entity_id, number, null);
	const { e, accounts } = await billEntry(tx, { entity_id: input.entity_id, currency: currency!, bill_date: billDate!, number, description: describe(input.description, number, vendor!), lines: input.lines });
	const entryId = await insertJournalEntry(tx, e, accounts, null, null, by.userId);
	const row = await queryRow<{ id: bigint }>(
		tx,
		`INSERT INTO bills (entity_id, number, bill_date, due_date, currency, memo, document_id, entry_id, module_id, created_by)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
		[input.entity_id, number, billDate, input.due_date ?? null, currency, input.memo ?? "", input.document_id ?? null, entryId, by.moduleId, by.userId],
	);
	return { bill: Number(row!.id), entry: entryId };
}

/**
 * The document attached to a bill is filed as one (kind "bill": the Bills
 * tab under Documents, the bills folder), with the vendor when it has none.
 * Best effort: the bill stands even if the file can't be moved.
 */
export async function fileBillDocument(app: App, billId: number): Promise<void> {
	const b = await queryRow<{ document_id: bigint | null; entity_id: bigint; bill_date: string }>(app.db, `SELECT document_id, entity_id, bill_date FROM bills WHERE id = $1`, [billId]);
	if (!b || b.document_id === null) return;
	try {
		const d = await getDocument(app, Number(b.document_id));
		const change: Record<string, unknown> = {};
		if (d.kind !== "bill") change.kind = "bill";
		if (d.entity_id === null) change.entity_id = Number(b.entity_id);
		if (d.doc_date === null) change.doc_date = b.bill_date;
		if (Object.keys(change).length > 0) await updateDocument(app, d.id, change);
	} catch (err) {
		log.warn("filing a bill's document failed", { bill: billId, err: (err as Error).message });
	}
}

/** After a new bill is committed: its document filed, its entry tagged unpaid, modules told. */
export async function billCreated(app: App, made: { bill: number; entry: bigint }, by: By): Promise<void> {
	await fileBillDocument(app, made.bill);
	await setTag(app, made.entry, { tag: "unpaid" }, by).catch((err: Error) => log.warn("tagging a new bill unpaid failed", { bill: made.bill, err: err.message }));
	announce(app, { bill_id: made.bill, action: "created", entry_id: Number(made.entry), module_id: by.moduleId });
}

export async function updateBill(app: App, id: number, input: BillUpdate, by: By): Promise<BillDetail> {
	const v = new ValidationError();
	checkHead(v, input);
	if (input.bill_date !== undefined) checkDate(v, "bill_date", input.bill_date);
	if (input.reason !== undefined) checkText(v, "reason", trimSpace(String(input.reason)), 0, 500);
	v.throwIfAny();
	const r = await loadRow(app.db, id);
	ACTIVE(r);
	const vendorId = input.entity_id ?? Number(r.entity_id);
	const vendorChanges = vendorId !== Number(r.entity_id);
	const billDate = input.bill_date ?? r.bill_date;
	const due = input.due_date === undefined ? r.due_date : input.due_date;
	if (due !== null && due < billDate) v.add("due_date", "must not be before the bill date");
	// What the books show can only change while nothing is paid.
	if ((input.lines !== undefined || vendorChanges || billDate !== r.bill_date) && r.paid > 0n) {
		throw new ConflictError(`bill ${id} has payments; its lines, vendor and date can't change any more (take the payments off first)`);
	}
	const number = input.number === undefined ? r.number : trimSpace(input.number);
	const cur = await getBill(app, id);
	const vendor = await checkVendor(app.db, v, vendorId);
	const lines = input.lines ?? cur.lines.map((l) => ({ account_code: l.account_code, amount_cents: l.amount_cents, memo: l.memo }));
	const currency = input.lines !== undefined ? await checkLines(app.db, v, input.lines, r.currency.trim()) : (r.currency.trim() as Currency);
	if (input.document_id !== undefined) await checkDocument(app.db, v, input.document_id);
	v.throwIfAny();
	if (number !== r.number || vendorChanges) await checkNumberFree(app.db, vendorId, number, id);
	const reason = trimSpace(input.reason ?? "") || `bill ${id} changed`;
	const description = input.description === undefined ? cur.description : describe(input.description, number, vendor!);
	const sameShape = !vendorChanges && input.lines !== undefined && input.lines.length === cur.lines.length;
	let entryId = r.entry_id!;

	if (input.lines !== undefined && !sameShape) {
		// Lines added or taken away, or another vendor: the entry is reversed and posted again, together.
		entryId = await withTx(app.db, {}, async (tx) => {
			if (!(await queryRow(tx, `SELECT 1 FROM bills WHERE id = $1 AND entry_id = $2 FOR UPDATE`, [id, r.entry_id]))) throw new ConflictError("the bill changed meanwhile; try again");
			const old = await queryRows<{ code: string; amount: bigint; memo: string }>(
				tx,
				`SELECT a.code, t.amount, t.memo FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.journal_entry_id = $1 ORDER BY t.line_number`,
				[r.entry_id],
			);
			const rev: JournalEntryCreate = {
				entry_date: r.bill_date,
				description: `Reversal of entry #${r.entry_id}: bill ${id} changed`,
				reference: r.number,
				lines: old.map((l) => ({ account_code: l.code, debit_cents: l.amount < 0n ? -l.amount : 0n, credit_cents: l.amount > 0n ? l.amount : 0n, memo: l.memo })),
			};
			const revAccounts = await lockAccounts(tx, rev.lines.map((l) => l.account_code));
			await insertJournalEntry(tx, rev, revAccounts, r.entry_id, null, by.userId);
			const { e, accounts } = await billEntry(tx, { entity_id: vendorId, currency: currency!, bill_date: billDate, number, description, lines });
			const next = await insertJournalEntry(tx, e, accounts, null, null, by.userId);
			// The entries a module linked to the bill's old entry follow it.
			await tx.query(`UPDATE journal_entry_links SET entry_id = $2 WHERE entry_id = $1`, [r.entry_id, next]);
			await tx.query(`UPDATE bills SET entry_id = $2, entity_id = $3 WHERE id = $1`, [id, next, vendorId]);
			return next;
		});
		await setTag(app, entryId, { tag: "unpaid" }, by).catch(() => undefined);
		await relateEntries(app, entryId, r.entry_id!, `bill ${id} changed: replaces entry #${r.entry_id}`, by).catch(() => undefined);
	} else {
		// The entry is edited in place (logged with who and why).
		const edit: Parameters<typeof editJournalEntry>[2] = { reason };
		if (billDate !== r.bill_date) edit.entry_date = billDate;
		if (description !== cur.description) edit.description = description;
		if (number !== r.number) edit.reference = number;
		if (vendorChanges) edit.entity_id = vendorId;
		if (sameShape) {
			const own = await queryRow<{ line_number: number }>(
				app.db,
				`SELECT t.line_number FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.journal_entry_id = $1 AND a.entity_id IS NOT NULL LIMIT 1`,
				[r.entry_id],
			);
			const total = input.lines!.reduce((t, l) => t + l.amount_cents, 0n);
			edit.lines = [
				...input.lines!.map((l, i) => ({
					line_number: cur.lines[i].line_number,
					account_code: l.account_code,
					memo: trimSpace(l.memo ?? ""),
					debit_cents: l.amount_cents > 0n ? l.amount_cents : 0n,
					credit_cents: l.amount_cents < 0n ? -l.amount_cents : 0n,
				})),
				...(own ? [{ line_number: own.line_number, debit_cents: 0n, credit_cents: total }] : []),
			];
		}
		if (Object.keys(edit).length > 1) {
			try {
				await editJournalEntry(app, BigInt(entryId), edit, by.userId);
			} catch (err) {
				// Nothing really changed in the entry: only the bill's own fields.
				if (!(err instanceof ValidationError && /nothing was changed/.test(err.message))) throw err;
			}
		}
		if (vendorChanges) await app.db.query(`UPDATE bills SET entity_id = $2 WHERE id = $1`, [id, vendorId]);
	}
	await app.db.query(
		`UPDATE bills SET number = $2, bill_date = $3, due_date = $4, memo = $5, document_id = $6, updated_at = now() WHERE id = $1`,
		[id, number, billDate, due, input.memo ?? r.memo, input.document_id === undefined ? r.document_id : input.document_id],
	);
	if (input.document_id !== undefined) await fileBillDocument(app, id);
	announce(app, { bill_id: id, action: "updated", entry_id: Number(entryId), module_id: by.moduleId });
	return getBill(app, id);
}

/**
 * Pays the bill, in full or in part: with account_code, entry_date and
 * amount_cents a payment entry is posted (the vendor's own account debited,
 * the bank or card credited); with entry_id an entry already in the books is
 * linked as a payment (amount_cents: how much of it, all of it when left
 * out). Either way not more than is left to pay.
 */
export async function payBill(app: App, id: number, input: BillPay, by: By): Promise<BillDetail> {
	const v = new ValidationError();
	const r = await loadRow(app.db, id);
	ACTIVE(r);
	const left = r.paid >= r.total ? 0n : r.total - r.paid;
	if (left === 0n) throw new ConflictError(`bill ${id} is paid`);
	if (input.amount_cents !== undefined && (typeof input.amount_cents !== "bigint" || input.amount_cents <= 0n)) v.add("amount_cents", "must be more than zero");
	else if (input.amount_cents !== undefined && input.amount_cents > left) v.add("amount_cents", `is more than is left to pay (${left})`);
	if (input.note !== undefined) checkText(v, "note", trimSpace(String(input.note)), 0, 200);

	if (input.entry_id !== undefined) {
		if (input.account_code !== undefined || input.entry_date !== undefined) v.add("entry_id", "give an entry already in the books, or an account, date and amount to pay it now; not both");
		const e = Number.isSafeInteger(input.entry_id) && input.entry_id > 0 ? await queryRow<{ id: bigint }>(app.db, `SELECT id FROM journal_entries WHERE id = $1`, [input.entry_id]) : null;
		if (!e) v.add("entry_id", `there is no entry ${input.entry_id}`);
		else if (BigInt(input.entry_id) === r.entry_id) v.add("entry_id", "is the bill's own entry");
		v.throwIfAny();
		if (input.amount_cents === undefined) {
			const t = await queryRow<{ total: bigint | null }>(app.db, `SELECT sum(amount) FILTER (WHERE amount > 0)::bigint AS total FROM transactions WHERE journal_entry_id = $1 AND currency = $2`, [input.entry_id, r.currency]);
			if ((t?.total ?? 0n) > left) {
				v.add("amount_cents", `the entry comes to more than is left to pay (${left}): say how much of it pays this bill`);
				v.throwIfAny();
			}
		}
		await relateEntries(app, r.entry_id!, BigInt(input.entry_id), trimSpace(input.note ?? "") || `payment of bill ${id}`, by, { amount_cents: input.amount_cents ?? null });
		announce(app, { bill_id: id, action: "paid", entry_id: input.entry_id, module_id: by.moduleId });
		return getBill(app, id);
	}

	const date = checkDate(v, "entry_date", input.entry_date);
	if (input.amount_cents === undefined) v.add("amount_cents", "is required");
	if (input.reference !== undefined) checkText(v, "reference", trimSpace(String(input.reference)), 0, 100);
	if (input.description !== undefined) checkText(v, "description", trimSpace(String(input.description)), 0, 500);
	const bank = typeof input.account_code === "string" ? await queryRow<{ currency: string; type: string; is_active: boolean; entity_id: bigint | null }>(app.db, `SELECT currency, type, is_active, entity_id FROM accounts WHERE code = $1`, [input.account_code]) : null;
	if (!bank) v.add("account_code", input.account_code ? `there is no account ${input.account_code}` : "choose the bank or credit card account it was paid from");
	else if (!bank.is_active) v.add("account_code", "that account is inactive");
	else if (bank.entity_id !== null || (bank.type !== "asset" && bank.type !== "liability")) v.add("account_code", "choose a bank or credit card account");
	else if (bank.currency.trim() !== r.currency.trim()) v.add("account_code", `must be a ${r.currency.trim()} account, like the bill`);
	v.throwIfAny();
	const amount = input.amount_cents!;
	const paymentId = await withTx(app.db, {}, async (tx) => {
		// One payment at a time per bill: what is left is read again under the lock.
		await tx.query(`SELECT 1 FROM bills WHERE id = $1 FOR UPDATE`, [id]);
		const now = await loadRow(tx, id);
		ACTIVE(now);
		if (amount > (now.paid >= now.total ? 0n : now.total - now.paid)) throw new ConflictError("the bill was paid meanwhile; look at what is left and try again");
		const own = await ensureEntityAccount(tx, Number(r.entity_id), "vendor", r.currency.trim() as Currency);
		const e: JournalEntryCreate = {
			entry_date: date!,
			description: trimSpace(input.description ?? "") || `Bill payment${r.number ? ` ${r.number}` : ""} - ${r.vendor_name}`.slice(0, 500),
			reference: trimSpace(input.reference ?? ""),
			entity_id: Number(r.entity_id),
			lines: [
				{ account_code: own.code, debit_cents: amount, credit_cents: 0n, memo: "" },
				{ account_code: input.account_code!, debit_cents: 0n, credit_cents: amount, memo: "" },
			],
		};
		validateEntry(v, e, jsonFieldNames);
		const accounts = await lockAccounts(tx, [own.code, input.account_code!]);
		if (v.size === 0) checkLinesPostable(v, e, accounts, jsonFieldNames);
		v.throwIfAny();
		const pid = await insertJournalEntry(tx, e, accounts, null, null, by.userId);
		const [a, b] = pid < r.entry_id! ? [pid, r.entry_id!] : [r.entry_id!, pid];
		await tx.query(
			`INSERT INTO journal_entry_relations (entry_id, related_id, note, module_id, created_by, payment_of, amount) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			[a, b, trimSpace(input.note ?? "") || `payment of bill ${id}`, by.moduleId, by.userId, r.entry_id, amount],
		);
		return pid;
	});
	await syncPaidTag(app, r.entry_id!, by);
	announce(app, { bill_id: id, action: "paid", entry_id: Number(paymentId), module_id: by.moduleId });
	return getBill(app, id);
}

/** Takes a payment off the bill (the payment entry stays in the books; reverse it there if it was a mistake). */
export async function removeBillPayment(app: App, id: number, paymentEntryId: number, by: By): Promise<BillDetail> {
	const r = await loadRow(app.db, id);
	ACTIVE(r);
	const link =
		Number.isSafeInteger(paymentEntryId) && paymentEntryId > 0
			? await queryRow(app.db, `SELECT 1 FROM journal_entry_relations WHERE payment_of = $1 AND (entry_id = $2 OR related_id = $2)`, [r.entry_id, paymentEntryId])
			: null;
	if (!link) throw new NotFoundError();
	await unrelateEntries(app, r.entry_id!, BigInt(paymentEntryId), by);
	announce(app, { bill_id: id, action: "payment_removed", entry_id: paymentEntryId, module_id: by.moduleId });
	return getBill(app, id);
}

/** Voids the bill: its entry is reversed (on entry_date, the bill's date by default). Refused while payments count. */
export async function voidBill(app: App, id: number, input: { reason?: string; entry_date?: string }, by: By): Promise<BillDetail> {
	const v = new ValidationError();
	if (input.reason !== undefined) checkText(v, "reason", trimSpace(String(input.reason)), 0, 500);
	const date = input.entry_date === undefined ? null : checkDate(v, "entry_date", input.entry_date);
	v.throwIfAny();
	const r0 = await loadRow(app.db, id);
	if (r0.voided_at !== null) throw new ConflictError(`bill ${id} is already void`);
	const reversal = await withTx(app.db, {}, async (tx) => {
		await tx.query(`SELECT 1 FROM bills WHERE id = $1 FOR UPDATE`, [id]);
		const r = await loadRow(tx, id);
		if (r.voided_at !== null) throw new ConflictError(`bill ${id} is already void`);
		if (r.paid > 0n) throw new ConflictError(`bill ${id} has payments of ${r.paid} cents; take them off (or reverse them) before voiding it`);
		let revId = r.reversal_id;
		// Reversed already (from the journal): the bill only needs marking void.
		if (revId === null && r.entry_id !== null) {
			const old = await queryRows<{ code: string; amount: bigint; memo: string }>(
				tx,
				`SELECT a.code, t.amount, t.memo FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.journal_entry_id = $1 ORDER BY t.line_number`,
				[r.entry_id],
			);
			const reason = trimSpace(input.reason ?? "");
			const rev: JournalEntryCreate = {
				entry_date: date ?? r.bill_date,
				description: `Void of bill${r.number ? ` ${r.number}` : ""} - ${r.vendor_name}${reason ? `: ${reason}` : ""}`.slice(0, 500),
				reference: r.number,
				lines: old.map((l) => ({ account_code: l.code, debit_cents: l.amount < 0n ? -l.amount : 0n, credit_cents: l.amount > 0n ? l.amount : 0n, memo: l.memo })),
			};
			const accounts = await lockAccounts(tx, rev.lines.map((l) => l.account_code));
			checkLinesPostable(v, rev, accounts, jsonFieldNames);
			v.throwIfAny();
			revId = await insertJournalEntry(tx, rev, accounts, r.entry_id, null, by.userId);
		}
		await tx.query(`UPDATE bills SET voided_at = now(), voided_by = $2, void_reason = $3, void_entry_id = $4, updated_at = now() WHERE id = $1`, [id, by.userId, trimSpace(input.reason ?? ""), revId]);
		return revId;
	});
	if (r0.entry_id !== null) for (const tag of ["unpaid", "overdue"]) await removeTag(app, r0.entry_id, { tag }, by).catch(() => undefined);
	announce(app, { bill_id: id, action: "voided", entry_id: num(reversal), module_id: by.moduleId });
	return getBill(app, id);
}
