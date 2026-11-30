// Closing an account: what was posted to it moves to another account of the
// same currency, then it is deactivated. Each line changes account in place
// (logged in transaction_moves with who and why, as Unreconciled's moves
// are), so the books read as if it had been posted there. Lines ticked on a
// reconciliation keep their account (the database refuses moving them: the
// reconciliation would no longer be true); one closing entry moves what they
// add up to, so the closed account ends at zero. All of it together or none.

import type { App } from "./app.ts";
import { queryRow, queryRows, withTx } from "./db.ts";
import { dateYear, parseDate, today } from "./date.ts";
import { ConflictError, NotFoundError, ValidationError } from "./errors.ts";
import { checkLinesPostable, insertJournalEntry, jsonFieldNames, lockAccounts, validateEntry } from "./ledger.ts";
import { checkText, trimSpace } from "./text.ts";
import { ACCOUNT_CODE_RE, type Currency, type JournalEntryCreate } from "./types.ts";
import { moveLines, syncUnreconciledLater, UNRECONCILED_WHERE } from "./unreconciled.ts";

export interface ClosePreview {
	code: string;
	name: string;
	currency: Currency;
	is_active: boolean;
	/** Lines posted to it. */
	line_count: number;
	/** Of those, ticked on a reconciliation: they stay, and a closing entry moves what they add up to. */
	ticked_count: number;
	/** Debit-positive. */
	balance_cents: bigint;
	/** What the ticked lines add up to (debit-positive): the closing entry's amount. */
	ticked_balance_cents: bigint;
	/** Its sub-accounts that are still active (they stay as they are). */
	active_children: string[];
	/** A customer's or vendor's own account: it can be deactivated, not moved (its lines belong to them). */
	entity_account: boolean;
	/** A reconciliation in progress on it: finish or discard it before moving its lines. */
	open_reconciliation_id: number | null;
	/** Where its lines can go: active accounts of the same currency (not someone's own, not Unreconciled). */
	targets: { code: string; name: string; type: string }[];
}

interface Src {
	id: bigint;
	code: string;
	name: string;
	type: string;
	currency: string;
	is_active: boolean;
	entity_id: bigint | null;
}

async function source(app: App, code: string): Promise<Src> {
	const a = ACCOUNT_CODE_RE.test(code) ? await queryRow<Src>(app.db, `SELECT id, code, name, type::text, currency, is_active, entity_id FROM accounts WHERE code = $1`, [code]) : undefined;
	if (!a) throw new NotFoundError();
	return a;
}

export async function closePreview(app: App, code: string): Promise<ClosePreview> {
	const a = await source(app, code);
	const n = await queryRow<{ lines: bigint; ticked: bigint; balance: bigint | null; ticked_balance: bigint | null }>(
		app.db,
		`SELECT count(*) AS lines, count(l.transaction_id) AS ticked, sum(t.amount)::bigint AS balance,
		        sum(t.amount) FILTER (WHERE l.transaction_id IS NOT NULL)::bigint AS ticked_balance
		   FROM transactions t LEFT JOIN reconciliation_lines l ON l.transaction_id = t.id
		  WHERE t.account_id = $1`,
		[a.id],
	);
	const children = await queryRows<{ code: string }>(app.db, `SELECT code FROM accounts WHERE parent_id = $1 AND is_active ORDER BY code`, [a.id]);
	const open = await queryRow<{ id: bigint }>(app.db, `SELECT id FROM reconciliations WHERE account_id = $1 AND status = 'open'`, [a.id]);
	const targets = await queryRows<{ code: string; name: string; type: string }>(
		app.db,
		`SELECT a.code, a.name, a.type::text AS type FROM accounts a
		  WHERE a.is_active AND a.currency = $1 AND a.id <> $2 AND a.entity_id IS NULL AND NOT coalesce((${UNRECONCILED_WHERE}), false)
		  ORDER BY a.type = $3::account_type DESC, a.code`,
		[a.currency, a.id, a.type],
	);
	return {
		code: a.code,
		name: a.name,
		currency: a.currency.trim() as Currency,
		is_active: a.is_active,
		line_count: Number(n?.lines ?? 0n),
		ticked_count: Number(n?.ticked ?? 0n),
		balance_cents: n?.balance ?? 0n,
		ticked_balance_cents: n?.ticked_balance ?? 0n,
		active_children: children.map((c) => c.code),
		entity_account: a.entity_id !== null,
		open_reconciliation_id: open ? Number(open.id) : null,
		targets,
	};
}

export interface CloseInput {
	/** Where its lines go; left out (null), it is only deactivated and keeps them. */
	to_account_code?: string | null;
	/** The closing entry's date (for the ticked lines' balance); today when left out. */
	entry_date?: string;
	reason?: string;
}

export interface CloseResult {
	code: string;
	to_account_code: string | null;
	moved: number;
	kept: number;
	closing_entry_id: number | null;
}

