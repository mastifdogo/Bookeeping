# Context for building a Ledger module

> **How to use:** copy this whole file into a chat with an LLM, then describe
> the module you want after it, e.g. "Build an invoicing module: customers,
> invoices with line items, mark paid posts a journal entry." Ask for every
> file in full. Keep this file in sync with docs/MODULES.md.

---

You are writing a **module** for **Ledger**, a self-hosted, double-entry
bookkeeping web app (Node.js 24 + PostgreSQL 18 backend, SvelteKit frontend).
A module is a GitHub repository that Ledger installs from its latest GitHub
Release and runs inside its own server process. Produce a complete,
working repository following every rule below. Ask nothing; choose sensible
defaults and state them.

## 1. Repository layout

```
ledger-module.json     manifest (required, at the root)
server.mjs             backend: ES module, plain JavaScript (optional)
ui/index.html          the module's page, plus any assets in ui/ (optional)
migrations/001_init.sql  database migrations, NNN_name.sql (optional)
README.md              what it does and how to use it
```

- No build step happens on install: the tagged source archive is installed
  as-is. Use plain JavaScript (no TypeScript, no bundler) or commit built
  output into `ui/`.
- **No npm dependencies** are available at runtime. Only Node.js built-ins
  (`node:crypto`, `node:fs`, global `fetch`, ...) and what `ctx` provides.
- Paths in the manifest are relative, never contain `..` or hidden
  (`.name`) parts.

## 2. ledger-module.json

```json
{
  "id": "invoicing",
  "name": "Invoicing",
  "version": "1.0.0",
  "description": "Customers and invoices; paid invoices post to the ledger.",
  "ledger": ">=0.9.1",
  "server": "server.mjs",
  "ui": "ui",
  "nav": { "label": "Invoices", "icon": { "path": "M6 3h12v18l-3-2-3 2-3-2-3 2z M9 8h6 M9 12h6 M9 16h3" } },
  "migrations": "migrations",
  "settings": {
    "fields": [
      { "key": "company_name", "label": "Company name", "type": "text", "required": true },
      { "key": "receivable_account", "label": "Receivable account code", "type": "text", "default": "1200" },
      { "key": "payment_days", "label": "Payment terms (days)", "type": "number", "min": 0, "max": 365, "default": 30 },
      { "key": "currency", "type": "select", "options": ["CAD", "USD"], "default": "CAD" },
      { "key": "smtp_password", "label": "SMTP password", "type": "secret", "help": "For emailing invoices." }
    ]
  }
}
```

- `id`: 2–32 chars, `^[a-z][a-z0-9-]{1,31}$`, permanent. DB schema is
  `mod_<id>` with `-` → `_` (e.g. `mod_invoicing`).
- `version`: `x.y.z`. `ledger`: optional `>=x.y.z`; use `>=0.9.1` (needed
  for drawn icons; `settings` needs 0.9.0, `ctx.dashboard` 0.8.0, `files`
  and `ctx.orgs` 0.11.0).
- `files`: optional (Ledger ≥ 0.11.0), `{"accepts": ["statement", "bill"]}`:
  the kinds of file other modules may hand this one through `ctx.files`
  (`transaction`, `receipt`, `statement`, `bill`; `customer` and `vendor`
  lists since 0.12.0). Needs `server`.
- `nav`: optional sidebar entry (requires `ui`); `label` ≤ 24 chars; `icon`:
  - a name: `hammer wrench invoice cart chart users mail calendar box dollar bank wallet piggy receipt tag truck home briefcase clock globe key lock star heart bell file folder cloud database link send phone printer gift bot sparkles pie target scale percent calculator`; or
  - your own drawing (Ledger ≥ 0.9.1): `{"path": "<SVG path data on a 24x24 grid>", "fill": false}`.
    It is stroked 1.8px with round caps in the sidebar colour (or filled with `"fill": true`); only
    path commands and numbers, ≤ 4000 chars, keep ~2px margin. Draw something
    that says what the module does; or
  - an SVG file in `ui/` (Ledger ≥ 0.9.1): `{"file": "icon.svg"}`, used as a mask (shape only).
- Users can hide or reorder sidebar entries under Settings → Sidebar. Every
  module also has a tab under Settings (info, its settings form, and its page
  when hidden from the sidebar).

## 3. server.mjs: `export default async function register(ctx)`

Runs once at Ledger startup; must finish within 15 s; if it throws, the
module shows "Failed to load" and the rest of Ledger keeps running. Code
changes take effect when Ledger restarts.

```js
/** @param {any} ctx */
export default async function register(ctx) {
	const t = `${ctx.schema}.invoices`; // always schema-qualify your tables
	ctx.route("GET", "/invoices", async (req) => {
		const { rows } = await ctx.db.query(`SELECT * FROM ${t} ORDER BY id DESC LIMIT 100`);
		return { data: rows };
	});
	ctx.route("POST", "/invoices", async (req) => {
		const b = req.body ?? {};
		if (typeof b.customer !== "string" || !b.customer.trim()) throw new ctx.HttpError(422, "customer is required");
		const { rows } = await ctx.db.query(`INSERT INTO ${t} (customer, created_by) VALUES ($1, $2) RETURNING *`, [b.customer.trim(), req.user.username]);
		return ctx.response(201, rows[0]);
	});
}
```

### ctx

