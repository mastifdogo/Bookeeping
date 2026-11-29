// Reconciling an account against a statement. The user enters the
// statement's date and ending balance, then ticks the journal lines that
// appear on it. When the cleared lines (plus everything cleared on earlier
// statements) add up to the statement balance, the reconciliation can be
// finished. Amounts use the account's natural sign, like the statement.

import type { App } from "./app.ts";
import { ensureClearingAccount } from "./accounts.ts";
import { ensureEntityAccount } from "./entity-accounts.ts";
import { MAX_CENTS } from "./money.ts";
import { checkText, trimSpace } from "./text.ts";
import { queryRow, queryRows, withTx, type Queryable } from "./db.ts";
import { ConflictError, HttpError, NotFoundError, ValidationError } from "./errors.ts";
import { checkLinesPostable, insertJournalEntry, jsonFieldNames, lockAccounts, validateEntry } from "./ledger.ts";
import { tagsOfEntries, type EntryTag } from "./tags.ts";
import type { AccountType, Currency, JournalEntryCreate } from "./types.ts";
import { moveLines, syncUnreconciledLater, UNRECONCILED_WHERE } from "./unreconciled.ts";

export interface Reconciliation {
	id: number;
	account_code: string;
	account_name: string;
	account_type: AccountType;
	currency: Currency;
	statement_date: string;
	statement_balance_cents: bigint;
	status: "open" | "finished";
	created_by: string | null;
	created_at: Date;
	finished_by: string | null;
	finished_at: Date | null;
	cleared_count: number;
	/** The statement it is checked against (a document), if one is attached. */
	document_id: number | null;
	document_title: string | null;
	document_url: string | null;
	document_type: string | null;
	/**
	 * Set when the account is a customer's or a vendor's own: the statement is
	 * theirs (a vendor's statement of account), and lines not ticked when it is
	 * finished stay in the account instead of moving to Unreconciled.
	 */
	entity_role: "customer" | "vendor" | null;
}

/** One line of a statement as the AI read it; amounts in the account's natural sign. */
export interface StatementLine {
	date: string;
	description: string;
	amount_cents: number;
}

/** What the AI read from the statement and how it lines up with the books. */
export interface StatementReading {
	read_at: string;
	model: string;
	period_start: string | null;
	end_date: string | null;
	opening_balance_cents: number | null;
	closing_balance_cents: number | null;
	/** Whether opening balance plus the lines gives the closing balance (null: a balance wasn't found). */
	adds_up: boolean | null;
	lines: StatementLine[];
	/** Journal lines ticked because a statement line matched: [transaction id, index into lines]. */
	matched: [number, number][];
	/** Indexes of statement lines with no journal line to match. */
	unmatched: number[];
}

export interface ReconciliationLine {
	transaction_id: number;
	journal_entry_id: number;
	entry_date: string;
	description: string;
	reference: string;
	memo: string;
	debit_cents: bigint;
	credit_cents: bigint;
	/** In the account's natural sign. */
	amount_cents: bigint;
	cleared: boolean;
	/** The tags of the line's entry (paid, billed, customer…). */
	tags: EntryTag[];
}

/** How many lines, and how much, on each side of the account. */
export interface SideTotals {
	debit_count: number;
	debit_cents: bigint;
	credit_count: number;
	credit_cents: bigint;
}

export interface ReconciliationDetail {
	reconciliation: Reconciliation;
	/** Cleared on earlier (finished) statements. */
	opening_balance_cents: bigint;
	/** Opening plus the lines cleared on this statement. */
	cleared_balance_cents: bigint;
	/** Statement balance minus cleared balance; 0 means it can be finished. */
	difference_cents: bigint;
	lines: ReconciliationLine[];
	/** Debits and credits of the lines ticked on this statement, and of those not ticked. */
	totals: { cleared: SideTotals; uncleared: SideTotals };
	reading: StatementReading | null;
	/** The account's last finished statement before this one, and how far apart they are. */
	previous_statement_date: string | null;
	gap_days: number | null;
	/** More than a month (and a week) since the last reconciled statement: one may have been skipped. */
	gap_warning: boolean;
}