export async function closeAccount(app: App, code: string, input: CloseInput, actorId: number | null): Promise<CloseResult> {
	const v = new ValidationError();
	const to = input.to_account_code ?? null;
	if (to !== null && !ACCOUNT_CODE_RE.test(to)) v.add("to_account_code", "is not an account code");
	let date = today();
	if (input.entry_date !== undefined) {
		let ok = false;
		try {
			ok = parseDate(input.entry_date) === input.entry_date && dateYear(input.entry_date) >= 1900 && dateYear(input.entry_date) <= 9999;
		} catch {
			// not a date
		}
		if (!ok) v.add("entry_date", "must be a date (YYYY-MM-DD)");
		else date = input.entry_date;
	}
	if (input.reason !== undefined) checkText(v, "reason", trimSpace(String(input.reason)), 0, 300);
	v.throwIfAny();
	const a = await source(app, code);
	if (!a.is_active) throw new ConflictError(`account ${a.code} is already inactive`);

	const result = await withTx(app.db, {}, async (tx) => {
		await tx.query(`SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE`, [a.id]);
		let moved = 0;
		let kept = 0;
		let closing: bigint | null = null;
		if (to !== null) {
			if (a.entity_id !== null) throw new ConflictError(`${a.code} is a customer's or vendor's own account: its lines belong to them, so it can only be deactivated`);
			const t = await queryRow<{ id: bigint; currency: string; is_active: boolean; entity_id: bigint | null; unreconciled: boolean }>(
				tx,
				`SELECT a.id, a.currency, a.is_active, a.entity_id, (${UNRECONCILED_WHERE}) AS unreconciled FROM accounts a WHERE a.code = $1 FOR SHARE`,
				[to],
			);
			if (!t) v.add("to_account_code", `there is no account ${to}`);
			else if (t.id === a.id) v.add("to_account_code", "choose another account than the one being closed");
			else if (!t.is_active) v.add("to_account_code", "that account is inactive");
			else if (t.currency.trim() !== a.currency.trim()) v.add("to_account_code", `must be a ${a.currency.trim()} account, like ${a.code}`);
			else if (t.entity_id !== null) v.add("to_account_code", "choose an account of your own, not a customer's or vendor's");
			else if (t.unreconciled) v.add("to_account_code", "choose the account the lines belong in, not Unreconciled");
			v.throwIfAny();
			if (await queryRow(tx, `SELECT 1 FROM reconciliations WHERE account_id = $1 AND status = 'open'`, [a.id])) {
				throw new ConflictError(`${a.code} has a reconciliation in progress; finish or discard it before closing the account`);
			}
			const lines = await queryRows<{ id: bigint; ticked: boolean; amount: bigint }>(
				tx,
				`SELECT t.id, l.transaction_id IS NOT NULL AS ticked, t.amount
				   FROM transactions t LEFT JOIN reconciliation_lines l ON l.transaction_id = t.id
				  WHERE t.account_id = $1 ORDER BY t.id`,
				[a.id],
			);
			const movable = lines.filter((l) => !l.ticked).map((l) => l.id);
			const why = trimSpace(input.reason ?? "") || `account ${a.code} ${a.name} closed: moved to ${to}`;
			await moveLines(tx, movable, t!.id, actorId, why, null);
			moved = movable.length;
			kept = lines.length - moved;
			// What the ticked lines add up to moves with one closing entry, so the account ends at zero.
			const rest = lines.filter((l) => l.ticked).reduce((s, l) => s + l.amount, 0n);
			if (rest !== 0n) {
				const e: JournalEntryCreate = {
					entry_date: date,
					description: `Closing ${a.code} ${a.name}: balance moved to ${to}`.slice(0, 500),
					reference: "",
					lines: [
						{ account_code: a.code, debit_cents: rest < 0n ? -rest : 0n, credit_cents: rest > 0n ? rest : 0n, memo: "Reconciled lines stay here" },
						{ account_code: to, debit_cents: rest > 0n ? rest : 0n, credit_cents: rest < 0n ? -rest : 0n, memo: `From ${a.code}, closed` },
					],
				};
				validateEntry(v, e, jsonFieldNames);
				const accounts = await lockAccounts(tx, [a.code, to]);
				if (v.size === 0) checkLinesPostable(v, e, accounts, jsonFieldNames);
				v.throwIfAny();
				closing = await insertJournalEntry(tx, e, accounts, null, null, actorId);
			}
		}
		await tx.query(`UPDATE accounts SET is_active = false WHERE id = $1`, [a.id]);
		return { moved, kept, closing };
	});
	if (result.moved > 0) await syncUnreconciledLater(app);
	return { code: a.code, to_account_code: to, moved: result.moved, kept: result.kept, closing_entry_id: result.closing === null ? null : Number(result.closing) };
}