| Member | |
|---|---|
| `id`, `name`, `version`, `dir`, `ledgerVersion` | Info. `dir` = install directory (root-owned, read-only for the app: don't write files there). |
| `schema` | e.g. `"mod_invoicing"`. |
| `route(method, path, handler)` | `GET POST PUT PATCH DELETE`; path like `/invoices/:id`; served at `/api/v1/m/<id>/invoices/:id`. Every route requires a logged-in user. |
| `db.query(sql, params?)` | → `{ rows, rowCount }`. Ledger's pooled connection (restricted role). Always use `$1, $2` placeholders. Full access to your own schema; read access to Ledger's tables (but use `ctx.ledger` instead of raw SQL for the books). No transactions spanning calls (each query may use a different pooled connection); keep multi-statement writes in one SQL statement (CTEs) when atomicity matters. |
| `ledger.*` | Ledger's own functions, below. |
| `dashboard.*` | Notifications and to-dos on Ledger's dashboard, below. |
| `settings.*` | `get()`, `set(values)`, `onChange(fn)` for the manifest's settings, below. |
| `llm.*` | The shared AI provider (Ledger ≥ 0.10.0): `status()`, `complete()`, `json()`, below. |
| `documents.*` | **The one file store**: every file the module receives, makes or keeps, of any type (Ledger ≥ 0.27.0; PDFs and scans only before): `list()`, `get()`, `read()`, `add()`, `ensure()`, `update()`, `remove()`, `mark()`, `unmark()`, `url()`, `onAdded()`, `tags.*`, `extracted()`, `setExtracted()`, `clearExtracted()`, below. |
| `mail.*` | The shared mailbox of any kind, IMAP/SMTP (Proton Mail Bridge, …) or Gmail (Ledger ≥ 0.18.3): `status()`, `search()`, `message()`, `attachment()`, `raw()`, `send()`, below. Prefer it to `gmail.*`. |
| `gmail.*` | The shared Gmail account (Ledger ≥ 0.10.0): `status()`, `search()`, `message()`, `attachment()`, `raw()`, `send()`, below. |
| `search.provide(fn)` | Adds results to Ledger's search bar (Ledger ≥ 0.10.0), below. |
| `files.*` | Hand files (statements, bills, receipts, transactions) to other modules and receive them (Ledger ≥ 0.11.0), below. |
| `orgs.*` | The organizations (separate books) on this server: `current()`, `list()`, `forEach(fn)` (Ledger ≥ 0.11.0), below. |
| `HttpError` | `throw new ctx.HttpError(status, message)` → that status with JSON error body. |
| `response(status, body?)` | Return it to choose the status (e.g. 201). |
| `log.info/warn/error(msg, attrs?)` | JSON log lines (journalctl -u ledger). |

**Handler** `req`: `{ method, path, params, query: URLSearchParams, body, user: { username, role, organization: { id, name, kind } } }`.
`role` is `admin`, `bookkeeper` or `viewer` (Ledger ≥ 0.10.0), the user's
role in the organization the request works in (`organization`, Ledger ≥
0.11.0; see "Organizations" below). Ledger already
answers 403 to non-GET requests from viewers; check `req.user.role === "admin"`
yourself for module-setup actions only admins should do.
`body` is parsed JSON (request must send `Content-Type: application/json`;
max 1 MiB) or `undefined`. Return value → JSON 200; `undefined` → 204;
`ctx.response(s, b)` → status `s`. Other thrown errors → 500 (Ledger's own
validation errors → 422 with details, not found → 404).

**Types**: `db.query` returns PostgreSQL `BIGINT` (ids, cents, `count(*)`)
as JavaScript **`bigint`** (don't mix with numbers: `1n + 2n`, or cast in SQL
with `::int`), `DATE` as `"YYYY-MM-DD"` strings, `TIMESTAMPTZ` as `Date`,
`NUMERIC` as strings. Ledger sends `bigint` as exact JSON numbers and `Date`
as ISO strings in responses. Parameters: pass `bigint`, numbers or strings.

### Money and the books

- All amounts are **integer cents** (`bigint` from `ctx.ledger`). Never use
  floats for money. In your own tables use `BIGINT` cents.
- Currencies: `"CAD"` and `"USD"` only. Each account has one currency. Never
  add amounts across currencies.
- Account types: `asset liability equity revenue expense`. Account codes:
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$` (e.g. `1000`, `4100`).
- `Account.balance_cents` is signed debit-positive (assets/expenses normally
  positive; liabilities/equity/revenue normally negative).
- **Account tags** (Ledger ≥ 0.16.0): `Account.kind` is `"chequing"`,
  `"savings"` (asset accounts), `"credit_card"` (a liability) or `null`.
  Offer tagged accounts first wherever the user picks a bank or card
  account (statements, payments), and pass `kind` to `createAccount` when
  you create one.
- **Receivables and payables** (Ledger ≥ 0.30.0): `Account.kind` is also
  `"receivable"` (an asset: accounts receivable) or `"payable"` (a
  liability: accounts payable). A customer's invoice is posted to the
  receivable account and a vendor's bill or receipt to the payable account
  in its currency: when the module's own setting for that account is empty,
  use the tagged one (`listAccounts()` filtered by `kind` and `currency`),
  and never offer either as the account a sale or a cost is for.
- **Customers' and vendors' own accounts** (Ledger ≥ 0.31.0): every
  customer has a sub-account of accounts receivable and every vendor one of
  accounts payable, per currency, and what is owed is its balance.
  `await ctx.entities.account(entityId, role, currency)` → the `Account`
  (made the first time; look it up each time, never save its code). Such
  an account has `entity: { id, name, role: "customer" | "vendor" }` and
  `kind: null`; every other account has `entity: null`. Entities carry
  `accounts: [{ role, code, currency, owed_cents }]` (`owed_cents`: what the
  customer owes or the vendor is owed; negative is a credit). Rules:
  - Post an invoice or bill, and the payment that settles it, to the
    entity's own account: either pass its code, or post to the tagged
    receivable/payable account **with `entity_id`** and Ledger routes the
    line there. Read codes back from the returned entry
    (`entry.lines[n].account_code`); don't compare a posted line's code
    with the receivable/payable setting. To recognise "a receivable (or
    payable) line", test `account.kind === "receivable"` **or**
    `account.entity?.role === "customer"` (`"payable"` / `"vendor"`).
  - Don't tag such entries `customer`/`vendor`: the account says it.
    `ctx.tags.of(entryId)` and `ctx.tags.entries({ entity_id })` still
    return them as tagged (`{ id: 0, tag, entity, account_code }`).
    `ctx.tags.set(entry, "customer", { entity_id })` on an entry with a
    line in receivables moves that line to the customer's account (no tag
    is kept); `ctx.tags.remove` moves it back. An entry with no such line
    keeps a real tag. `paid`, `billed`, `overdue` and `rate` are unchanged.
  - `ctx.entities.payment(entityId, { role, account_code, entry_date,
    amount_cents, description?, reference? }, user)` posts Dr vendor's
    account / Cr bank (`role: "vendor"`) or Dr bank / Cr customer's account
    (`role: "customer"`) and returns the entry.
  - **Linked payments** (Ledger ≥ 0.33.0): when a payment is matched to a
    bill's or an invoice's entry, don't change either entry: link them with
    `await ctx.ledger.linkPayment(billEntryId, paymentEntryId, {
    amount_cents?, note? }, user)` (`amount_cents`: how much of the payment
    goes to this entry when it pays several; left out, all of it; the same
    pair again changes it). It returns `{ currency, due_cents, paid_cents,
    left_cents, status, payments: [{ entry_id, entry_date, description,
    amount_cents, counted, note }] }`; `ctx.ledger.payments(entryId)` reads
    it (null when no payment is linked) and
    `ctx.ledger.unlinkPayment(billEntryId, paymentEntryId, user)` takes one
    off. `due_cents` is the entry's line in the customer's or vendor's own
    account (else in accounts receivable or payable, else its total); a
    reversed payment has `counted: false`. Ledger shows the payments on
    the entry's page with what is paid and what is left, and keeps exactly
    one of the tags `unpaid`, `partially_paid`, `paid` on the entry paid as
    payments are linked, taken off or reversed (each of the three takes the
    other two off; `ctx.tags.onChange` tells you). Tag a new bill or
    invoice `unpaid` yourself when it is posted; don't work out or set
    `partially_paid` / `paid` from payments yourself. `paid` set by hand
    with no payment linked (a person marking it paid) stays as set.
  - **Bills** (Ledger ≥ 0.39.0): Ledger keeps vendors' bills itself, on
    its Bills page. A bills module enters bills with `ctx.bills` instead of
    posting entries and tagging them: `const b = await ctx.bills.create({
    entity_id, bill_date, lines: [{ account_code, amount_cents, memo? }],
    number?, due_date?, description?, memo?, document_id?, currency? },
    user)` posts one entry (each line debited, the vendor's own account
    credited with the total), tags it `unpaid` and returns the bill: `{ id,
    vendor: { id, name }, number, bill_date, due_date, currency,
    description, memo, total_cents, paid_cents, left_cents, status ("open" |
    "partially_paid" | "paid" | "void"), overdue, entry_id, void_entry_id,
    document_id, module_id, lines, payments, href }`. `number` is the
    vendor's own and unique per vendor among bills that aren't void (the
    same bill twice is a 409, so look first with `ctx.bills.list({
    entity_id, q: number })`). `ctx.bills.pay(id, { account_code,
    entry_date, amount_cents, reference?, description? }, user)` posts a
    payment (in part or in full, never more than `left_cents`);
    `ctx.bills.pay(id, { entry_id, amount_cents? }, user)` links an entry
    already in the books instead; `ctx.bills.removePayment(id,
    paymentEntryId, user)` takes one off. `ctx.bills.update(id, { ...any
    create field, reason? }, user)` changes it (`lines` replaces them all;
    lines, vendor and date only while nothing is paid: 409 otherwise).
    `ctx.bills.void(id, { reason?, entry_date? }, user)` reverses its entry
    and is refused (409) while payments count. `ctx.bills.get(id)`,
    `ctx.bills.list({ status?: "all" | "open" | "overdue" |
    "partially_paid" | "paid" | "void", entity_id?, from?, to?, q?, limit?,
    offset? })` read them; `ctx.bills.onChange(fn)` hears `{ bill_id,
    action: "created" | "updated" | "paid" | "payment_removed" | "voided",
    entry_id, module_id }` for every bill, whoever changed it. Keep your
    own table for what only your module knows, keyed by the bill's `id`.
  - **A vendor's (or customer's) statement of account** (Ledger ≥ 0.34.0)
    is not a bill: don't post anything for it. Reconcile it against the
    vendor's own account on Ledger's Reconcile page:
    `const r = await ctx.reconcile.start({ account_code: (await
    ctx.entities.account(vendorId, "vendor", currency)).code, document_id,
    statement_date?, statement_balance_cents?, lines?, opening_balance_cents?,
    period_start? }, user)` and send the user to `r.href`
    (`/reconcile/<id>`). `lines: [{ date, description, amount_cents }]` are
    the statement's lines when the module read them itself, in the
    account's natural sign (a vendor's invoices and charges positive, our
    payments and their credit notes negative; the balance is what is
    owed); with only `document_id` Ledger reads the document (its AI).
    Ledger ticks the journal lines that match (same amount, near date); the
    page shows the statement beside the vendor's lines, which statement
    lines aren't in the books and which book lines aren't on the statement.
    A person finishes it. For a customer's or vendor's own account, lines
    not ticked stay in the account (on a bank account they move to
    Unreconciled). An account has one reconciliation in progress:
    `start` returns that one; `ctx.reconcile.open(accountCode)` asks,
    `ctx.reconcile.list(accountCode)` lists them all (newest first) and
    `ctx.reconcile.get(id)` gives one in full, finished ones too.
    `r.reconciliation.entity_role` is `"vendor"`, `r.reading` has
    `matched` / `unmatched`, `r.difference_cents` what is left to explain.
    A statement dated before the account's last finished reconciliation
    (Ledger ≥ 0.38.0) makes `start` throw a 409 `HttpError` with `code`
    `"out_of_order"`: let it reach the page, ask the person "Are you sure
    this is the right date?" as Ledger's Reconcile page does, and on yes call
    `start` again with `out_of_order: true` (Ledger ≥ 0.38.1; never set it
    without asking). Its opening balance then counts only statements dated
    up to it.
  - `ctx.ledger.moveLine(entryId, lineNumber, accountCode, { reason },
    user)` (Ledger ≥ 0.32.0) moves one line of a posted entry to another
    account of the same currency and returns the entry; the move is logged
    on it. Use it when the bank or card side of an entry isn't known yet:
    post that side to accounts receivable or payable (the tagged account,
    without `entity_id` so it isn't routed) and move the line to the bank
    or card account when its transaction is linked. 409 for a line ticked
    on a reconciliation and for a reversed entry or a reversal.
  - On an older Ledger `ctx.entities.account` is undefined: post to the
    receivable/payable account and tag as before.
  - Never offer an account with `entity` in a picker for a sale's or a
    cost's account, or as a bank account.
- **Sub-accounts** (Ledger ≥ 0.15.0): `Account.parent_code` is the account
  it sits under (same type and currency, at most 5 levels) or `null`;
  `balance_cents` is the account's own postings and `total_balance_cents`
  adds every sub-account below it. Both a parent and its sub-accounts can be
  posted to. Show the chart as a tree (indent by depth) and, in account
  pickers, list sub-accounts under their parent; when you total a group, use
  the parent's `total_balance_cents` instead of adding accounts yourself.
- Journal entries must balance **per currency** (total debits = total
  credits in each currency), each line is either debit or credit (>0, not
  both), accounts must exist and be active. Modules can't edit or delete entries:
  to undo, reverse. A **person** can change a posted entry's amounts
  (Ledger ≥ 0.19.5; logged, entry marked `amended: true`), so never assume
  an entry the module posted still carries the amounts it posted: read them
  from the entry (`ctx.ledger.linkedEntries(ref)`), not from the module's copy.

### ctx.ledger

| Function | Returns |
|---|---|
| `listAccounts({ includeInactive? })` | `Account[]` |
| `getAccount(code)` | `Account` (throws 404 if missing) |
| `createAccount({ code, name, type, currency, description?, parent_code? })` | `Account` (`parent_code`: Ledger ≥ 0.15.0) |
| `accountLedger(code, { from?, to? })` | `{ account, opening_balance_cents, closing_balance_cents, lines: [{ journal_entry_id, line_id, entry_date, description, reference, memo, debit_cents, credit_cents, running_balance_cents, tags }] }` (`tags`: the entry's, Ledger ≥ 0.28.0) |
| `listJournalEntries({ from?, to?, accountCode?, limit? (1-500, default 50), offset? })` | `JournalEntry[]`, newest first |
| `getJournalEntry(id)` | `JournalEntry` |
| `createJournalEntry({ entry_date, description, reference?, lines: [{ account_code, debit_cents?, credit_cents?, memo? }], links?: [{ ref, label, href? }] }, req.user)` | `JournalEntry`. Amounts: number, bigint or digit string. Pass `req.user` to attribute it. `links` (Ledger ≥ 0.11.2) are saved in the same transaction. Invalid → throws (API answers 422). |
| `reverseJournalEntry(id, { entry_date?, description? }, req.user)` | the reversing `JournalEntry` |
| `linkJournalEntry(id, { ref, label, href? }, req.user)` | `JournalEntry` (Ledger ≥ 0.11.2). Links the entry to one of your records; the same `ref` again updates it. |
| `unlinkJournalEntry(id, ref)` | `true`, or `false` if there was no such link (only your own links) |
| `linkedEntries(ref?)` | `[{ entry_id, ref, label, href, reversed }]`: entries linked to that record (all of your links without `ref`) |
| `relateEntries(id, otherId, { note? }, req.user)` | `RelatedEntry[]` of `id` (Ledger ≥ 0.28.0). Links two journal entries to each other; the same pair again changes the note. |
| `unrelateEntries(id, otherId)` | `true`, or `false` if the two weren't linked (anyone's link) |
| `relatedEntries(id)` | `RelatedEntry[]`: every entry linked to that one, oldest first (at most 200) |
| `trialBalance({ asOf?, currency? })` | `{ as_of, rows: [{ account_code, account_name, account_type, currency, debit_cents, credit_cents }], totals: [{ currency, debit_cents, credit_cents }] }` |
| `balanceSheet({ asOf?, currency? })` | `{ as_of, currencies: [{ currency, assets, liabilities, equity: ReportLine[], net_income_cents, total_assets_cents, total_liabilities_cents, total_equity_cents, balanced }] }` |
| `incomeStatement({ from?, to?, currency? })` | `{ from, to, currencies: [{ currency, revenue, expenses: ReportLine[], total_revenue_cents, total_expenses_cents, net_income_cents }] }` |

Dates are `"YYYY-MM-DD"` strings. `ReportLine = { account_code, account_name, amount_cents }` (natural sign).

`Account = { code, name, type, currency, description, is_active, balance_cents, created_at, updated_at }`

`JournalEntry = { id, entry_date, description, reference, reverses_id, reversed_by_id, import_id, created_by, posted_at, totals: [{ currency, amount_cents }], lines: [{ id, line_number, account_code, account_name, currency, debit_cents, credit_cents, memo }], links: [{ module_id, ref, label, href, created_at }] }`

**Links** (Ledger ≥ 0.11.2): link each entry you post to the record it came
from (an invoice, a bank line, a bill): `ref` is your own key
(`"invoice:31"`, ≤ 200 chars), `label` what people see (`"Invoice 31 ·
Acme"`), `href` where it opens in Ledger (`/apps/<id>?invoice=31`, optional).
Ledger shows them on the entry and in the journal. Use `linkedEntries(ref)` to
find a record's entries (e.g. to see whether an invoice was posted or
reversed) instead of storing entry ids only in your own tables.

