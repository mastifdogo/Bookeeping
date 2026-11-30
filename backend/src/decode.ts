// Strict JSON request decoding. The OpenAPI schemas set
// additionalProperties: false, so unknown fields are rejected, and integer
// fields must be written as integers ("1.0" and "1e2" are refused) and are
// parsed exactly from their source text.

import { parseDate } from "./date.ts";
import type { AccountCreate, AccountUpdate, EntryAmend, EntryEdit, JournalEntryCreate, JournalLineCreate, ReverseRequest } from "./types.ts";

/** A malformed request body (HTTP 400 "invalid JSON: ..."). */
export class DecodeError extends Error {}

/** A JSON number, kept as its source text. */
class JsonNumber {
	readonly source: string;
	constructor(source: string) {
		this.source = source;
	}
}

type Reviver = (this: unknown, key: string, value: unknown, context: { source?: string }) => unknown;

export function parseJson(text: string): unknown {
	const reviver: Reviver = (_key, value, context) => (typeof value === "number" ? new JsonNumber(context.source ?? String(value)) : value);
	try {
		return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
	} catch (err) {
		throw new DecodeError((err as Error).message);
	}
}

/** Converts parsed JSON back to plain values (numbers as numbers), for bodies validated elsewhere. */
export function plainJson(v: unknown): unknown {
	if (v instanceof JsonNumber) return Number(v.source);
	if (Array.isArray(v)) return v.map(plainJson);
	if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plainJson(x)]));
	return v;
}

function kind(v: unknown): string {
	if (v instanceof JsonNumber) return "number";
	if (Array.isArray(v)) return "array";
	return typeof v;
}

function mismatch(v: unknown, path: string, want: string): DecodeError {
	return new DecodeError(`json: cannot unmarshal ${kind(v)} into ${path} of type ${want}`);
}

/** An object with only the allowed keys. JSON null decodes as an empty object. */
function object(v: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
	if (v === null) return {};
	if (typeof v !== "object" || Array.isArray(v) || v instanceof JsonNumber) throw mismatch(v, path, "object");
	for (const k of Object.keys(v)) {
		if (!keys.includes(k)) throw new DecodeError(`json: unknown field ${JSON.stringify(k)}`);
	}
	return v as Record<string, unknown>;
}

/** Field accessors: undefined when absent or null. */
function str(o: Record<string, unknown>, key: string, path: string): string | undefined {
	const v = o[key];
	if (v === undefined || v === null) return undefined;
	if (typeof v !== "string") throw mismatch(v, `${path}${key}`, "string");
	return v;
}

function bool(o: Record<string, unknown>, key: string, path: string): boolean | undefined {
	const v = o[key];
	if (v === undefined || v === null) return undefined;
	if (typeof v !== "boolean") throw mismatch(v, `${path}${key}`, "bool");
	return v;
}

const INT64_MAX = 2n ** 63n - 1n;
const INT64_MIN = -(2n ** 63n);

function int64(o: Record<string, unknown>, key: string, path: string): bigint | undefined {
	const v = o[key];
	if (v === undefined || v === null) return undefined;
	if (!(v instanceof JsonNumber)) throw mismatch(v, `${path}${key}`, "int64");
	if (!/^-?(0|[1-9][0-9]*)$/.test(v.source)) throw new DecodeError(`json: cannot unmarshal number ${v.source} into ${path}${key} of type int64`);
	const n = BigInt(v.source);
	if (n > INT64_MAX || n < INT64_MIN) throw new DecodeError(`json: cannot unmarshal number ${v.source} into ${path}${key} of type int64`);
	return n;
}

function date(o: Record<string, unknown>, key: string): string | undefined {
	const v = o[key];
	if (v === undefined || v === null) return undefined;
	if (typeof v !== "string") throw new DecodeError("date must be a string in YYYY-MM-DD format");
	try {
		return parseDate(v);
	} catch (err) {
		throw new DecodeError((err as Error).message, { cause: err });
	}
}

// ---------------------------------------------------------------------------
// Request bodies
// ---------------------------------------------------------------------------