const SELECT = `
	SELECT r.id, a.code AS account_code, a.name AS account_name, a.type::text AS account_type, a.currency::text AS currency,
	       r.statement_date, r.statement_balance_cents, r.status, cu.username AS created_by, r.created_at,
	       fu.username AS finished_by, r.finished_at, r.account_id, r.document_id, d.title AS document_title, d.content_type AS document_type, a.entity_role,
	       (SELECT count(*) FROM reconciliation_lines l WHERE l.reconciliation_id = r.id) AS cleared_count
	  FROM reconciliations r
	  JOIN accounts a ON a.id = r.account_id
	  LEFT JOIN users cu ON cu.id = r.created_by
	  LEFT JOIN users fu ON fu.id = r.finished_by
	  LEFT JOIN documents d ON d.id = r.document_id`;

type Row = Omit<Reconciliation, "id" | "cleared_count" | "document_id" | "document_url"> & { id: bigint; cleared_count: bigint; account_id: bigint; document_id: bigint | null };

function toRec(r: Row): Reconciliation {
	const { account_id: _, ...rest } = r;
	return { ...rest, id: Number(r.id), cleared_count: Number(r.cleared_count), document_id: r.document_id === null ? null : Number(r.document_id), document_url: r.document_id === null ? null : `/api/v1/documents/${r.document_id}/file` };
}

/**
 * A statement goes with one account: reconciling an account against it
 * records that account on the document, and a statement that already
 * belongs to another account is refused.
 */
async function checkDocument(db: Queryable, id: bigint | null | undefined, accountId: bigint): Promise<void> {
	if (id === null || id === undefined) return;
	const doc = await queryRow<{ account_id: bigint | null; code: string | null; name: string | null }>(
		db,
		`SELECT d.account_id, a.code, a.name FROM documents d LEFT JOIN accounts a ON a.id = d.account_id WHERE d.id = $1`,
		[id],
	);
	const v = new ValidationError();
	if (!doc) v.add("document_id", "no such document");
	else if (doc.account_id !== null && doc.account_id !== accountId) v.add("document_id", `that statement belongs to ${doc.code} ${doc.name}; change its account under Documents if that is wrong`);
	v.throwIfAny();
	if (doc!.account_id === null) await db.query(`UPDATE documents SET account_id = $2, updated_at = now() WHERE id = $1`, [id, accountId]);
}

/** Debit-positive amounts times this give the natural sign. */
const sign = (type: AccountType) => (type === "asset" || type === "expense" ? 1n : -1n);

export async function listReconciliations(app: App, accountCode: string | null, year: number | null = null): Promise<Reconciliation[]> {
	const rows = await queryRows<Row>(
		app.db,
		SELECT +
			` WHERE ($1::text IS NULL OR a.code = $1)
			    AND ($2::int IS NULL OR extract(year FROM r.statement_date) = $2)
			  ORDER BY r.status = 'open' DESC, r.statement_date DESC, r.id DESC LIMIT 2000`,
		[accountCode, year],
	);
	return rows.map(toRec);
}

async function loadRow(db: Queryable, id: bigint, lock = false): Promise<Row> {
	const r = await queryRow<Row>(db, SELECT + ` WHERE r.id = $1` + (lock ? " FOR UPDATE OF r" : ""), [id]);
	if (!r) throw new NotFoundError();
	return r;
}