**Linked entries** (Ledger ≥ 0.28.0): an entry's page lists every entry
linked to it, and `getJournalEntry(id)` carries them as `related`.

`RelatedEntry = { id, entry_date, description, reference, totals, tags, reversed, direct, why: [{ kind, note, module_id, set_by, label, href, through }] }`

`why[].kind` is `"linked"` (the two entries were linked to each other, by a
person or with `relateEntries`; `note`, `module_id` or `set_by` say what and
by whom), `"chain"` (linked to the linked entry `through`), `"record"` (both
are linked to the same `ref` of the same module; `label`, `href`) or
`"reverses"` / `"reversed_by"`. `direct` is true when the two are linked to
each other, which `unrelateEntries` can take off. Entries you link to one
record (`invoice:31`: the invoice and each payment) already show with each
other; use `relateEntries` for entries that belong together without a
record in common (a payment and the bill another module posted, a
transfer's two halves, a refund and its sale). It says the entries belong
together, nothing more: paid, billed and overdue stay tags.

### Settings (manifest `settings`, Ledger ≥ 0.9.0)

Put all configuration (API keys, account codes, options) in the manifest's
`settings.fields`; Ledger renders a form on the module's own tab under
Settings, validates and stores it. Don't build your own settings screen.

- Field: `{ key, label?, type?, help?, required?, default?, options?, min?, max? }`.
  `key` `^[a-z][a-z0-9_]{0,39}$`; `type` one of `text` (≤500, one line),
  `textarea` (≤10000), `secret` (≤2000, write-only in the UI, no default),
  `number` (`min`/`max`), `boolean`, `select` (`options`: strings or
  `{ value, label }`). At most 50 fields.
- Optional `settings.page`: a file in `ui/` shown in an iframe below the
  form, only for things a form can't do.
- Ledger ≥ 0.19.8 field kinds for a tidy page: `"type": "account"` (a
  picker of accounts; value is the code; optional `"currency": "CAD"`,
  `"account_types": ["asset"]`; use it for EVERY account setting, never a
  text box for a code), `"type": "heading"` (`label`, `help`; a title between
  groups, no value), and `"show_if": { "key": "other_field", "equals": v }`
  (or `"in": [...]`) to show a field or heading only when it applies (e.g.
  server details only when "own server" is chosen). Short labels; put the
  explanation in the heading's or tab's `help`.
- Optional `settings.tabs` (Ledger ≥ 0.19.6) splits the module's settings
  page into its own tabs: `[{ "id": "accounts", "label": "Accounts",
  "help"?: "…", "page"?: "file-in-ui.html" }]` (≤ 12; id lowercase, digits,
  `-`). A field joins a tab with `"tab": "<id>"`; without it, the first tab.
  Each tab needs a field or a `page`, and saves only its own fields. Link to
  one with `/settings/m/<id>?tab=<tab id>` (`target="_top"`). Use tabs once
  a module has more than about eight settings or distinct groups (general,
  accounts, email, templates); don't build your own tab strip inside
  `settings.page`.

```js
const s = await ctx.settings.get();        // { company_name: "...", payment_days: 30, smtp_password: "..." } (defaults filled in; may be null/"" if unset)
await ctx.settings.set({ payment_days: 15 }); // validated; throws on bad values
ctx.settings.onChange((values) => { /* react to the user saving */ });
```

Read settings on each request (cheap) rather than caching at startup, or use
`onChange`. Handle missing required values gracefully (return 409 with "Set
the company name under Settings → <module name>").

### ctx.dashboard (Ledger ≥ 0.8.0)

Items belong to the module; `key` (1-100 chars) is your own id; posting the
same key again updates instead of duplicating.

```js
await ctx.dashboard.notify({ key: "overdue", title: "2 invoices are overdue", body: "Acme (#28), Globex (#30)",
	level: "warning" /* info|success|warning|danger */, link: "/apps/invoicing", expiresAt: "2026-12-01T00:00:00Z" });
await ctx.dashboard.todo({ key: "inv-31", title: "Send invoice 31", body: "", due: "2026-10-31", link: "/apps/invoicing" });
await ctx.dashboard.complete("inv-31"); // → boolean
await ctx.dashboard.reopen("inv-31");
await ctx.dashboard.dismiss("overdue");
await ctx.dashboard.remove("inv-31");               // remove(key, "notification") for notifications
await ctx.dashboard.list({ kind: "todo", open: true }); // → items
```

title 1-200 chars, body ≤ 2000 (plain text), link must be a path inside
Ledger starting with `/` (your page is `/apps/<id>`; a query string such as
`/apps/<id>?invoice=31` reaches your page as `location.search`, Ledger ≥ 0.10.1). A dismissed
notification reappears only if re-posted with a different title/body.
Notification without `key` → always a new one. There is no timer API: post
items from route handlers or from `register` (startup); a `setInterval` in
`register` is allowed for periodic checks (keep it light, `unref()` it).

## 4. migrations/NNN_name.sql

- Run **once each**, in file-name order, each in a transaction, as the
  module's own DB role, with `search_path` = the module's schema. Write
  `CREATE TABLE invoices (...)` (unqualified) — it lands in `mod_<id>`.
- No `BEGIN`/`COMMIT`, no `CREATE SCHEMA`, no `GRANT`s needed (Ledger grants
  itself read/write on everything you create, including sequences).
- Don't alter Ledger's tables or add foreign keys to them (`public.*`);
  store account codes / entry ids as plain columns.
- Never edit a released migration; add `002_...sql`. Removing the module
  keeps its data.

```sql
CREATE TABLE invoices (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    customer    TEXT        NOT NULL CHECK (length(btrim(customer)) BETWEEN 1 AND 200),
    total_cents BIGINT      NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
    currency    TEXT        NOT NULL DEFAULT 'CAD' CHECK (currency IN ('CAD', 'USD')),
    entry_id    BIGINT,                      -- journal entry posted for it, if any
    created_by  TEXT        NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

## 5. ui/

- Served at `/m/<id>/` and shown in an iframe inside Ledger (next to the
  sidebar, or in a side-by-side pane). Same origin, so `fetch` to
  `/api/v1/m/<id>/...` carries the user's login automatically. Ledger's own
  API (`/api/v1/accounts`, `/api/v1/journal-entries`, `/api/v1/reports/...`)
  is also callable the same way.
- POST/PUT/PATCH/DELETE must be same-origin `fetch` with
  `Content-Type: application/json` (cross-site requests are rejected).
- Errors come back as `{ "error": { "code": "...", "message": "...", "details": [{ "field", "message" }] } }`.
- A path without a file extension serves `index.html` (client-side routing
  works). Use relative or `/m/<id>/` URLs for assets.
- Plain HTML/CSS/JS in one `index.html` is preferred. No external CDNs
  needed; keep it self-contained.
- Match Ledger's look: system-ui font, 15px, 6px radius, borders
  `#dde1e6`, accent `#1f6feb`, background white; dark mode via
  `@media (prefers-color-scheme: dark)` (bg `#171b21`, text `#e3e7ec`,
  muted `#97a1ad`, border `#2c333c`, accent `#4c8dff`). Must work from
  ~260px wide (panes) up to full width.
- Show money as `(cents / 100).toLocaleString(undefined, { minimumFractionDigits: 2 })` plus the currency code.
- Ledger draws the window around the page (rounded, with a gap around it):
  don't add an outer border, margin or rounded frame of your own, and let
  the page fill the frame.
- No back buttons (Ledger 0.35.4): keep the view in the address after `#`
  (`#/invoices/31`), show it on load and on `hashchange`, open views with
  `<a href="#/…">` or `location.hash = …`. Ledger mirrors it in its own
  address (`/apps/<id>#/invoices/31`), so the Back button in Ledger's
  sidebar steps through the module's views, and reloads and links open the
  same view. Never add a "Back" or "← List" button; the title of the module's window (its name) is a link to its first view when the page is on another one (Ledger 0.35.5), so no "Home" link either. With nothing after
  `#`, show the first view (or what the query asks for) without changing
  the address, and never change the address in answer to a `hashchange`
  (Back would get stuck).
- Ledger adds `/ledger-ui.js` to every HTML page it serves from `ui/`
  (Ledger 0.24.0): table columns (`th`) and text fields and dropdowns can
  be resized by dragging their right edge, remembered per page. Use real
  `<table>`/`<th>` for lists and real `<input>`/`<select>` for fields so this
  works; put `data-no-resize` on an element to leave it and what is inside
  it alone.
- **Forms fill themselves in from the rate items**: set
  `data-ledger-entry="<journal entry id>"` on a form and
  `data-ledger-fill="description" | "quantity" | "unit" | "rate" |
  "rate_cents" | "amount" | "amount_cents" | "date"` on its fields. They
  take the entry's first item, or item n inside an element with
  `data-ledger-item="n"` (one per line). Empty fields are filled (with
  `input`/`change` events) when the attribute is set or changes; add
  `data-ledger-overwrite` to replace what is there. The form also gets a
  `ledger-rate` event (`event.detail`: first item or null) and a
  `ledger-items` event (all of them); `await LedgerUI.rateOf(entryId)` /
  `LedgerUI.itemsOf(entryId)` return them directly.
- Every account dropdown (categorizing transactions, choosing accounts in
  settings-like forms) ends with **"+ New account…"** that calls
  `newAccount()` below, then adds the account to the list and selects it.
  Prefill what you know (e.g. `{ name: "Coffee shops", type: "expense",
  currency: "CAD" }`). Hide it for viewers (`req.user.role`).

```js
// "+ New account…" in your account dropdowns (Ledger ≥ 0.11.3): Ledger opens its
// New account dialog over your page (nothing typed is lost) and answers with the account.
function newAccount(defaults = {}) {
	const id = crypto.randomUUID();
	return new Promise((resolve) => {
		addEventListener("message", function on(e) {
			if (e.origin !== location.origin || e.data?.type !== "ledger-new-account-result" || e.data.id !== id) return;
			removeEventListener("message", on);
			resolve(e.data.account); // { code, name, type, currency, ... } or null (cancelled / viewer)
		});
		parent.postMessage({ type: "ledger-new-account", id, defaults }, location.origin); // defaults: { name, type, currency, code, description }
	});
}
```

```js
const api = (path, opts = {}) =>
	fetch(`/api/v1/m/invoicing${path}`, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers || {}) } })
		.then(async (r) => {
			if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error?.message || r.statusText);
			return r.status === 204 ? null : r.json();
		});
```

### ctx.llm (Ledger ≥ 0.10.0)

**Never call an AI API yourself and never ask for an AI API key in your
settings.** The admin sets up LLM connections under Settings → LLM API and
ticks which modules may use them; keys never reach modules. A connection can
be any provider (Ledger ≥ 0.18.2: Anthropic, OpenAI, Gemini, OpenRouter,
Mistral, Groq, Ollama, any OpenAI-compatible server), so **stay
provider-neutral**: never branch on `status().provider` or a model name,
keep provider names out of prompts and UI text, and go by `configured`,
`images.configured` and `readsPdf` (false: PDFs in `documents` are not
sent, so include their text in the prompt). `json()` returns parsed JSON
from every provider but not every server enforces the schema: validate
`data`. Since Ledger 0.11.2 there can be
several connections: one for text and one for images and documents (e.g. a
local vision model). Requests with `images` or `documents` go to the
connection for images, others to the one for text; `connection: "<id>"`
picks one by id.

```js
const st = await ctx.llm.status();
// { configured, allowed, provider, model, readsPdf, images: { configured, provider, model }, connections: [{ id, name, uses, provider, model }] }
const { text } = await ctx.llm.complete({ system: "…", prompt: "…", maxTokens: 800 });
const { data } = await ctx.llm.json({ system: "…", prompt: "…", schema: { type: "object", properties: { … }, required: [ … ] } });
// also: messages: [{ role: "user" | "assistant", content }], documents: [{ media_type: "application/pdf", data: base64, name }]
//       images: [{ media_type: "image/png" | "image/jpeg" | "image/gif" | "image/webp", data: base64 }] (≤ 20; Ledger ≥ 0.11.2)
//       connection: "vision" (a connection id) or "text" / "images"
// result: { text, data?, model, usage: { input_tokens, output_tokens } }
```

Errors are `HttpError`s (409 not set up, 403 module not allowed, 502 provider
failed, 422 declined) whose messages tell the user where to fix it. Let them
propagate from route handlers, or catch them and show `status()` in the UI
("Ask an admin to allow <module> under Settings → LLM API"). Batch work (e.g. 40
transactions per call) rather than one call per item. Use `json()` with a
strict schema for anything the code parses.

**Human approval.** AI output is a suggestion, never an action. Anything
`ctx.llm` decides (an entry to post or reverse, an email to send, a record
to change or delete, a file to mark done, an outside call) is stored as a
pending suggestion with what it would do and why, shown in the UI, and
carried out only when a user with the right role approves it (an explicit
POST from the UI, passing `req.user`); users can edit or reject it.
Background jobs and `onReceive` handlers may call the AI and store
suggestions, but never act on them. No "auto-approve" setting.

### Clearing accounts (Ledger ≥ 0.20.0)

An in-between account for when the two sides of something are posted at
different times or by different modules (a sale and its payout, wages
accrued and paid, a transfer in transit). Its balance should return to zero.

```js
const c = await ctx.ledger.clearingAccount({ key: "card_payouts", name: "Card payouts in transit", currency: "CAD", type?: "asset" | "liability" });
// → the Account (kind "clearing", module_id, module_key); made on first call, the same one after. One per key + currency.
const all = await ctx.ledger.clearingAccounts(); // every module's: find another module's by module_id + module_key
```

### Tags shared by all modules (Ledger 0.23.0)

```js
await ctx.tags.set(entryId, "billed", { note: "Invoice 12" }, req.user);
await ctx.tags.set(entryId, "customer", { entity_id });   // "customer"/"vendor" need entity_id
await ctx.tags.set(entryId, "paid");                      // takes "overdue" off
await ctx.tags.remove(entryId, "billed");
await ctx.tags.of(entryId);                               // [{ tag, entity, note, module_id, set_by, set_at }]
await ctx.tags.entries({ tag: "overdue", entity_id, from, to, limit }); // journal entries
ctx.tags.onChange((c) => {});                             // { entry_id, action: "set"|"removed", tag, tag_id (rate items), entity_id, module_id }
await ctx.tags.addRate(entryId, { description: "Labour", quantity: 7.5, unit: "hours", rate_cents: 8000 }, req.user); // Ledger 0.25.0: one item more
await ctx.tags.setRate(entryId, { id, description, quantity, unit, rate_cents }); // changes item `id` (Ledger 0.24.0 without description/id)
await ctx.tags.rates(entryId);                            // [{ id, description, quantity, unit, rate_cents, amount_cents }], several per entry
await ctx.tags.rate(entryId);                             // the first item, or null
await ctx.tags.removeRate(entryId, id);
await ctx.tags.setMany([12, 13, 14], "billed");           // many entries at once, all or none (≤ 500): { entries, changed }
await ctx.tags.removeMany([12, 13], "overdue");
```

Use these, and only these, for paid / billed / overdue and for which
customer or vendor an entry is with: not the module's own tables alone, not
entry links. Tags belong to the entry: another module or a person may set
or remove them, so listen with `onChange` (skip `module_id === ctx.id`) and
keep the module's record in line with the tag. Every entry also has `tags`
when read through `ctx.ledger`.

**Rate and quantity (tag `rate`, Ledger 0.24.0)**: when the module posts
something counted (hours worked, kilometres, litres, items), tag the entry
with its quantity, unit and price per unit (`setRate`). When a form starts
from an existing entry (an invoice line from hours, a bill line from a
delivery), read the rate (`ctx.tags.rate`, or in the page with
`data-ledger-entry` below) and fill the quantity, unit and rate in instead
of asking again. `rate_cents` is in the entry's currency; at least one of
quantity and rate is set; `quantity` has up to 4 decimals.

### Root mode (Ledger 0.21.1)

```js
req.user.root                                  // true while the admin asking has root mode on
await ctx.root.remove(req, "invoices", id, "Sales: deleted invoice 12");        // delete one row of the module's own table (needs an id column)
await ctx.root.update(req, "invoices", id, { status: "draft" }, "summary?");   // change any columns but id
ctx.root.onCheck(async () => ["invoice 12 is sent but has no lines"]);          // problems that keep root mode from being left; [] when sound
```

In root mode the module lets the admin delete or change ANY of its records,
also the ones it normally protects, and always through `ctx.root` (403
without root), never its own DELETE/UPDATE: Ledger keeps the row and puts it
back when the action or the whole root session is reversed. Delete rows that
hang off a row first (cascaded rows are not kept). Don't post or reverse
journal entries on a root delete. In root mode an entry may be unbalanced or
have one line for a while, and entries, accounts and users can disappear and
come back with the same ids: never fail on that.

Always call `clearingAccount` and use `c.code` at the time of posting; never
store the code (people can renumber it). Post one side to it in one balanced
entry and the clearing side in a later balanced entry. Don't use one as a
dumping ground: whatever goes in must have something that will clear it.
Never create the account with `createAccount` and a hard-coded code.

### Account codes can change (Ledger ≥ 0.19.3)

A person can renumber an account. Ledger then rewrites the old code where a
module keeps it: text **columns** named `account_code`, `*_account_code` or
`*_account` in the module's tables, and text **settings** whose key contains
`account`. Always name them so, never store a code inside JSON or other
text, never cache codes across requests, and never copy an account's name
or code where it could go stale (join or call `ctx.ledger.getAccount`).
`ctx.ledger.onAccountCodeChanged(({ old_code, new_code }) => …)` is for
anything else.

### ctx.documents: the one file store (any file since Ledger 0.27.0)

**Modules keep no files of their own.** Every file a module receives, makes
or keeps, of any type (PDFs and scans, CSV/OFX/QFX statements, saved emails,
spreadsheets, exports, attachments), is filed here, and the module's tables
hold only the document's `id`. Since Ledger 0.27.0 this is enforced:

- no file bytes in the module's tables: a module built for 0.27.0
  (`"ledger": ">=0.27.0"`) that has a binary (`bytea`) column in its schema
  is not started ("Failed to load: keeps files in its own tables …"). A
  module that still holds bytes moves them while it is built for an older
  Ledger (its code files each one with `ctx.documents.ensure`); the version
  built for 0.27.0 then drops the column in a migration that refuses to run
  (`RAISE EXCEPTION` in a `DO` block) while any row still has bytes;
- no folder of its own: `ctx.storage.put` answers 410 (see `ctx.storage`);
- nothing written to disk except temporary files under `os.tmpdir()`
  (assembling an upload that arrives in pieces, say) that are deleted once
  the file is in the store;
- an upload box in the module's page files what it gets with `add` (or the
  page posts it to Ledger's own `POST /api/v1/documents`, multipart field
  `file` plus `kind`, and passes the returned id to the module).

A file taken in (uploaded, fetched from mail, downloaded) is filed with
`origin: "imported"`; one the module makes (invoice, report, export) with
`origin: "created"`. People manage them all on Ledger's Documents page;
files are on the data share and in backups.

```js
const { data, total } = await ctx.documents.list({ kind?: "receipt" | "bill" | "statement" | "invoice" | "other", origin?: "imported" | "created", source?, year?, entity_id?, account_code?, q?,
  tag?: "paid", extracted?: false, content_type?: "text/csv" | "image/*", unmarked?: true, limit?: 100, offset? });
// doc: { id, kind, origin, source ("user" | module id), title, filename, path, content_type, size_bytes, sha256,
//        doc_date ("YYYY-MM-DD" | null), entity_id, entity_name, account_code, account_name, note, added_by, created_at, updated_at, url,
//        reconciled, marks: [{ module, status, note }], tags: [{ tag, note, module_id, set_by, set_at }],
//        extracted: null | { module_id, extracted_at, updated_at, keys: ["type", "total_cents", …], has_text, url } }
const doc = await ctx.documents.get(id);     // 404 if none
const buf = await ctx.documents.read(id);    // Buffer; 404 if the file is missing
const made = await ctx.documents.add({ kind, filename, data: Buffer, origin?: "created" (default) | "imported", title?, doc_date?, entity_id?, account_code?, note?, content_type? }, req.user);
const { document, added } = await ctx.documents.ensure({ …same… }, req.user); // files it, or returns the document that already holds the same bytes
await ctx.documents.ensure({ … }, null, { announce: false }); // (add too) file it without telling other modules' onAdded: only for moving already-handled files into the store
await ctx.documents.update(id, { kind?, title?, doc_date?, entity_id?, account_code?, note? }); // any document, also one a person or another module added: change only what the module knows better
await ctx.documents.remove(id);              // only documents this module added (else 403)
await ctx.documents.mark(id, "done" | "skipped", note?);   // this module's own "handled it"; list({ unmarked: true }) then leaves it out
await ctx.documents.unmark(id);
ctx.documents.url(id);                       // href / iframe src for a logged-in user (?download=1 to download)
ctx.documents.onAdded((doc) => { … });       // a person or another module added one (not this module's own)
ctx.documents.maxBytes;                      // 100 MB
```

- **Any file type.** What a file is comes from its bytes (PDF, PNG, JPEG,
  GIF, WebP), then from its name's extension (`.csv`, `.ofx`, `.qfx`, `.eml`,
  `.xlsx`, `.json`, …), then from `content_type` if you give one, else
  `application/octet-stream`. A name that says PDF or picture is not believed
  unless the bytes agree. PDFs, pictures and plain text/CSV open in the
  browser at `url`; everything else downloads (nothing is ever run as a page).