export function decodeAccountCreate(v: unknown): AccountCreate {
	const o = object(v, "AccountCreate", ["code", "name", "type", "currency", "description", "parent_code", "kind", "hidden"]);
	const p = "AccountCreate.";
	return {
		kind: str(o, "kind", p) ?? null,
		parent_code: str(o, "parent_code", p) ?? null,
		code: str(o, "code", p) ?? "",
		name: str(o, "name", p) ?? "",
		type: str(o, "type", p) ?? "",
		currency: str(o, "currency", p) ?? "",
		description: str(o, "description", p) ?? "",
		...(bool(o, "hidden", p) !== undefined ? { hidden: bool(o, "hidden", p) } : {}),
	};
}

export function decodeAccountUpdate(v: unknown): AccountUpdate {
	const o = object(v, "AccountUpdate", ["code", "name", "description", "is_active", "parent_code", "kind", "hidden"]);
	const p = "AccountUpdate.";
	const out: AccountUpdate = {};
	const code = str(o, "code", p);
	if (code !== undefined) out.code = code;
	const name = str(o, "name", p);
	const description = str(o, "description", p);
	const isActive = bool(o, "is_active", p);
	if (name !== undefined) out.name = name;
	if (description !== undefined) out.description = description;
	if (isActive !== undefined) out.is_active = isActive;
	const hidden = bool(o, "hidden", p);
	if (hidden !== undefined) out.hidden = hidden;
	// null is meaningful here: it makes the account top-level.
	if (Object.hasOwn(o, "kind")) out.kind = o.kind === null ? null : (str(o, "kind", p) ?? null);
	if (Object.hasOwn(o, "parent_code")) out.parent_code = o.parent_code === null ? null : (str(o, "parent_code", p) ?? null);
	return out;
}

function decodeLine(v: unknown, i: number): JournalLineCreate {
	const p = `lines[${i}].`;
	const o = object(v, `lines[${i}]`, ["account_code", "debit_cents", "credit_cents", "memo"]);
	return {
		account_code: str(o, "account_code", p) ?? "",
		debit_cents: int64(o, "debit_cents", p) ?? 0n,
		credit_cents: int64(o, "credit_cents", p) ?? 0n,
		memo: str(o, "memo", p) ?? "",
	};
}

export function decodeJournalEntryCreate(v: unknown): JournalEntryCreate {
	const o = object(v, "JournalEntryCreate", ["entry_date", "description", "reference", "lines", "entity_id"]);
	const entity = int64(o, "entity_id", "JournalEntryCreate.");
	const p = "JournalEntryCreate.";
	const lines = o.lines;
	if (lines !== undefined && lines !== null && !Array.isArray(lines)) throw mismatch(lines, `${p}lines`, "array");
	return {
		entry_date: date(o, "entry_date") ?? "",
		description: str(o, "description", p) ?? "",
		reference: str(o, "reference", p) ?? "",
		entity_id: entity === undefined ? null : Number(entity),
		lines: ((lines as unknown[] | null | undefined) ?? []).map(decodeLine),
	};
}

/** { lines: [{ line_number, debit_cents, credit_cents }], reason? } */
export function decodeEntityPayment(v: unknown): import("./entity-accounts.ts").EntityPayment {
	const o = object(v, "EntityPayment", ["role", "account_code", "entry_date", "amount_cents", "description", "reference"]);
	const p = "EntityPayment.";
	return {
		role: str(o, "role", p) ?? "",
		account_code: str(o, "account_code", p) ?? "",
		entry_date: date(o, "entry_date") ?? "",
		amount_cents: int64(o, "amount_cents", p) ?? 0n,
		description: str(o, "description", p),
		reference: str(o, "reference", p),
	};
}