/** The latest finished statement date for the account (on or before onOrBefore, when given), if any. */
async function lastFinished(db: Queryable, accountId: bigint, exceptId: bigint | null, onOrBefore: string | null = null): Promise<{ id: bigint; statement_date: string } | undefined> {
	return queryRow(
		db,
		`SELECT id, statement_date FROM reconciliations
		  WHERE account_id = $1 AND status = 'finished' AND ($2::bigint IS NULL OR id <> $2) AND ($3::date IS NULL OR statement_date <= $3)
		  ORDER BY statement_date DESC, id DESC LIMIT 1`,
		[accountId, exceptId, onOrBefore],
	);
}

/**
 * A statement dated before the account's last finished one is reconciled
 * only when the person confirmed the date (outOfOrder); otherwise a 409 with
 * the code "out_of_order", so the page can ask "are you sure?" and send it again.
 */
function checkOrder(last: { statement_date: string } | undefined, date: string, outOfOrder: boolean | undefined): void {
	if (last && date < last.statement_date && !outOfOrder) {
		throw new HttpError(409, `the statement date ${date} is before the last reconciled statement (${last.statement_date})`, "out_of_order");
	}
}

export async function getReconciliation(app: App, id: bigint, db: Queryable = app.db): Promise<ReconciliationDetail> {
	const r = await loadRow(db, id);
	const s = sign(r.account_type);
	const opening = await queryRow<{ total: bigint | null }>(
		db,
		`SELECT sum(t.amount)::bigint AS total
		   FROM reconciliation_lines l
		   JOIN reconciliations r ON r.id = l.reconciliation_id
		   JOIN transactions t ON t.id = l.transaction_id
		  WHERE r.account_id = $1 AND r.status = 'finished' AND r.id <> $2 AND r.statement_date <= $3`,
		[r.account_id, id, r.statement_date],
	);
	// Lines on or before the statement date not cleared on another statement,
	// plus any cleared on this one.
	const lines = await queryRows<{ transaction_id: bigint; journal_entry_id: bigint; entry_date: string; description: string; reference: string; memo: string; amount: bigint; cleared: boolean }>(
		db,
		`SELECT t.id AS transaction_id, t.journal_entry_id, je.entry_date, je.description, je.reference, t.memo, t.amount,
		        l.reconciliation_id IS NOT NULL AS cleared
		   FROM transactions t
		   JOIN journal_entries je ON je.id = t.journal_entry_id
		   LEFT JOIN reconciliation_lines l ON l.transaction_id = t.id
		  WHERE t.account_id = $1
		    AND (l.reconciliation_id = $2 OR (l.reconciliation_id IS NULL AND je.entry_date <= $3))
		  ORDER BY je.entry_date, t.journal_entry_id, t.line_number`,
		[r.account_id, id, r.statement_date],
	);
	const tags = await tagsOfEntries(db, [...new Set(lines.map((l) => l.journal_entry_id))]);
	const openingCents = s * (opening?.total ?? 0n);
	let cleared = openingCents;
	const out: ReconciliationLine[] = lines.map((l) => {
		const amount = s * l.amount;
		if (l.cleared) cleared += amount;
		return {
			transaction_id: Number(l.transaction_id),
			journal_entry_id: Number(l.journal_entry_id),
			entry_date: l.entry_date,
			description: l.description,
			reference: l.reference,
			memo: l.memo,
			debit_cents: l.amount > 0n ? l.amount : 0n,
			credit_cents: l.amount < 0n ? -l.amount : 0n,
			amount_cents: amount,
			cleared: l.cleared,
			tags: tags.get(Number(l.journal_entry_id)) ?? [],
		};
	});
	const prev = await queryRow<{ date: string; days: number; late: boolean }>(
		db,
		`SELECT p.statement_date AS date, ($2::date - p.statement_date)::int AS days, (p.statement_date + interval '1 month 7 days')::date < $2::date AS late
		   FROM reconciliations p
		  WHERE p.account_id = $1 AND p.status = 'finished' AND p.id <> $3 AND p.statement_date <= $2
		  ORDER BY p.statement_date DESC, p.id DESC LIMIT 1`,
		[r.account_id, r.statement_date, id],
	);
	const side = (ls: ReconciliationLine[]): SideTotals => ({
		debit_count: ls.filter((l) => l.debit_cents > 0n).length,
		debit_cents: ls.reduce((t, l) => t + l.debit_cents, 0n),
		credit_count: ls.filter((l) => l.credit_cents > 0n).length,
		credit_cents: ls.reduce((t, l) => t + l.credit_cents, 0n),
	});
	return {
		reconciliation: toRec(r),
		opening_balance_cents: openingCents,
		cleared_balance_cents: cleared,
		difference_cents: r.statement_balance_cents - cleared,
		lines: out,
		totals: { cleared: side(out.filter((l) => l.cleared)), uncleared: side(out.filter((l) => !l.cleared)) },
		reading: (await queryRow<{ reading: StatementReading | null }>(db, `SELECT reading FROM reconciliations WHERE id = $1`, [id]))?.reading ?? null,
		previous_statement_date: prev?.date ?? null,
		gap_days: prev?.days ?? null,
		gap_warning: prev?.late === true,
	};
}