- `kind` is the folder: `receipt`, `bill` (a vendor's bill, Ledger ≥
  0.40.0; before that bills were `invoice`), `statement`, `invoice` (a
  customer's invoice) or `other`. Use tags for anything finer. A document
  attached to a bill (`ctx.bills`, `document_id`) is filed as `bill` by
  Ledger; documents carry `bill_id`, the bill they are attached to.
- The same bytes twice answer 409 (`err.document_id` is the document that has
  them); `ensure` does that for you. Never store a second copy.
- `account_code` (Ledger ≥ 0.19.1) is the bank, card or loan account a
  statement belongs to: set it when adding a statement, filter by it
  (`"none"` = not set yet), never guess it. `reconciled` (≥ 0.19.4) is true
  on a statement an account has been reconciled against.
- Runs in the request's organization; in background jobs use
  `ctx.orgs.forEach`. In `onAdded` only queue work; a person approves what
  comes of it.

#### Tags on files (Ledger 0.27.0): `ctx.documents.tags`

One tag system for files, shared by Ledger and every module, the same shape
as the tags on journal entries (`ctx.tags`). A tag is on the document, not
owned by who set it: any module or a person (on the Documents page) can set
it or take it off, and everyone sees it.

```js
await ctx.documents.tags.set(id, "posted", { note: "entry 12" }, req.user); // → the document's tags
await ctx.documents.tags.set(id, "paid");            // takes "overdue" off
await ctx.documents.tags.remove(id, "billed");
await ctx.documents.tags.of(id);                     // [{ tag, note, module_id, set_by, set_at }]
await ctx.documents.tags.setMany([4, 5, 6], "posted");   // all or none (≤ 500): { documents, changed }
await ctx.documents.tags.removeMany([4, 5], "overdue");
ctx.documents.tags.onChange((c) => {});              // { document_id, action: "set" | "removed", tag, module_id }
ctx.documents.tags.standard;                         // ["extracted", "posted", "paid", "billed", "overdue"]
await ctx.documents.list({ tag: "overdue" });
```

Standard tags, meaning the same to every module: `extracted` (its data has
been read out: below), `posted` (it is in the books: an entry was posted
from it; put the entry in the note), `paid`, `billed`, `overdue`. Other tags
are lowercase words (`^[a-z][a-z0-9_-]{0,39}$`); choose ones another module
could use. Who a file is with is the document's `entity_id`, not a tag.
Keep the module's own record in line with the tags (`onChange`, skipping
`module_id === ctx.id`), as with entry tags.