export function decodeEntryAmend(v: unknown): EntryAmend {
	const o = object(v, "EntryAmend", ["lines", "reason"]);
	if (!Array.isArray(o.lines)) throw new DecodeError("EntryAmend.lines must be a list");
	const lines = o.lines.map((x, i) => {
		const p = `EntryAmend.lines[${i}].`;
		const l = object(x, `EntryAmend.lines[${i}]`, ["line_number", "debit_cents", "credit_cents"]);
		const n = int64(l, "line_number", p);
		if (n === undefined || n < 1n || n > 100000n) throw new DecodeError(`${p}line_number must be a line's number`);
		return { line_number: Number(n), debit_cents: int64(l, "debit_cents", p) ?? 0n, credit_cents: int64(l, "credit_cents", p) ?? 0n };
	});
	const reason = str(o, "reason", "EntryAmend.");
	return reason === undefined ? { lines } : { lines, reason };
}

/** { entry_date?, description?, reference?, entity_id?, lines?: [{ line_number, account_code?, memo?, debit_cents?, credit_cents? }], reason? } */
export function decodeEntryEdit(v: unknown): EntryEdit {
	const p = "EntryEdit.";
	const o = object(v, "EntryEdit", ["entry_date", "description", "reference", "entity_id", "lines", "reason"]);
	const out: EntryEdit = {};
	// The date is checked with the rest (422), not here.
	const d = str(o, "entry_date", p);
	if (d !== undefined) out.entry_date = d;
	const description = str(o, "description", p);
	if (description !== undefined) out.description = description;
	const reference = str(o, "reference", p);
	if (reference !== undefined) out.reference = reference;
	if (o.entity_id === null) out.entity_id = null;
	else if (o.entity_id !== undefined) out.entity_id = Number(int64(o, "entity_id", p));
	if (o.lines !== undefined && o.lines !== null) {
		if (!Array.isArray(o.lines)) throw new DecodeError("EntryEdit.lines must be a list");
		out.lines = o.lines.map((x, i) => {
			const lp = `EntryEdit.lines[${i}].`;
			const l = object(x, `EntryEdit.lines[${i}]`, ["line_number", "account_code", "memo", "debit_cents", "credit_cents"]);
			const n = int64(l, "line_number", lp);
			if (n === undefined || n < 1n || n > 100000n) throw new DecodeError(`${lp}line_number must be a line's number`);
			const line: NonNullable<EntryEdit["lines"]>[number] = { line_number: Number(n) };
			const code = str(l, "account_code", lp);
			if (code !== undefined) line.account_code = code;
			const memo = str(l, "memo", lp);
			if (memo !== undefined) line.memo = memo;
			const debit = int64(l, "debit_cents", lp);
			const credit = int64(l, "credit_cents", lp);
			if (debit !== undefined) line.debit_cents = debit;
			if (credit !== undefined) line.credit_cents = credit;
			return line;
		});
	}
	const reason = str(o, "reason", p);
	if (reason !== undefined) out.reason = reason;
	return out;
}

export function decodeReverseRequest(v: unknown): ReverseRequest {
	const o = object(v, "ReverseRequest", ["entry_date", "description"]);
	const p = "ReverseRequest.";
	const out: ReverseRequest = {};
	const d = date(o, "entry_date");
	const description = str(o, "description", p);
	if (d !== undefined) out.entry_date = d;
	if (description !== undefined) out.description = description;
	return out;
}

export function decodeExportRequest(v: unknown): { from: string | null; to: string | null; currency: string | null } {
	const o = object(v, "ExportRequest", ["from", "to", "currency"]);
	const p = "ExportRequest.";
	return { from: date(o, "from") ?? null, to: date(o, "to") ?? null, currency: str(o, "currency", p) ?? null };
}

export function decodeImportRequest(v: unknown): { filename: string } {
	const o = object(v, "ImportRequest", ["filename"]);
	return { filename: str(o, "filename", "ImportRequest.") ?? "" };
}

export function decodeLoginRequest(v: unknown): { username: string; password: string } {
	const o = object(v, "LoginRequest", ["username", "password"]);
	const p = "LoginRequest.";
	return { username: str(o, "username", p) ?? "", password: str(o, "password", p) ?? "" };
}

export function decodePasswordChange(v: unknown): { current_password: string; new_password: string } {
	const o = object(v, "PasswordChange", ["current_password", "new_password"]);
	const p = "PasswordChange.";
	return { current_password: str(o, "current_password", p) ?? "", new_password: str(o, "new_password", p) ?? "" };
}