export async function createReconciliation(
	app: App,
	input: { account_code: string; statement_date: string; statement_balance_cents: bigint | undefined; document_id?: bigint | null; out_of_order?: boolean },
	userId: number | null,
): Promise<ReconciliationDetail> {
	const v = new ValidationError();
	if (!input.account_code) v.add("account_code", "is required");
	if (!input.statement_date) v.add("statement_date", "is required");
	if (input.statement_balance_cents === undefined) v.add("statement_balance_cents", "is required");
	v.throwIfAny();
	return withTx(app.db, {}, async (tx) => {
		const acc = await queryRow<{ id: bigint }>(tx, `SELECT id FROM accounts WHERE code = $1 FOR UPDATE`, [input.account_code]);
		if (!acc) {
			v.add("account_code", `account ${JSON.stringify(input.account_code)} does not exist`);
			v.throwIfAny();
		}
		const open = await queryRow(tx, `SELECT 1 FROM reconciliations WHERE account_id = $1 AND status = 'open'`, [acc!.id]);
		if (open) throw new ConflictError("this account already has a reconciliation in progress; finish or delete it first");
		checkOrder(await lastFinished(tx, acc!.id, null), input.statement_date, input.out_of_order);
		await checkDocument(tx, input.document_id, acc!.id);
		const row = await queryRow<{ id: bigint }>(
			tx,
			`INSERT INTO reconciliations (account_id, statement_date, statement_balance_cents, created_by, document_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
			[acc!.id, input.statement_date, input.statement_balance_cents, userId, input.document_id ?? null],
		);
		return getReconciliation(app, row!.id, tx);
	});
}

async function openForUpdate(tx: Queryable, id: bigint): Promise<Row> {
	const r = await loadRow(tx, id, true);
	if (r.status !== "open") throw new ConflictError("this reconciliation is finished; undo it to make changes");
	return r;
}

export async function updateReconciliation(app: App, id: bigint, input: { statement_date?: string; statement_balance_cents?: bigint; document_id?: bigint | null; out_of_order?: boolean }): Promise<ReconciliationDetail> {
	return withTx(app.db, {}, async (tx) => {
		const r = await openForUpdate(tx, id);
		if (input.statement_date !== undefined) {
			if (input.statement_date !== r.statement_date) checkOrder(await lastFinished(tx, r.account_id, id), input.statement_date, input.out_of_order);
			const v = new ValidationError();
			const later = await queryRow<{ n: bigint }>(
				tx,
				`SELECT count(*) AS n FROM reconciliation_lines l JOIN transactions t ON t.id = l.transaction_id
				   JOIN journal_entries je ON je.id = t.journal_entry_id
				  WHERE l.reconciliation_id = $1 AND je.entry_date > $2`,
				[id, input.statement_date],
			);
			if (later && later.n > 0n) v.add("statement_date", `${later.n} cleared line(s) are dated after it; untick them first`);
			v.throwIfAny();
		}
		await tx.query(
			`UPDATE reconciliations SET statement_date = COALESCE($2, statement_date), statement_balance_cents = COALESCE($3, statement_balance_cents) WHERE id = $1`,
			[id, input.statement_date ?? null, input.statement_balance_cents ?? null],
		);
		if (input.document_id !== undefined) {
			await checkDocument(tx, input.document_id, r.account_id);
			// Another statement: what was read from the old one no longer applies.
			await tx.query(`UPDATE reconciliations SET document_id = $2, reading = CASE WHEN document_id IS DISTINCT FROM $2 THEN NULL ELSE reading END WHERE id = $1`, [id, input.document_id]);
		}
		return getReconciliation(app, id, tx);
	});
}

/** Ticks (clear) or unticks (unclear) lines. */
export async function changeCleared(app: App, id: bigint, change: { clear: bigint[]; unclear: bigint[] }): Promise<ReconciliationDetail> {
	if (change.clear.length + change.unclear.length > 5000) {
		const v = new ValidationError();
		v.add("clear", "at most 5000 lines per request");
		v.throwIfAny();
	}
	return withTx(app.db, {}, async (tx) => {
		const r = await openForUpdate(tx, id);
		if (change.unclear.length) {
			await tx.query(`DELETE FROM reconciliation_lines WHERE reconciliation_id = $1 AND transaction_id = ANY($2::bigint[])`, [id, change.unclear]);
		}
		if (change.clear.length) {
			const ok = await queryRows<{ id: bigint }>(
				tx,
				`SELECT t.id FROM transactions t JOIN journal_entries je ON je.id = t.journal_entry_id
				  WHERE t.id = ANY($1::bigint[]) AND t.account_id = $2 AND je.entry_date <= $3`,
				[change.clear, r.account_id, r.statement_date],
			);
			const okIds = new Set(ok.map((x) => x.id));
			const bad = change.clear.filter((x) => !okIds.has(x));
			if (bad.length) {
				const v = new ValidationError();
				v.add("clear", `line(s) ${bad.slice(0, 5).join(", ")} are not in this account on or before the statement date`);
				v.throwIfAny();
			}
			await tx.query(
				`INSERT INTO reconciliation_lines (reconciliation_id, transaction_id)
				 SELECT $1, x FROM unnest($2::bigint[]) AS x
				 ON CONFLICT DO NOTHING`,
				[id, change.clear],
			);
			// Lines already cleared on another statement were skipped above.
			const mine = await queryRow<{ n: bigint }>(
				tx,
				`SELECT count(*) AS n FROM reconciliation_lines WHERE reconciliation_id = $1 AND transaction_id = ANY($2::bigint[])`,
				[id, change.clear],
			);
			if ((mine?.n ?? 0n) < BigInt(new Set(change.clear.map(String)).size)) throw new ConflictError("some lines are already cleared on another statement");
		}
		return getReconciliation(app, id, tx);
	});
}

/** Ledger's own clearing account for what a reconciliation couldn't match, one per currency. */
export function unreconciledAccount(app: App, currency: Currency) {
	return ensureClearingAccount(app, "ledger", "Ledger", {
		key: "unreconciled",
		name: currency === "CAD" ? "Unreconciled" : `Unreconciled ${currency}`,
		currency,
		type: "asset",
		description:
			"What a reconciliation finished with a difference posted here: statement lines not in the books, or the gap between the statement and the books. Move each amount to the right account, so this returns to zero.",
	});
}

/**
 * Finishes a reconciliation. With a difference left, it is refused unless
 * postDifference is set: then the difference is posted between the account
 * and the Unreconciled clearing account and ticked, so the account matches
 * the statement. When the AI's statement lines that aren't in the books add
 * up to exactly the difference, each gets its own entry (its date and
 * description); otherwise one entry for the whole difference.
 *
 * The account's lines up to the statement date that weren't ticked then move
 * to Unreconciled (the line itself changes account, logged), each with a
 * dashboard to-do, until a person moves it on. Lines of reversed entries and
 * of reversals stay where they are (the pair must keep mirroring each other).
 *
 * With bill set (a credit card or other liability account), a bill for the
 * card's balance is posted in the same transaction, to be paid later with Pay
 * bill: the account is debited and the vendor's (the card issuer's) own
 * account under accounts payable credited.
 */
export async function finishReconciliation(app: App, id: bigint, userId: number | null, opts: { postDifference?: boolean; bill?: ReconciliationBill } = {}): Promise<ReconciliationDetail & { bill_entry_id?: number }> {
	const pre = await loadRow(app.db, id);
	const clearing = await unreconciledAccount(app, pre.currency);
	const done = await withTx(app.db, {}, async (tx) => {
		const r = await openForUpdate(tx, id);
		const d = await getReconciliation(app, id, tx);
		if (d.difference_cents !== 0n) {
			if (!opts.postDifference) {
				throw new ConflictError(`the cleared balance is ${d.difference_cents > 0n ? "below" : "above"} the statement balance; the difference must be 0.00 to finish, or post it to Unreconciled`);
			}
			await postDifference(tx, r, d, clearing.code, userId);
			const after = await getReconciliation(app, id, tx);
			if (after.difference_cents !== 0n) throw new Error(`posting the difference left ${after.difference_cents}`);
		}
		const unticked = d.lines.filter((l) => !l.cleared).map((l) => BigInt(l.transaction_id));
		// A customer's or vendor's own account keeps what their statement doesn't show: it is still owed, or theirs to explain.
		if (unticked.length > 0 && r.entity_role === null) {
			const movable = await queryRows<{ id: bigint }>(
				tx,
				`SELECT t.id FROM transactions t JOIN journal_entries je ON je.id = t.journal_entry_id
				  WHERE t.id = ANY($1::bigint[]) AND t.account_id = $2 AND je.reverses_id IS NULL
				    AND NOT EXISTS (SELECT 1 FROM journal_entries x WHERE x.reverses_id = je.id)
				    AND NOT EXISTS (SELECT 1 FROM reconciliation_lines l WHERE l.transaction_id = t.id)`,
				[unticked, r.account_id],
			);
			const to = await queryRow<{ id: bigint }>(tx, `SELECT id FROM accounts WHERE code = $1`, [clearing.code]);
			await moveLines(tx, movable.map((m) => m.id), to!.id, userId, `not ticked on the statement to ${r.statement_date}`, BigInt(r.id));
		}
		await tx.query(`UPDATE reconciliations SET status = 'finished', finished_at = now(), finished_by = $2 WHERE id = $1`, [id, userId]);
		const billId = opts.bill ? await postBill(tx, r, opts.bill, userId) : null;
		const out = await getReconciliation(app, id, tx);
		return billId === null ? out : { ...out, bill_entry_id: Number(billId) };
	});
	await syncUnreconciledLater(app);
	return done;
}

/** A bill for a card's statement balance, made when its reconciliation is finished. */
export interface ReconciliationBill {
	/** The vendor it is owed to (the card issuer). */
	entity_id: number;
	/** After the statement date: the payment is on the next statement. */
	entry_date: string;
	/** Positive: what is owed. */
	amount_cents: bigint;
	description?: string;
	reference?: string;
}

async function postBill(tx: Queryable, r: Row, b: ReconciliationBill, userId: number | null): Promise<bigint> {
	const v = new ValidationError();
	if (r.account_type !== "liability" || r.entity_role !== null) v.add("bill", "a bill can only be made when reconciling a credit card or other liability account");
	if (!b.entry_date) v.add("bill.entry_date", "is required");
	else if (b.entry_date <= r.statement_date) v.add("bill.entry_date", `must be after the statement date (${r.statement_date}): the payment is on the next statement`);
	if (typeof b.amount_cents !== "bigint" || b.amount_cents <= 0n) v.add("bill.amount_cents", "must be more than zero");
	else if (b.amount_cents > MAX_CENTS) v.add("bill.amount_cents", "the amount is too large");
	if (b.description !== undefined) checkText(v, "bill.description", b.description, 0, 500);
	if (b.reference !== undefined) checkText(v, "bill.reference", b.reference, 0, 100);
	const who = Number.isSafeInteger(b.entity_id) && b.entity_id > 0 ? await queryRow<{ name: string; is_vendor: boolean; is_active: boolean }>(tx, `SELECT name, is_vendor, is_active FROM entities WHERE id = $1`, [b.entity_id]) : null;
	if (!who) v.add("bill.entity_id", "there is no such vendor");
	else if (!who.is_vendor) v.add("bill.entity_id", `${who.name} is not a vendor`);
	else if (!who.is_active) v.add("bill.entity_id", `${who.name} is inactive`);
	v.throwIfAny();
	const own = await ensureEntityAccount(tx, b.entity_id, "vendor", r.currency);
	const label = new Date(`${r.statement_date}T00:00:00Z`).toLocaleDateString("en-CA", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
	const e: JournalEntryCreate = {
		entry_date: b.entry_date,
		description: trimSpace(b.description ?? "") || `${r.account_name} statement of ${label} - ${who!.name}`.slice(0, 500),
		reference: trimSpace(b.reference ?? ""),
		entity_id: b.entity_id,
		lines: [
			{ account_code: r.account_code, debit_cents: b.amount_cents, credit_cents: 0n, memo: "" },
			{ account_code: own.code, debit_cents: 0n, credit_cents: b.amount_cents, memo: "" },
		],
	};
	validateEntry(v, e, jsonFieldNames);
	const accounts = await lockAccounts(tx, [r.account_code, own.code]);
	if (v.size === 0) checkLinesPostable(v, e, accounts, jsonFieldNames);
	v.throwIfAny();
	return insertJournalEntry(tx, e, accounts, null, null, userId);
}

async function postDifference(tx: Queryable, r: Row, d: ReconciliationDetail, clearingCode: string, userId: number | null): Promise<void> {
	const s = sign(r.account_type);
	const last = await lastFinished(tx, r.account_id, r.id, r.statement_date);
	const dateOf = (iso: string) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) && iso <= r.statement_date && (!last || iso >= last.statement_date) ? iso : r.statement_date);
	const missing = d.reading ? d.reading.unmatched.map((i) => d.reading!.lines[i]).filter((l): l is StatementLine => !!l && Number.isSafeInteger(l.amount_cents) && l.amount_cents !== 0) : [];
	const missingTotal = missing.reduce((t, l) => t + BigInt(l.amount_cents), 0n);
	const label = new Date(`${r.statement_date}T00:00:00Z`).toLocaleDateString("en-CA", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
	const posts: { date: string; description: string; natural: bigint }[] =
		missing.length > 0 && missingTotal === d.difference_cents
			? missing.map((l) => ({ date: dateOf(l.date), description: `Not in the books: ${l.description}`.slice(0, 500), natural: BigInt(l.amount_cents) }))
			: [{ date: r.statement_date, description: `Reconciliation difference, ${r.account_code} statement of ${label}`, natural: d.difference_cents }];
	const accounts = await lockAccounts(tx, [r.account_code, clearingCode]);
	for (const p of posts) {
		const amount = s * p.natural; // debit-positive, on the reconciled account
		const e: JournalEntryCreate = {
			entry_date: p.date,
			description: p.description,
			reference: `reconcile-${r.id}`,
			lines: [
				{ account_code: r.account_code, debit_cents: amount > 0n ? amount : 0n, credit_cents: amount < 0n ? -amount : 0n, memo: "" },
				{ account_code: clearingCode, debit_cents: amount < 0n ? -amount : 0n, credit_cents: amount > 0n ? amount : 0n, memo: "To be moved to the right account" },
			],
		};
		const v = new ValidationError();
		validateEntry(v, e, jsonFieldNames);
		if (v.size === 0) checkLinesPostable(v, e, accounts, jsonFieldNames);
		v.throwIfAny();
		const entryId = await insertJournalEntry(tx, e, accounts, null, null, userId);
		await tx.query(
			`INSERT INTO reconciliation_lines (reconciliation_id, transaction_id)
			 SELECT $1, t.id FROM transactions t WHERE t.journal_entry_id = $2 AND t.account_id = $3`,
			[r.id, entryId, r.account_id],
		);
	}
}

/**
 * Reopens a finished reconciliation for changes: the account's latest
 * statement, or the one finished last (a statement reconciled out of order).
 */
export async function undoReconciliation(app: App, id: bigint, userId: number | null = null): Promise<ReconciliationDetail> {
	const done = await withTx(app.db, {}, async (tx) => {
		const r = await loadRow(tx, id, true);
		if (r.status !== "finished") throw new ConflictError("this reconciliation is not finished");
		await tx.query(`SELECT id FROM accounts WHERE id = $1 FOR UPDATE`, [r.account_id]);
		const last = await lastFinished(tx, r.account_id, null);
		const latest = await queryRow<{ id: bigint }>(
			tx,
			`SELECT id FROM reconciliations WHERE account_id = $1 AND status = 'finished' ORDER BY finished_at DESC NULLS LAST, id DESC LIMIT 1`,
			[r.account_id],
		);
		if ((!last || last.id !== r.id) && latest?.id !== r.id) throw new ConflictError("only the most recent reconciliation of an account (or the one finished last) can be undone");
		const open = await queryRow(tx, `SELECT 1 FROM reconciliations WHERE account_id = $1 AND status = 'open'`, [r.account_id]);
		if (open) throw new ConflictError("this account has a reconciliation in progress; finish or delete it first");
		await tx.query(`UPDATE reconciliations SET status = 'open', finished_at = NULL, finished_by = NULL WHERE id = $1`, [id]);
		// Lines it moved to Unreconciled that are still there come back to the account.
		const back = await queryRows<{ id: bigint; from_id: bigint }>(
			tx,
			`SELECT t.id, m.old_account_id AS from_id
			   FROM transaction_moves m
			   JOIN transactions t ON t.id = m.transaction_id
			   JOIN accounts a ON a.id = t.account_id
			  WHERE m.reconciliation_id = $1 AND ${UNRECONCILED_WHERE} AND t.account_id = m.new_account_id
			    AND m.id = (SELECT max(m2.id) FROM transaction_moves m2 WHERE m2.transaction_id = t.id)`,
			[id],
		);
		const byAccount = new Map<bigint, bigint[]>();
		for (const b of back) byAccount.set(b.from_id, [...(byAccount.get(b.from_id) ?? []), b.id]);
		for (const [acc, ids] of byAccount) await moveLines(tx, ids, acc, userId, `reconciliation to ${r.statement_date} undone`, null);
		return getReconciliation(app, id, tx);
	});
	await syncUnreconciledLater(app);
	return done;
}

export async function deleteReconciliation(app: App, id: bigint): Promise<void> {
	await withTx(app.db, {}, async (tx) => {
		await openForUpdate(tx, id);
		await tx.query(`DELETE FROM reconciliations WHERE id = $1`, [id]);
	});
}

/** Records what the AI read from the statement (ticking the matches is changeCleared's job). */
export async function saveReading(app: App, id: bigint, reading: StatementReading): Promise<void> {
	await app.db.query(`UPDATE reconciliations SET reading = $2::jsonb WHERE id = $1 AND status = 'open'`, [id, JSON.stringify(reading)]);
}