#### Extracted data: read a file once (Ledger 0.27.0)

**Before reading, parsing or sending a file to the AI, check whether that
has been done.** A document whose data was read out carries the tag
`extracted` and `doc.extracted` (who read it, which keys, where); the data
itself is kept by Ledger with the document, for every module:

```js
const x = await ctx.documents.extracted(id);
// null, or { document_id, data: { … }, text: "…" | null, module_id, extracted_by, extracted_at, updated_at, keys, has_text, url }
if (!x?.data.transactions) {
	const transactions = await readThem(await ctx.documents.read(id));
	await ctx.documents.setExtracted(id, { data: { type: "statement", currency: "CAD", transactions }, text? }, req.user);
}
await ctx.documents.clearExtracted(id);              // forget it (also: taking the tag "extracted" off), so it is read again
await ctx.documents.list({ extracted: false });      // files nobody has read yet
```

- `setExtracted` **merges** `data` into what is there key by key (a key set
  to `null` is removed), so a module adds what it read (`transactions`) to
  what another read (`vendor`, `total_cents`); `replace: true` starts over.
  `text` is the file's plain text (OCR, PDF text), kept beside the data.
  At most 2 MB of JSON and 5 million characters of text.
- Use these keys so modules understand each other (all optional; money in
  integer cents, dates `YYYY-MM-DD`, money out negative in `transactions`):
  `type` (`"receipt" | "bill" | "invoice" | "statement" | "transactions" | …`),
  `vendor`, `customer`, `entity_id`, `number`, `date`, `due_date`, `currency`,
  `subtotal_cents`, `tax_cents`, `total_cents`,
  `items: [{ description, quantity, unit, rate_cents, amount_cents }]`,
  `account: { name, number_last4, account_code }`, `period: { from, to }`,
  `opening_balance_cents`, `closing_balance_cents`,
  `transactions: [{ date, description, amount_cents, balance_cents? }]`.
  Anything else of the module's own goes under a key named after the module.