function int64List(o: Record<string, unknown>, key: string, path: string): bigint[] {
	const v = o[key];
	if (v === undefined || v === null) return [];
	if (!Array.isArray(v)) throw mismatch(v, `${path}${key}`, "array");
	return v.map((x, i) => int64({ x }, "x", `${path}${key}[${i}]`)!).filter((x) => x !== undefined);
}

export function decodeReconciliationCreate(v: unknown): { account_code: string; statement_date: string; statement_balance_cents: bigint | undefined; document_id?: bigint | null; out_of_order?: boolean } {
	const o = object(v, "ReconciliationCreate", ["account_code", "statement_date", "statement_balance_cents", "document_id", "out_of_order"]);
	const p = "ReconciliationCreate.";
	return {
		account_code: str(o, "account_code", p) ?? "",
		statement_date: date(o, "statement_date") ?? "",
		statement_balance_cents: int64(o, "statement_balance_cents", p),
		document_id: o.document_id === null ? null : int64(o, "document_id", p),
		out_of_order: bool(o, "out_of_order", p),
	};
}

/** { account_code, document_id }: start a reconciliation from a statement the AI reads. */
export function decodeReconciliationFromStatement(v: unknown): { account_code: string; document_id: bigint; out_of_order?: boolean } {
	const o = object(v, "ReconciliationFromStatement", ["account_code", "document_id", "out_of_order"]);
	const p = "ReconciliationFromStatement.";
	const id = int64(o, "document_id", p);
	const code = str(o, "account_code", p) ?? "";
	if (id === undefined || code === "") throw new DecodeError("ReconciliationFromStatement needs account_code and document_id");
	return { account_code: code, document_id: id, out_of_order: bool(o, "out_of_order", p) };
}

export function decodeReconciliationUpdate(v: unknown): { statement_date?: string; statement_balance_cents?: bigint; document_id?: bigint | null; out_of_order?: boolean } {
	const o = object(v, "ReconciliationUpdate", ["statement_date", "statement_balance_cents", "document_id", "out_of_order"]);
	const out: { statement_date?: string; statement_balance_cents?: bigint; document_id?: bigint | null; out_of_order?: boolean } = {};
	const ooo = bool(o, "out_of_order", "ReconciliationUpdate.");
	if (ooo !== undefined) out.out_of_order = ooo;
	if (o.document_id === null) out.document_id = null;
	else {
		const doc = int64(o, "document_id", "ReconciliationUpdate.");
		if (doc !== undefined) out.document_id = doc;
	}
	const d = date(o, "statement_date");
	const b = int64(o, "statement_balance_cents", "ReconciliationUpdate.");
	if (d !== undefined) out.statement_date = d;
	if (b !== undefined) out.statement_balance_cents = b;
	return out;
}

export function decodeClearedChange(v: unknown): { clear: bigint[]; unclear: bigint[] } {
	const o = object(v, "ClearedChange", ["clear", "unclear"]);
	const p = "ClearedChange.";
	return { clear: int64List(o, "clear", p), unclear: int64List(o, "unclear", p) };
}

/** { post_difference?, bill?: { entity_id, entry_date, amount_cents, description?, reference? } } */
export function decodeReconciliationFinish(v: unknown): { postDifference: boolean; bill?: import("./reconcile.ts").ReconciliationBill } {
	const o = object(v === undefined ? null : v, "ReconciliationFinish", ["post_difference", "bill"]);
	const p = "ReconciliationFinish.";
	const out: { postDifference: boolean; bill?: import("./reconcile.ts").ReconciliationBill } = { postDifference: bool(o, "post_difference", p) === true };
	if (o.bill !== undefined && o.bill !== null) {
		const b = object(o.bill, `${p}bill`, ["entity_id", "entry_date", "amount_cents", "description", "reference", "due_date"]);
		const q = `${p}bill.`;
		const id = int64(b, "entity_id", q);
		out.bill = {
			entity_id: id === undefined || id > BigInt(Number.MAX_SAFE_INTEGER) || id < 0n ? 0 : Number(id),
			entry_date: date(b, "entry_date") ?? "",
			amount_cents: int64(b, "amount_cents", q) ?? 0n,
			description: str(b, "description", q),
			reference: str(b, "reference", q),
			due_date: date(b, "due_date") ?? null,
		};
	}
	return out;
}