- What a deterministic parser read (CSV, OFX, a PDF's text) is saved straight
  away. What the **AI** read is a suggestion: save it as extracted only after
  a person approved it (corrected or not), like every other AI result.
- The tag `extracted` can't be set by hand (422): it is there exactly while
  the document has an extraction. The page reads it at `doc.extracted.url`
  (`GET /api/v1/documents/<id>/extracted`, 404 when there is none).

### ctx.mail (Ledger ≥ 0.18.3)

**Use this for mail, not `ctx.gmail`, and never your own IMAP, SMTP or
OAuth.** It is whichever mailbox the admin connected: the IMAP/SMTP account
under Settings → Mail (Proton Mail via Proton Mail Bridge, or any other) if
there is one, else Gmail. The admin allows each module to read and,
separately, to send.

```js
const st = await ctx.mail.status(); // { connected, kind: "imap" | "gmail" | null, account, canRead, canSend }
const { messages } = await ctx.mail.search({ from?, to?, subject?, text?, since?: "YYYY-MM-DD", before?: "YYYY-MM-DD", max?: 25 }); // newest first, max ≤ 100
// messages: [{ id, date (ISO), from, to, subject, snippet }]  (snippet "" over IMAP; no Gmail query syntax, labels or threads)
const m = await ctx.mail.message(id);   // { …, cc, text, html, attachments: [{ attachmentId, filename, mimeType, size }] }
const buf = await ctx.mail.attachment(m.id, m.attachments[0].attachmentId); // Buffer
const raw = await ctx.mail.raw(id);      // Buffer (RFC 822)
await ctx.mail.send({ to, cc?, bcc?, replyTo?, subject, text?, html?, attachments?: [{ filename, contentType?, content: Buffer }] }); // → { id }
```

Ids are opaque and tied to the mailbox in use; a stored id can answer 404
later (the mailbox changed or was renumbered): handle it. Reading never marks
mail read. Errors: 409 not set up, 403 not allowed, 404, 422, 502.

### ctx.docwiki (Ledger ≥ 0.44.0)

DocWiki is the owner's document archive (mastifdogo/DMS), connected under
Settings → DocWiki; Ledger copies its Documents there by itself. `ctx.docwiki`
is for a file that should go to DocWiki **instead of** Ledger, e.g. a scan
that isn't for the books: send it, then don't file it in Documents (or remove
the document you filed). The admin allows each module under Settings →
DocWiki; never ask for DocWiki's address or a token of your own. Feature-detect
with `if (ctx.docwiki)` to keep `"ledger"` lower.

```js
const st = await ctx.docwiki.status(); // { configured, allowed, url, types: ["application/pdf", "image/jpeg", …] }
const r = await ctx.docwiki.send({ filename, data: Buffer, content_type: "application/pdf", local_only? }); // → { id, duplicate, url }
```

`url` is the document's page in DocWiki (open it in a new tab; a browser
needs DocWiki's certificate installed). `duplicate: true` is a success: DocWiki
had that file already. `local_only: true` keeps it away from Claude there.
Errors: 409 not set up, 403 not allowed, 422 a type DocWiki doesn't take
(only PDFs and pictures), 413 too large, **503 try again later** (DocWiki or
its NAS away: keep the file and say so, never drop it), 502 any other refusal.

### ctx.gmail (Ledger ≥ 0.10.0)

**Never implement OAuth, IMAP or an Apps Script bridge for Gmail.** The admin
connects one account under Settings → Mail → Gmail and allows each module to read
and/or send.

```js
const st = await ctx.gmail.status(); // { connected, account, canRead, canSend } for this module
const { messages, nextPageToken } = await ctx.gmail.search("from:bills@ newer_than:30d has:attachment", { max: 25, pageToken });
// messages: [{ id, threadId, date (ISO), from, to, subject, snippet, labels }], newest first
const m = await ctx.gmail.message(id);   // { …, cc, text, html, attachments: [{ attachmentId, filename, mimeType, size }] }
const buf = await ctx.gmail.attachment(m.id, m.attachments[0].attachmentId); // Buffer
const raw = await ctx.gmail.raw(id);      // Buffer (RFC 822), for your own MIME parsing
await ctx.gmail.send({ to, cc?, bcc?, replyTo?, subject, text?, html?, attachments?: [{ filename, contentType?, content: Buffer }], threadId? }); // → { id, threadId }
```

Remember which message ids you've processed (in your own table) instead of
relying on read/unread state; the access is read-only. Errors as for `ctx.llm`.

### ctx.search (Ledger ≥ 0.10.0)

```js
ctx.search.provide(async (query, { limit, user }) => [{ title: "Invoice 31", subtitle: "Acme Corp · $4,200.00", href: "/apps/<id>?invoice=31" }]);
```

Return at most `limit` results; `href` must start with `/` (`/apps/<id>?…`
passes the query string to your page, Ledger ≥ 0.10.1); answer within 2 s
(parameterized `ILIKE` on indexed columns).

### ctx.files (Ledger ≥ 0.11.0)

Modules hand each other files labelled `transaction`, `receipt`,
`statement` or `bill`, without posting anything: e.g. a module that takes
files in passes a bank statement to a module that sorts statements into
entries. **The file is a document** (Ledger 0.27.0): hand over a document by
its id (`send({ to, kind, document_id })`, no copy is made), or give `data`
and Ledger files it in Documents first; either way the summary has
`document_id`, and what was already read out of it travels with it
(`ctx.documents.extracted(summary.document_id)`). The
receiver lists the kinds it takes in its manifest (`"files": {"accepts": […]}`).
Since Ledger 0.12.0 there are also `customer` and `vendor` lists (CSV). Ledger
itself sends them (sender `"ledger"`) when someone migrates from other
bookkeeping software under Settings → Import & export → Migrate: `meta` is
`{ header_row, columns: { name, email?, phone? } (the file's column names), headers, rows, source }`.
A module that keeps customers or vendors should accept them, show what it
would add for the user to approve, then mark the file `done`.

```js
ctx.files.targets("statement");            // → [{ id, name, version, accepts }] the other running modules that take statements (no kind: every one that takes files)
const f = await ctx.files.send({ to: "autosort", kind: "statement", document_id: 31, meta: { account_code: "1000" }, note: "October" }, req.user); // → summary
// or with bytes, which are filed in Documents first: { to, kind, filename: "oct.csv", data: buffer, contentType: "text/csv", … }
await ctx.files.outbox({ status, kind, limit });  // what this module sent → [summary]

// Receiving side
ctx.files.onReceive((summary) => { /* queue work; don't block */ });
await ctx.files.inbox({ status: "new", kind, limit }); // → [summary]
const file = await ctx.files.get(id);      // → { ...summary, data: Buffer } (sender or recipient)
await ctx.files.update(id, { status: "done", result: "12 transactions imported" }); // recipient only
await ctx.files.remove(id);                // recipient any time; sender while status is "new"
```

Summary: `{ id, sender, recipient, kind, filename, content_type,
size_bytes, sha256, document_id, meta, note, status, result, sent_by,
created_at, updated_at }`; `status` is `new`, `accepted`, `done` or
`rejected`. `data` is a Buffer, Uint8Array or base64 text, at most 100 MB;
`meta` ≤ 16 KB as JSON. `document_id` is null only when the document was
deleted since (then `get` answers 404). Sending to a module that isn't running or doesn't accept the kind
answers 409. Files belong to the organization the request works in.

### ctx.entities (Ledger ≥ 0.16.0)

Customers and vendors: **one list shared by Ledger and every module**, per
organization. An entity is a customer, a vendor, or both. Use it instead of
a names table of your own, so the same business isn't kept under three
spellings: keep only the entity's `id` in your tables (plus what is yours,
e.g. payment terms).

```js
await ctx.entities.list({ role: "vendor", q: "hyd", includeInactive: false }); // → [entity], by name
await ctx.entities.get(id);                 // → entity (404 if none)
await ctx.entities.find("hydro one");       // → entity or null (name, any capitals)
await ctx.entities.create({ name, is_customer?, is_vendor?, email?, phone?, address?, notes? }); // 409 if the name exists
await ctx.entities.update(id, { is_customer: true, phone: "555-0100", is_active: false });
await ctx.entities.ensure("Hydro One", "vendor", { email }); // finds it, adds the role or creates it → entity
```

Entity: `{ id, name, is_customer, is_vendor, email, phone, address, notes,
is_active, created_at, updated_at }`. Names are unique whatever the
capitals. Entities are never deleted, only made inactive (entries point at
them). Pass `entity_id` in `ctx.ledger.createJournalEntry({ …, entity_id })`
to record who an entry is with; entries come back with `entity: { id, name }`
or `null`. People manage the list under Entities in the sidebar. Modules
hand each other entity lists as files of kind `entity` (`ctx.files`, with
`customer` and `vendor`): `meta.columns` may name a `role` column
("customer", "vendor" or "both").

### ctx.projects (Ledger ≥ 0.46.0)

Projects: **one list shared by Ledger and every module**, per organization,
like customers and vendors. A project is a piece of work, for one customer
(`entity_id`) or none (internal work). Invoices, quotes, logged hours and
costs belong to one by keeping the project's `id` in the module's own
tables; never keep a projects table of your own. People manage the list on
Ledger's Projects page.

```js
await ctx.projects.list({ entity_id, status: "active", q });  // → [project]; status "active" (default) | "closed" | "all"; entity_id 0: no customer
await ctx.projects.get(id);                                  // → project (404 if none)
await ctx.projects.find("Website", entityId);                // → project or null (name, any capitals; entityId null: no customer)
await ctx.projects.create({ name, entity_id?, code?, notes?, status? }); // 409 if the customer has one of that name
await ctx.projects.update(id, { name, entity_id, code, notes, status: "closed" });
await ctx.projects.ensure("Website", entityId, { code });     // finds it (opening a closed one again) or creates it
ctx.projects.onChange(({ project_id, action, module_id }) => …); // "created" | "updated", by anyone; skip module_id === ctx.id
```

Project: `{ id, name, entity_id, customer: { id, name } | null, code, notes,
status, module_id, created_at, updated_at }`. Names are unique per customer
(any capitals). Projects are closed, never deleted: keep showing a closed
project on what was recorded for it, but don't offer it for new work. The
customer must be an active entity that is a customer. A module that has its
own projects moves them across in a step the user approves (match by name
and customer with `find`, `ensure` the rest, keep the id), and reads names
and customers from `ctx.projects` from then on. Feature-detect
(`ctx.projects` is undefined before 0.46.0) to keep working on older Ledgers.

### ctx.storage: gone for new modules (Ledger 0.27.0)