/** An id that fits a JS number (0 when absent or out of range: the caller reports "no such …"). */
function smallId(o: Record<string, unknown>, key: string, path: string): number | undefined {
	const n = int64(o, key, path);
	if (n === undefined) return undefined;
	return n > BigInt(Number.MAX_SAFE_INTEGER) || n < 0n ? 0 : Number(n);
}

function billLines(o: Record<string, unknown>, path: string): import("./bills.ts").BillLineInput[] | undefined {
	const v = o.lines;
	if (v === undefined || v === null) return undefined;
	if (!Array.isArray(v)) throw mismatch(v, `${path}lines`, "array");
	return v.map((x, i) => {
		const l = object(x, `${path}lines[${i}]`, ["account_code", "amount_cents", "memo"]);
		const q = `${path}lines[${i}].`;
		return { account_code: str(l, "account_code", q) ?? "", amount_cents: int64(l, "amount_cents", q) ?? 0n, memo: str(l, "memo", q) };
	});
}

/** null stays null (clears it); absent is undefined. */
function nullableDate(o: Record<string, unknown>, key: string): string | null | undefined {
	return o[key] === null ? null : date(o, key);
}

export function decodeBillCreate(v: unknown): import("./bills.ts").BillCreate {
	const o = object(v, "BillCreate", ["entity_id", "number", "bill_date", "due_date", "currency", "description", "memo", "document_id", "lines"]);
	const p = "BillCreate.";
	return {
		entity_id: smallId(o, "entity_id", p) ?? 0,
		number: str(o, "number", p),
		bill_date: date(o, "bill_date") ?? "",
		due_date: nullableDate(o, "due_date"),
		currency: str(o, "currency", p),
		description: str(o, "description", p),
		memo: str(o, "memo", p),
		document_id: o.document_id === null ? null : smallId(o, "document_id", p),
		lines: billLines(o, p) ?? [],
	};
}

export function decodeBillUpdate(v: unknown): import("./bills.ts").BillUpdate {
	const o = object(v, "BillUpdate", ["entity_id", "number", "bill_date", "due_date", "description", "memo", "document_id", "lines", "reason"]);
	const p = "BillUpdate.";
	return {
		entity_id: smallId(o, "entity_id", p),
		number: str(o, "number", p),
		bill_date: date(o, "bill_date"),
		due_date: nullableDate(o, "due_date"),
		description: str(o, "description", p),
		memo: str(o, "memo", p),
		document_id: o.document_id === null ? null : smallId(o, "document_id", p),
		lines: billLines(o, p),
		reason: str(o, "reason", p),
	};
}

export function decodeBillPay(v: unknown): import("./bills.ts").BillPay {
	const o = object(v, "BillPay", ["account_code", "entry_date", "amount_cents", "reference", "description", "entry_id", "note"]);
	const p = "BillPay.";
	return {
		account_code: str(o, "account_code", p),
		entry_date: date(o, "entry_date"),
		amount_cents: int64(o, "amount_cents", p),
		reference: str(o, "reference", p),
		description: str(o, "description", p),
		entry_id: smallId(o, "entry_id", p),
		note: str(o, "note", p),
	};
}

export function decodeBillVoid(v: unknown): { reason?: string; entry_date?: string } {
	const o = object(v, "BillVoid", ["reason", "entry_date"]);
	return { reason: str(o, "reason", "BillVoid."), entry_date: date(o, "entry_date") };
}

/** { to_account_code?: string | null, entry_date?, reason? } */
export function decodeAccountClose(v: unknown): import("./close-account.ts").CloseInput {
	const o = object(v, "AccountClose", ["to_account_code", "entry_date", "reason"]);
	const p = "AccountClose.";
	return { to_account_code: o.to_account_code === null ? null : (str(o, "to_account_code", p) ?? null), entry_date: date(o, "entry_date"), reason: str(o, "reason", p) };
}