Before 0.27.0 a module could keep files in a folder of its own. **It no
longer can**: every file goes in `ctx.documents`. For a module built for
0.27.0 or newer, `ctx.storage.put` answers 410. What remains is for moving
old files out:

```js
await ctx.storage.stat(path);                        // { path, size, content_type, modified_at, url } or null
for (const f of await ctx.storage.list("")) {        // [the same]
	const got = await ctx.storage.get(f.path);       // → { ...f, data: Buffer } or null
	const { document } = await ctx.documents.ensure({ kind: "other", filename: f.path.split("/").at(-1), data: got.data, origin: "imported" });
	/* store document.id where the path was */
	await ctx.storage.remove(f.path);
}
```

A module that used `ctx.storage` moves its files like this (a background
step at startup through `ctx.orgs.forEach`, a few at a time, safe to run
again), then drops the path column in a later migration. A module built for
an older Ledger keeps a working `put` until it is updated; Ledger's Modules
page flags it ("keeps files of its own: update it").

### ctx.imports (Ledger ≥ 0.13.2)

Gives the module an **Import from CSV** card on its page under Settings →
Modules. Ledger reads the file (any column names and order, a title row
above the headers, `;` or tab separators, UTF-16), matches columns to your
fields by name or with the AI (when an LLM API is set up), converts the
values, and shows the user a preview with your dry-run check before anything
is imported.

```js
ctx.imports.provide({
	label: "Customers",                         // "Import customers from CSV"
	description: "Contacts and opening balances.",
	fields: [                                   // 1–60; key: lowercase letters, digits, _
		{ key: "name", label: "Customer name", required: true },
		{ key: "email", label: "Email" },
		{ key: "balance", label: "Opening balance", type: "money" }, // text (default) | number | money | date | boolean
		{ key: "since", label: "Customer since", type: "date", help: "First invoice date" },
	],
	async handler(rows, { dryRun, user }) {
		// rows: [{ _row: 7, name: "Acme", email: null, balance: 120000, since: "2025-03-01" }]
		// money → integer cents (number), date → "YYYY-MM-DD", boolean → true/false, empty → null
		const errors = []; // [{ row: r._row, message: "Acme already exists" }]; in the dry run these block the import
		if (dryRun) return { summary: `Would add ${rows.length - errors.length} customers.`, errors }; // change nothing
		/* insert in one transaction */
		return { summary: `Added ${rows.length} customers.` };
	},
});
```

Rows whose values can't be read (or miss a required field) are left out and
listed for the user; the handler only gets good rows. The import runs only
after the user presses Import (bookkeepers and admins), and is refused if
your dry run returned errors. Throwing `ctx.HttpError(422, …)` shows your
message. Make the handler idempotent where you can (skip rows that already
exist and say so in `summary`).

### Organizations (Ledger ≥ 0.11.0)

A server can hold several organizations (a business, someone's personal
books), each with its own database: accounts, entries, files and **your
module's schema and data** are separate per organization. Each request runs
in the user's current organization, and `ctx.db`, `ctx.ledger`,
`ctx.dashboard`, `ctx.files`, `ctx.documents` and `ctx.search` follow it automatically: write
your module as if there were one set of books. `ctx.settings` is per
organization as well (Ledger ≥ 0.11.1): each organization's admins set its
values, `get()` returns the current organization's (defaults in a new one),
and `onChange` runs inside the organization that changed. `ctx.llm` and
`ctx.gmail` are server-wide.

**Listeners run inside the organization where the thing happened**
(`ctx.tags.onChange`, `ctx.documents.onAdded`, `ctx.documents.tags.onChange`,
`ctx.files.onReceive`, `ctx.settings.onChange`,
`ctx.ledger.onAccountCodeChanged`): `ctx.db` and the rest already point at
that organization's books. Never wrap a listener's work in
`ctx.orgs.forEach`: ids (entries, documents) are per organization, so the
same id in another organization is a different record.

Errors thrown by `ctx` carry `status` (404 not found, 409 conflict, 422
validation, or the `HttpError`'s own): go by `err.status`, not the message.

Background work (timers, startup) runs in the main books. To do it for every
organization:

```js
await ctx.orgs.forEach(async (org) => { /* ctx.db, ctx.ledger here use org's books */ }); // org: { id, name, kind }
await ctx.orgs.current();  // → { id, name, kind } of the request's organization (1 = main books)
await ctx.orgs.list();     // → [{ id, name, kind }]
```

`kind` is `business` or `personal`. Don't store organization ids in your own
tables to separate data: each organization's data is already in its own
database.

## 6. Security rules

- Parameterized SQL only (`$1`); never interpolate user input into SQL. Only
  `${ctx.schema}` may be interpolated.
- Validate every request body field (type, length, range) and answer 422
  with a clear message.
- Secrets (API keys for external services): declare a `secret` settings
  field; read it with `ctx.settings.get()`; never return it from your own
  endpoints; never log it.
- Outbound calls with global `fetch` and a timeout
  (`AbortSignal.timeout(10_000)`).
- Never write to the filesystem outside `os.tmpdir()`, and only temporary
  files there: every file that is kept goes in `ctx.documents`.
- No files in the module's tables (`bytea`) or in `ctx.storage`: Ledger
  ≥ 0.27.0 refuses both.

## 7. Publishing

1. Bump `version` in `ledger-module.json`.
2. `git tag v1.0.0 && git push origin v1.0.0`, then create a GitHub Release
   from the tag (not draft/pre-release).
3. In Ledger: Settings → Modules → enter `owner/repo` → Add. Updates install
   on Ledger's update schedule, with "Update modules now", or when the server
   starts if "Update when the server starts" is on (0.12.1). If Ledger fails
   to start after an install, it's rolled back automatically.

## 8. Checklist for your answer

- [ ] `ledger-module.json` valid per §2, `"ledger": ">=0.27.0"` for anything new (one file store, file tags, extracted data); older features: `">=0.9.1"` (`">=0.19.0"` for `ctx.documents` with PDFs only; `">=0.18.3"` for `ctx.mail`; `">=0.10.0"` if it uses `ctx.llm`, `ctx.gmail`, `ctx.search` or `req.user.role`; `">=0.11.0"` for `files`, `ctx.files`, `ctx.orgs` or `req.user.organization`; `">=0.13.2"` for `ctx.storage` or `ctx.imports`), with a drawn `nav.icon` that fits the module
- [ ] background jobs that touch the books run through `ctx.orgs.forEach` so every organization gets them
- [ ] configuration (API keys, options) declared as manifest `settings`, read with `ctx.settings.get()`
- [ ] AI through `ctx.llm` and Gmail through `ctx.gmail` (never your own keys/OAuth); README says to allow the module under Settings → LLM API / Gmail
- [ ] account dropdowns end with "+ New account…" (the `ledger-new-account` message, Ledger ≥ 0.11.3)
- [ ] entries posted from module records carry `links` (Ledger ≥ 0.11.2)
- [ ] every action an LLM proposes waits for a person to approve it (pending suggestions in the UI; nothing posted, sent or changed on AI output alone)
- [ ] searchable records exposed with `ctx.search.provide`
- [ ] every file the module receives, makes or keeps, of any type, is filed in Documents with `ctx.documents.add` / `ensure`, with only its id kept in module tables: no `bytea` columns, no `ctx.storage.put`, nothing kept on disk
- [ ] before reading a file (parsing it, or sending it to the AI) the module checks `ctx.documents.extracted(id)`; what it reads is saved with `setExtracted` (AI results only once a person approved them) under the shared keys; what the file is (posted, paid, billed, overdue) is said with `ctx.documents.tags`
- [ ] records people bring from elsewhere importable with `ctx.imports.provide`
- [ ] `server.mjs` default-exports `register(ctx)`, no imports except `node:*`
- [ ] tables schema-qualified with `${ctx.schema}` in queries
- [ ] survives a restore (Ledger ≥ 0.14.0): an organization's restore replaces the module's tables and the documents with a backup's (an uploaded dump: tables only, so a document's file can be missing: `read` answers 404) but keeps its current settings and the server's users; handle a row whose document, setting or external record no longer matches
- [ ] tables and columns have clear names: backups also save each module table as a readable CSV (Ledger ≥ 0.13.0); no secrets in tables (use `secret` settings); no binary (`bytea`) columns at all (0.27.0)
- [ ] money as integer cents, per currency, entries balanced per currency
- [ ] migrations unqualified, no BEGIN/COMMIT/GRANT
- [ ] `ui/index.html` self-contained, light + dark, narrow-width friendly, no outer frame (Ledger draws the window); lists in `<table>`/`<th>` and fields as `<input>`/`<select>` (resizable)
- [ ] README with what it does, which accounts it expects, and how to release
