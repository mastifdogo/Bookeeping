Fully vibe coded local bookkeeping software

# Bookeeping

Lightweight double-entry accounting web app, sized for a low-resource Proxmox LXC container.

| Layer    | Tech                                                             |
|----------|------------------------------------------------------------------|
| Backend  | Node.js 24 (TypeScript), `node:http`, `pg`, bundled to one file  |
| Database | PostgreSQL 13+                                                   |
| Frontend | SvelteKit 3 SPA (`adapter-static`), served by the backend        |
| Files    | CSV import/export in `/app/csv_data` (TrueNAS bind mount)        |
| Contract | [`api/openapi.yaml`](api/openapi.yaml)                           |

## Installation

### On Proxmox (one command)

`deploy/proxmox-deploy.sh` runs on the **Proxmox host** as root. It creates the
LXC container and installs everything inside it.

1. Download `ledger-<version>-linux-amd64.tar.gz` from a
   [GitHub Release](https://github.com/mastifdogo/Bookeeping/releases), or build
   one on a machine with Node.js 22.18+:

   ```sh
   make release        # dist/ledger-<version>-linux-amd64.tar.gz  (ARCH=arm64 for ARM)
   ```

   The tarball includes the Node.js runtime, so nothing else needs installing.

2. Copy the tarball to the Proxmox host, unpack it and run the script, pointing
   `--csv-path` at a directory on your TrueNAS mount:

   ```sh
   scp dist/ledger-*-linux-amd64.tar.gz root@proxmox:/root/
   ssh root@proxmox
   tar xzf ledger-*-linux-amd64.tar.gz && cd ledger-*-linux-amd64
   ./deploy/proxmox-deploy.sh --csv-path /mnt/pve/truenas/ledger
   ```

3. Open the URL it prints and log in with the admin username and the generated
   password (shown once; change it under **Settings**).

The script will:

- download the latest Debian 13 template if needed
- create an unprivileged container (`nesting=1`) with the CSV directory
  bind-mounted at `/app/csv_data`, owned by the mapped service UID (100990)
- install PostgreSQL (tuned for a small container), Ledger, the systemd service
  and the backup timer (backups go to the backup folder: see "Backups" below)
- create the database with a restricted app role, plus the admin user
- start everything and check `/api/v1/health` and that the share is writable

Common options (`--help` lists them all):

| Option | Purpose | Default |
|--------|---------|---------|
| `--csv-path DIR` | host directory to bind-mount (required) | — |
| `--ctid ID` | container ID | next free |
| `--hostname NAME` | container hostname | `ledger` |
| `--ip CIDR --gateway IP` | static address, e.g. `192.168.1.50/24` | DHCP |
| `--vlan TAG`, `--bridge NAME`, `--nameserver IP` | network | `vmbr0` |
| `--cores N --memory MB --disk GB --storage NAME` | sizing | 1, 512, 4, `local-lvm` |
| `--port N` | Ledger's own port, behind Caddy (visitors use 443) | `8080` |
| `--admin-user NAME` | first login user | `admin` |
| `--admin-password-file FILE` | use this password instead of generating one | generated |
| `--ssh-keys FILE` | authorized_keys for root in the container | none |
| `--no-chown` | leave CSV directory ownership alone (TrueNAS NFS "Mapall") | chown |
| `--release FILE` | release tarball to install | the unpacked release |
| `--dry-run` | print every command without running it | off |
| `-y` | don't ask for confirmation | ask |

Example with a static address:

```sh
./deploy/proxmox-deploy.sh --csv-path /mnt/pve/truenas/ledger \
  --ctid 120 --ip 192.168.1.50/24 --gateway 192.168.1.1 --admin-user alice
```

**Upgrading** to a new release backs up the database first, then keeps the
configuration and port:

```sh
./deploy/proxmox-deploy.sh --upgrade --ctid 120 --release ledger-<new>-linux-amd64.tar.gz
```

### As a Proxmox LXC template

**Download a ready-made one:** the
[LXC template release](https://github.com/mastifdogo/Bookeeping/releases/tag/lxc-template)
has a Debian 13 CT template (`debian-13-ledger_amd64.tar.zst`) with Ledger and
PostgreSQL pre-installed. Its name and URL stay the same from one Ledger
release to the next, so you only download it once: a container made from it
installs the latest Ledger release on its first boot. On the Proxmox host:

```sh
wget -P /var/lib/vz/template/cache \
  https://github.com/mastifdogo/Bookeeping/releases/download/lxc-template/debian-13-ledger_amd64.tar.zst
```

It then appears under **local → CT Templates**. The release's notes include
its SHA-256 checksum.

**Or build it yourself** (needs root and `apt install mmdebstrap zstd`):

```sh
make lxc-template                 # dist/debian-13-ledger_<version>_amd64.tar.zst
make lxc-template SUITE=bookworm  # Debian 12 instead; ARCH=arm64 for ARM
```

Upload it under **CT Templates**, create an unprivileged container with
nesting enabled, add the CSV bind mount
(`pct set <ctid> -mp0 /mnt/pve/truenas/ledger,mp=/app/csv_data`) and start it.
On first boot each container creates its own database, database password and
`admin` login with a generated password: read it on the Proxmox host with
`pct exec <ctid> -- cat /root/ledger-admin-password`. Ledger then asks you to
choose your own password or 4-digit passcode. Details are in
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#alternative-a-ready-made-lxc-template).

### On any Debian/Ubuntu host or container

Without Proxmox, run the steps the script automates yourself, as root, from
the unpacked release:

```sh
apt install -y curl ca-certificates
sh deploy/pgdg.sh && apt update && apt install -y postgresql-18   # PostgreSQL 18 (Debian 13's own is 17)
sh deploy/install.sh                                  # user, program, systemd units, /etc/ledger/ledger.env
cp /usr/local/share/ledger/postgresql-lowmem.conf /etc/postgresql/*/main/conf.d/ledger.conf
systemctl restart postgresql
sh /usr/local/share/ledger/setup-db.sh                # roles, schema, grants; writes DATABASE_URL
ledger-user add alice                                 # prompts for a password
systemctl enable --now ledger ledger-backup.timer
```

[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) explains every step, plus TrueNAS
permissions, HTTPS behind a reverse proxy, backup/restore and troubleshooting.

### Publishing a release

Every push runs CI (`.github/workflows/ci.yml`): the unit and PostgreSQL
integration tests, and a build of the Debian 13 LXC template checked with
`deploy/lxc-template/check-template.py`. Release only a commit CI passed for.

The Release workflow (`.github/workflows/release.yml`) runs the tests again,
builds the release tarball (and the LXC template when the middle number goes
up) and attaches them with `SHA256SUMS` to a GitHub Release. Start it from
**Actions → Release → Run workflow** with a tag, or through the API:

```sh
gh api -X POST repos/mastifdogo/Bookeeping/actions/workflows/release.yml/dispatches \
  -f ref=main -f 'inputs[tag]=v0.4.0'
```

Pushing a tag (`git tag v0.4.0 && git push origin v0.4.0`) does the same.
Where neither is possible, push a release branch made from `main`; the
workflow takes the tag from its name and deletes the branch afterwards:

```sh
git push origin origin/main:refs/heads/release/v0.4.0            # or release-template/v0.4.0 to rebuild the template too
```

Tags with a suffix (`v0.5.0-rc.1`) are published as pre-releases.

## Layout

```
api/openapi.yaml      API contract (frontend and backend both follow it)
db/schema.sql         Tables, CHECK constraints, balance/immutability triggers
db/migrations/        Later schema changes, applied in order by deploy/migrate-db.sh
backend/src/main.ts       Startup, HTTP server, `ledger user` dispatch
backend/src/types.ts      Models matching the spec
backend/src/ledger.ts     Journal entry validation, transactional posting, reversal
backend/src/accounts.ts   Chart of accounts (sub-accounts, bank and card tags), account ledger, trial balance
backend/src/entities.ts   Customers and vendors: one list shared with modules (ctx.entities)
backend/src/entity-accounts.ts  Each customer's and vendor's own account under receivables and payables; Pay bill, Receive payment
backend/src/files.ts      General Ledger CSV export, file listing/download, uploads
backend/src/import.ts     All-or-nothing CSV import of journal entries
backend/src/auth.ts       Users, bcrypt passwords, sessions
backend/src/orgs.ts       Organizations: per-organization databases and request routing
backend/src/reports.ts    Balance sheet and income statement
backend/src/dashboard.ts  Dashboard summary, notifications and to-dos
backend/src/reconcile.ts  Reconciling accounts against statements
backend/src/bills.ts      Bills: entered, changed, paid (in parts) and voided
backend/src/statement-reading.ts  A statement is read (from what was already extracted, else by the AI); its lines are matched to the books
backend/src/backup.ts     `ledger backup run`: dumps to the backup folder (/backup) or an NFS export (a local copy while neither is set)
backend/src/nfs.ts        A small NFSv4.2 client (no mount needed) for backups to an NFS export
backend/src/restore.ts    Settings → Backups → Restore (per organization): the app's part and root's (`ledger update run`)
backend/src/module-settings.ts  Module settings declared in ledger-module.json
backend/src/cli.ts        `ledger user add|role|passwd|disable|enable|list`
backend/src/module-files.ts  Files modules hand each other (ctx.files)
backend/src/search.ts     The search bar (accounts, entries, module providers)
backend/src/llm.ts        Settings → LLM API and ctx.llm (a table of providers, three wire protocols)
backend/src/gmail.ts      Settings → Mail → Gmail (OAuth with PKCE) and ctx.gmail
backend/src/documents.ts  Documents: the one file store (any file type) on the data share, and ctx.documents
backend/src/document-tags.ts  Tags on files and the data read out of them, shared with every module
backend/src/mail.ts       Settings → Mail (IMAP/SMTP, e.g. Proton Mail Bridge) and ctx.mail
backend/src/docwiki.ts    Settings → DocWiki: copies documents to the DocWiki archive over HTTPS
backend/src/mail-client.ts  IMAP and SMTP clients; mime.ts reads messages
backend/src/update.ts     Update schedule, status files, due-time logic (shared by app and updater)
backend/src/updater.ts    `ledger update run`: the root updater (GitHub Releases, verify, install, rollback, reboot)
backend/src/module-host.ts       Runs installed modules: routes, UI, the `ctx` API
backend/src/module-installer.ts  Root side: installs/updates/removes modules, runs their migrations
backend/src/http.ts       Routes, handlers, error mapping, request safety
backend/src/decode.ts     Strict JSON request decoding (exact integers, no unknown fields)
backend/src/csv.ts        RFC 4180 CSV reader/writer
backend/src/money.ts      Integer-cent parsing and formatting (bigint)
backend/ledger.sh         Launcher installed as /usr/local/bin/ledger
backend/test/             Unit tests and PostgreSQL integration tests (node:test)
frontend/             SvelteKit app; API types generated from api/openapi.yaml
deploy/               proxmox-deploy.sh, install.sh, setup-db.sh, systemd units, backups
deploy/lxc-template/  LXC template builder and first-boot provisioning
.github/workflows/    release.yml: tests, builds and publishes releases + templates
docs/DEPLOYMENT.md    Proxmox LXC + TrueNAS deployment guide
```

## Accounting rules and where they are enforced

| Rule | Application | PostgreSQL |
|------|-------------|------------|
| Entry has >= 2 lines | `validateJournalEntry` | deferred constraint trigger, checked at `COMMIT` |
| Debits = credits **per currency** | `checkLinesPostable` | deferred constraint trigger, checked at `COMMIT` |
| Line currency = account currency | taken from the account | composite FK `(account_id, currency)` |
| Only CAD / USD, 2 decimals | `isCurrency` | `currencies` table + `CHECK (minor_units = 2)` |
| Account code/currency fixed | not editable via API | `BEFORE UPDATE` trigger |
| No zero / both-sided lines | `validateJournalEntry` | `CHECK (amount <> 0)` |
| Integer money only | `bigint` cents; JSON floats rejected | `BIGINT` cents |
| All-or-nothing posting | one `BEGIN … COMMIT` per entry | deferred triggers abort the `COMMIT` |
| Posted rows fixed | no delete code paths; only a line's amount can change | triggers reject `DELETE`/`TRUNCATE` and every `UPDATE` but a logged amount change; lines can't be added to an entry from a later transaction |
| Amount changes logged | `PATCH /journal-entries/{id}/amounts` | the trigger that allows the change writes old and new amount, who and why to `transaction_changes`, which can't be edited; the entry must still balance at `COMMIT`; refused for lines ticked on a reconciliation |
| Corrections | `POST /journal-entries/{id}/reverse` | `UNIQUE (reverses_id)`: reversed once at most |
| Inactive accounts | pre-check with `FOR SHARE` lock | `BEFORE INSERT` trigger |
| CSV import all-or-nothing, never twice | one transaction per file | `UNIQUE (sha256)` on `csv_imports` |
| Who posted what | session user recorded | `created_by` / `imported_by`; users can't be deleted |
| App can't bypass the rules | — | app role owns nothing (see `db/grants.sql`) |

Lines are stored as one signed `amount` (debit > 0, credit < 0). The API exposes
separate `debit_cents` / `credit_cents`, and refers to accounts by `code`.

### Currencies

Each account has one currency (CAD or USD) and each journal entry must balance
within every currency, so amounts are exact and no exchange rates are stored.
Move value between currencies through an FX clearing account in each currency
(type `equity`, so the balance sheet's assets show only real balances):

| account              | debit   | credit  |
|----------------------|---------|---------|
| 1900 FX clearing CAD | 1370.00 |         |
| 1000 Bank CAD        |         | 1370.00 |
| 1010 Bank USD        | 1000.00 |         |
| 1910 FX clearing USD |         | 1000.00 |

Reports (trial balance, ledger export) total each currency separately.

### Migrating from other software

**Settings → Import & export → Migrate** takes an export from QuickBooks,
Xero, Wave, Sage, FreshBooks or a spreadsheet (CSV or tab-separated, any of
the usual encodings). The LLM set up under Settings → LLM API works out
what the file is (chart of accounts, general ledger, trial balance,
customers or vendors), which row holds the column names, how the columns map
to Ledger's, the date and number formats, and a type for every account it
sees, matching ones Ledger already has. Without an LLM, column names are
matched by rules. You see what was understood and what would be created,
can change the kind, any column and each account (create with a number,
name and type, or post to an existing one), and nothing is written until you
press Import. Imports are all or nothing; transactions that don't balance
are listed by row; the same file can't be imported twice. Customer and
vendor lists go to a module that accepts them.

### CSV import

Drop a file in `/app/csv_data` and `POST /api/v1/imports/journal-entries
{"filename": "..."}`. Rows sharing an `entry_key` form one entry:

```
entry_key,entry_date,description,account_code,debit,credit
S1,2026-10-01,Cash sale,1000,250.00,
S1,,,4000,,250.00
```

Optional columns: `reference`, `memo`, `currency`. Full rules are in
`api/openapi.yaml`.

## Running

For production, see [Installation](#installation). To run locally for
development:

Needs Node.js 22.18 or newer.

```sh
createdb ledger && psql -d ledger -v ON_ERROR_STOP=1 -f db/schema.sql
make build            # frontend (vite build) + backend bundle into out/
export DATABASE_URL=postgres://localhost/ledger
./out/bin/ledger user add alice
CSV_DIR=./csv ./out/bin/ledger      # http://localhost:8080
```

| Variable        | Default          |
|-----------------|------------------|
| `DATABASE_URL`  | required         |
| `HTTP_ADDR`     | `:8080` (`127.0.0.1:8080` in a container, behind Caddy) |
| `CSV_DIR`       | `/app/csv_data`  |
| `DB_MAX_CONNS`  | `4`              |
| `COOKIE_SECURE` | `auto`           |
| `WEB_DIR`       | `web` next to `ledger.mjs` |
| `LEDGER_MAX_HEAP_MB` | `96` (JavaScript heap limit, set by the launcher) |

### Authentication

Users log in with a username and password (bcrypt) and get a server-side
session in an HttpOnly, SameSite=Strict cookie. Sessions end after 8 hours idle
or 7 days. Repeated failed logins are throttled. There's no sign-up page:
admins add users under **Settings → Users** (or `ledger user add <name>
--role …` on the server). Every journal entry and import records who posted
it.

### Users and roles

- **Admin**: everything in their books. Admins of the main books also run
  the server: users, organizations, modules, backups, updates, AI and Gmail.
- **Bookkeeper**: works in the books (entries, accounts, reconciliation,
  imports, modules' pages).
- **Viewer**: reads the books and reports; changes nothing.

The API enforces roles on every request (403 otherwise). Ledger always keeps
at least one active admin of the main books. Users can't be deleted, because
entries record who posted them; disable them instead.

### Organizations

One server can keep several sets of books apart: the main books plus any
number of organizations (a business, or someone's personal books). Each
organization has its own PostgreSQL database with the same schema, rules and
grants, so accounts, entries, CSV files and modules' data never mix. Users,
logins and server settings live in the main database.

When adding a user under **Settings → Users**, choose their books: the main
books, an existing organization (they get its accounts and entries), or a
new business or personal organization of their own, optionally starting
with a basic chart of accounts. A user's role applies per organization, and
anyone in more than one switches between them under **Settings → Account**.
The app asks root to create a new organization's database (the updater runs
`deploy/create-org-db.sh` through `ledger-update.path`, in seconds);
upgrades, module installs and backups cover every organization.

If nobody works in the main books, an admin can **Archive** them under
Settings → Users → Organizations: they leave everyone's list of books and
no login opens in them. Their accounts and entries are kept (and still
backed up), their admins still run the server, and **Bring back** undoes it.
Everyone with a role in the main books needs another organization first.

### Search

The search box at the top of the sidebar (or `/`, or Ctrl/Cmd+K) finds pages
and settings, accounts, journal entries by text, `#number` or amount
(`1,800` or `45.00`), and whatever modules add. The arrow beside it undoes
the last change to the windows: a page opened, a window opened beside,
closed or moved.

### AI and Gmail for modules

**Settings → LLM API** holds one or more LLM connections from any provider
(Anthropic, OpenAI, Google Gemini, OpenRouter, Mistral, Groq, Ollama, or any
other OpenAI-compatible server; "Find models" lists what the provider
offers), e.g. one for text and a vision model for
images and documents, **Settings → Mail** connects a mailbox over IMAP and SMTP (Proton Mail
through Proton Mail Bridge, or any other; see docs/DEPLOYMENT.md), and
**Settings → Mail → Gmail** connects one Gmail account
(Google OAuth: read, and optionally send). Modules use them through
`ctx.llm` and `ctx.gmail` without ever seeing the keys, and only if an admin
allows each module there. Usage is logged per module and connection.

### Dashboard

The dashboard shows, per currency, net worth (assets minus liabilities), and
revenue, expenses and net income for this month and the year to date, with
the largest expenses this month. Below that are **notifications** and
**to-dos** posted by modules (and by Ledger itself, e.g. when an update is
installed or fails). Dismiss a notification with ✕; tick a to-do to mark it
done. Modules post them with `ctx.dashboard` ([docs/MODULES.md](docs/MODULES.md)).

Each of these is a **tile** on a 12-column grid. **Settings → UI** moves
and resizes them (drag a tile, or its corner, or type its column, row,
width and height) and hides the ones you don't want; each person has their
own layout, and **Standard layout** puts it back. In a narrow window the
tiles stack, top to bottom. A tile can also be removed right on the
dashboard with its ✕; the ones removed are listed under the tiles, where a
click puts one back.

### Clearing accounts

A clearing account is an in-between account: one side of a transaction is
posted there now and the other side later, so it returns to zero (a card
sale and its payout, wages worked out and then paid, a transfer in
transit). Modules make their own when they need one, and you can tag an
asset or liability account of your own as **Clearing**. Clearing accounts
are hidden from the Accounts page and the account dropdowns (reports and
balances still count them); **Settings → Clearing accounts** lists them all,
with who made each and its balance, and a switch to show one. The Accounts
page still points out any that aren't at zero.

### Accounts receivable and accounts payable

Customers' invoices are posted to accounts receivable, vendors' bills and
receipts to accounts payable. Ledger knows which accounts those are by
their tag on the Accounts page, next to the bank and card tags: an asset
account can be tagged **Accounts receivable**, a liability account
**Accounts payable** (one for each currency you use). Accounts already
named that way are tagged for you, and so are the starter chart's 1200 and
2000. Modules use the same tags: Sales posts invoices to the receivable
account and Auto sort posts bills and receipts to the payable account
unless you chose other accounts in their settings.

On **New entry**, the quick **Expense** form does the same once a vendor is
chosen: one entry debits the expense account and credits accounts payable,
and a second, linked to it, pays it from the bank or card (the first then
reads "paid"). Tick **Not paid yet (a bill)** to post only the first and
leave it in accounts payable. Without a vendor, or with no account tagged
Accounts payable in that currency, the expense is posted in one entry
straight from the account it was paid from, as before. When **Edit…** on
an entry has a customer or vendor and none of its lines is in accounts
receivable or payable, it says so and names the account.

### Each customer and vendor has an account of their own

Under accounts receivable every customer has their own account, and under
accounts payable every vendor has theirs (one per currency, named after
them, made the first time something is posted for them). What a customer
owes you, or what you owe a vendor, is that account's balance: the
**Entities** page shows it next to each name, and the account's own page
lists every invoice, bill and payment behind it. Accounts receivable and
payable show the total of all of them.

On the **Accounts** page sub-accounts are hidden, so a long list of
customers or vendors doesn't fill the chart: the parent's line gives the
total with them, and **Show sub-accounts** lists them (indented under
their parent when sorted by code). The toolbar also filters by text and
by type and sorts by any column (or click a heading). Each browser
remembers the toggle, the type and the order.

You don't pick these accounts yourself. Post an entry with a customer or
vendor and a line to accounts receivable or payable, and that line goes to
their own account; so do the invoices Sales posts and the bills and
receipts Auto sort and the Expense form post. Tagging an entry
**customer** or **vendor** does the same to an entry already posted, and
changing an entry's customer or vendor under **Edit…** moves the line
along. Each such move is logged on the entry. The account then says whose
the entry is, so no separate tag is kept: the entry still reads
"customer: Acme" wherever tags are shown, and taking that off moves the
line back to accounts receivable or payable. An entry with no line in
receivables or payables (a cash sale, a receipt paid on the spot without a
vendor's bill) keeps the tag as before.

**New entry** has two more tabs for the money itself:

- **Pay bill**: the vendor, the bank or credit card account, the date and
  the amount. It debits the vendor's own account and credits the bank or
  card.
- **Receive payment**: the customer, the bank account, the date and the
  amount. It debits the bank and credits the customer's own account.

Both show what is owed right now and can fill in that amount. The same
buttons are next to each name on the Entities page.

**Linked payments.** Under **Linked entries** on an entry's page, tick
**It pays this entry** when linking another entry (and give an amount when
only part of that payment is for this one). Neither entry changes: the
entry paid lists its payments, shows what is paid and what is left, and
carries one of the tags **unpaid**, **partially paid** or **paid**, which
Ledger keeps true as payments are linked, taken off or reversed. Modules
use the same links (Auto sort for a bill's payments), so a bill's page in
Ledger shows the same payments the module does.

**A vendor's statement.** A statement of account from a vendor is checked
on the **Reconcile** page like a bank statement, against the vendor's own
account: the statement beside the vendor's bills and payments, the
matching ones ticked, the statement lines your books don't have listed.
Auto sort starts it from a statement it received. When it is finished,
bills and payments not ticked stay in the vendor's account (on a bank
account they would move to Unreconciled).

**Bills.** The **Bills** page keeps vendors' bills: the vendor, their
number, bill and due dates, the lines (what each part is for) and the bill
itself under Documents. Entering one posts its entry (the lines debited,
the vendor's own account under accounts payable credited). **Pay** pays it
from a bank or card account, all at once or in parts, or links a payment
already in the books; the bill reads open, partially paid, paid or
overdue. While nothing is paid a bill can still change; **Void** reverses
it, once its payments are taken off. Modules use the same bills
(`ctx.bills`, see docs/MODULES.md).

**A credit card's bill.** Reconciling a credit card (or another liability
account), **Finish and create bill** finishes the reconciliation and, in
the same step, enters a bill (on the Bills page) for the statement balance
from the card issuer (a vendor): the card is debited and the vendor's own account under
accounts payable credited, dated after the statement. Pay it later with
**Pay bill**; the payment is ticked on the next statement.

**A statement out of order.** A statement dated before the account's last
reconciled one (one skipped, or entered late) can still be reconciled: the
Reconcile page asks whether that is the right date, and on yes goes ahead.
Its opening balance counts only the statements dated up to it, and it can
be undone while it is the one finished last. A module that starts reconciliations
(Auto sort's vendor statements) asks the same question and goes ahead the
same way.

**Updating from an earlier version** converts the books by itself: every
line in accounts receivable of an entry tagged with (or posted with) a
customer, and every line in accounts payable of a vendor's entry, moves to
that customer's or vendor's own account, with the move logged on the
entry, and the tags the accounts now express are removed. Left where they
are: lines ticked on a reconciliation, entries tagged with several
customers or several vendors (nothing says whose the line is), and entries
with no line in receivables or payables, which keep their tags. Only
accounts tagged **Accounts receivable** or **Accounts payable** are
converted: if you keep receivables or payables in an account of another
name, tag it on the Accounts page before updating (or tag the entries
afterwards, which moves their lines the same way).

### Editing an entry

An entry's page has **Edit…**: every field opens at once. Change the date,
description, reference and customer or vendor, and each line's account,
memo and debit or credit (they must still balance), say why if you like,
and **Save changes**; it is all saved together or not at all. Lines can't
be added or taken away, and a line stays in its currency; for those,
reverse the entry and post a new one. Every change is kept and shown under
the entry, on the same page, in one **Changes** log: what it was, what it
is now, who changed it, when and why. The entry is marked "amounts
changed", "date changed" or "edited". Amounts and accounts can't be changed
on an entry that was reversed or is a reversal, nor on a line ticked on a
reconciliation, and the date can't on an entry with any ticked line (untick
it, or undo the reconciliation, first).

### Tags

Journal entries carry **tags** that Ledger and every module share: `paid`,
`billed`, `overdue`, `customer` and `vendor` (these two say which one), or
any other word. A module that sends an invoice tags its entry "billed" and
to the customer; when a payment is matched, by that module, another one or
you, it is tagged "paid" (which takes "overdue" off). Every module sees the
same tags and is told when one changes, so what one module knows the others
can use. On an entry's page you add and take off tags yourself; the Journal
shows them and filters by tag. To tag many at once, tick entries in the
Journal (or the box in the heading for the whole page) and add or take off a
tag for all of them.

The tag **`rate`** is an item: a description (Labour), a quantity with an
optional unit (7.5 hours) and a rate per unit (80.00), so the entry shows
"rate: Labour, 7.5 hours, 80.00 = 600.00". An entry can carry several, one
per item (labour, travel, parts…); on the entry's page add each with
**Add item** (or type it in one go in the description box as
`description,quantity,rate`, e.g. `Labour,7.5,80`), change one with ✎ and
take one off with ×. Modules set and read them, and their forms fill
themselves in from them: a timesheet module tags the hours it posts, and an
invoicing module puts them on the invoice lines without retyping.

### Root mode

Admins have a **Root mode** switch under Settings → Account. While it is
on, the whole background is red and the guards that keep the books intact
step aside for a few actions:

- On an account's page: change its **type** even after things are posted
  to it (its currency only while nothing is), or **Delete account…**, which
  deletes the account with every journal entry that has a line in it (whole
  entries, in every account they touch, with their reversals), its
  reconciliations and the change logs that point at them. Sub-accounts move
  to the top level.
- On a journal entry's page: **Delete entry…** (whole, with its reversal),
  and on each line **Delete line** and **Change…**, which moves the line to
  any account (in any currency) or changes its amount. An entry may be left
  unbalanced, or with a single line, while you work; the page marks it "not
  intact".
- In modules: modules let root delete and change their own records the same
  way (`ctx.root`), kept in the same log.
- Under Settings → Users (admins of the main books): **Rename** or
  **Delete** a user. A deleted user is removed from every set of books;
  entries and changes they made stay, with no name on them.

**Leaving root mode needs the books intact**: every entry has at least two
lines and its debits equal its credits in each currency, and no module
reports a problem with its records. Turning root mode off checks this
(**Check the books** shows the list at any time). If something is wrong you
choose: stay and fix it, or reverse everything done in that root session
(each time root mode is turned on is one root session) and leave. Logging
out of root mode with the books broken reverses the session without asking,
and so does a login that times out or a server restart (checked at start
and every ten minutes).

In root mode a **▤ Console** button opens a console beside the page (drag
the divider to resize it). It shows live, read-only, each request the page
makes and every SQL statement the server runs for it, with the values sent,
how long it took, how many rows it touched, and any database error, so it
can be used to debug. Admins of the main books can switch it to the whole
server. Password hashes, session tokens and values that look like secrets
are hidden. Nothing is recorded while no console is open.

Every root action is kept in **Settings → Root log** with a copy of what it
changed or deleted, and **Reverse** puts it back exactly (same ids, same
amounts, the change logs and reconciliations too). Reversing needs root mode
on. Root mode ends when it is turned off or the admin logs out. In the
database, the guards only step aside inside a transaction that turns root
on for itself; the app's database role can otherwise still not delete
posted entries or accounts.

### Renumbering accounts

An account's code can be changed on its page (**Edit**). Its entries,
reconciliations and documents stay with it, since they point at the account
and not at its code. Modules that keep the old code (in their settings or
their own tables) are updated in the same step, so a module set to post to
`1200` posts to the same account under its new code. Each change is
recorded. The old code is then free for another account. CSV files exported
earlier still carry the old code: change it there before importing them
again.

### Closing an account

**Deactivate** on an account's page closes it: it asks which account its
transactions go to (active accounts of the same currency, the same type
first). Every line posted to it moves there, as if it had been posted there,
and each move is logged on the line. Lines ticked on a reconciliation stay
(the reconciliation must stay true); one closing entry, on the date you
choose, moves what they add up to, so the closed account ends at zero. Or
keep the transactions where they are and only deactivate it. Not while a
reconciliation of the account is in progress; a customer's or vendor's own
account can only be deactivated. **Reactivate** brings it back for new
entries (moved lines stay where they went).

### Documents

**Documents** (sidebar) keeps every file behind the books, of any type:
receipts, bills, statements and invoices you import (several at once, by choosing
or dropping files), files made in Ledger, such as an invoice a module draws
up, and the files modules work with (CSV and OFX statements, saved emails,
spreadsheets). It is the one file store: modules keep no files of their own.
Each file has a kind, and optionally the date on it, a customer or vendor,
the bank or card account it belongs to (a statement's account, also set when
you reconcile against it) and a note.
They are filed as ordinary files on the data share, in folders by kind and
year (`receipts/2026/…`), listed with folders, a search box and filters, and
carried in every backup. Vendors' bills have their own tab (**Bills**,
filed in `bills/`): each shows the bill it is attached to on the Bills
page, or offers to enter one from it, and a file attached to a bill is
filed there by itself. The same file can't be imported twice. PDFs,
pictures and plain text open in the browser; anything else downloads.

**Tags** on a file (posted, paid, billed, overdue, or any word) are shared by
Ledger and every module, like the tags on journal entries: set them on the
Documents page or let modules set them, and filter by them. When a file's
data has been read out (a module parsed a statement, or you approved what
the AI found on a bill), that data is kept with the file and the file is
tagged **extracted**: the page shows what was read, and no module reads the
file a second time. **Forget this data** makes it be read again.

**Settings → DocWiki** (server admins) copies the documents to
[DocWiki](https://github.com/mastifdogo/DMS), the self-hosted archive that
OCRs them and makes them searchable. Give it DocWiki's `https://` address,
a token made for Ledger on the DocWiki machine
(`docwiki api-token create ledger`, without `--read-only`) and DocWiki's root
certificate (`http://<docwiki>/ca.crt`; check its fingerprint against
`docwiki doctor` before saving). PDFs and pictures of the chosen kinds, in
every organization, are copied every ten minutes or with **Copy now**; other
files are skipped, and a file DocWiki already has counts as copied. While
DocWiki or its NAS is away the documents wait for the next copy; a refused
token stops automatic copies until a new one is saved. Copies can be marked
`local_only`, so DocWiki never sends them to Claude. Nothing is deleted from
DocWiki, and the token is kept with the other integrations, outside the
backups. Modules allowed under **Modules that may send files** can send a
file straight to DocWiki without keeping it in Ledger (`ctx.docwiki`), e.g.
Auto sort's scans that aren't for the books.

### Reconciliation

**Reconcile** (sidebar) checks an account against a bank or card statement.
Enter the statement's closing date and balance, then tick each transaction
that appears on it. When the cleared balance matches (difference 0.00),
finish. The page totals the debits and credits ticked and not ticked. If
a difference is left, **Finish, difference to Unreconciled** posts it
between the account and Ledger's own **Unreconciled** clearing account and
ticks it, so the account matches the statement; when the AI's statement
lines missing from the books make up exactly the difference, each gets its
own entry with its date and description. Transactions in the books up to
the statement date that aren't ticked (a cheque not cashed yet) move out of
the account into Unreconciled when you finish: the line itself changes
account, and the move is logged on the entry. Everything in Unreconciled
gets a dashboard to-do, and a red **Danger: unreconciled transactions**
notice shows on every page until the account is back at zero. On the
entry's page, **Move…** sends a line on: back to the bank once it clears
(then tick it on the next statement), or to the account it belongs in.
Undoing a reconciliation moves back the lines it moved that are still in
Unreconciled. Lines of reversed entries and reversals stay where they are.
The next statement starts from there. Only the most recent
reconciliation of an account can be undone. Posted entries never change;
reconciliations only mark lines as cleared.

Choose the statement (a PDF, a picture, or a CSV or OFX file under
Documents, or import it there and then) and the page opens as a split
screen: the statement on one side, the transactions on the other, with a
divider you drag to resize. The two fill the window and scroll on their
own, and the statement takes the window from top to bottom, with nothing
above it. **Move right** puts the statement on the other side of the
transactions, and **Hide toolbar** leaves out the PDF viewer's own strip
of page, zoom and print buttons (each browser remembers these choices).
**Read statement and pre-reconcile** takes the
statement's closing date, balances and lines from what was already read out
of the file, or else has the AI copy them out (the LLM connection for images
and documents, which must be a provider that reads PDFs, or the one for
text for a CSV or OFX file); Ledger starts the
reconciliation with that date and balance and ticks the transactions that
match a statement line (same amount, close in date). Each ticked line shows
the statement line it was paired with, and statement lines missing from the
books are listed. The AI finishes nothing: you check the ticks against the
statement and press Finish, which takes you back to the Reconcile page.
Starting a reconciliation more than a month (and a week) after the account's
last reconciled statement shows a warning, on the start form and on the
reconciliation itself: a statement in between may have been skipped.

The Reconcile page and its account dropdown list bank accounts and credit
cards (accounts tagged chequing, savings or credit card); **Add account…**
pulls any other account into the list. While a reconciliation is in
progress, the Reconcile tab opens on the most recently started one (**All
reconciliations** goes back to the list). A
statement that has been reconciled against is tagged "reconciled" under
Documents and is no longer offered when starting a reconciliation.

### Backups

Backups go to a folder on your NAS that the Proxmox host passes into the
container at `/backup`:

```sh
sh pve-template.sh backup <ctid> /mnt/pve/nas/ledger   # on the Proxmox host
pct reboot <ctid>
```

Ledger then writes each backup there as plain files, on the schedule set
under **Settings → Backups** and before every update, and keeps them as long
as you choose. The container needs no NFS of its own. The whole setup, from
the NAS's share to a restore, step by step:
**[docs/BACKUP-FOLDER.md](docs/BACKUP-FOLDER.md)**.

Until a backup folder is passed in, **Settings → Backups** can still send
backups to an NFS export itself (the older way: Ledger talks NFSv4.2 over
the network, nothing mounted). With neither, backups are off: the page and
the dashboard say so, and Ledger keeps only a copy on the server itself
before each update. Each backup also carries CSV copies: the General Ledger
and each module's data, readable in any spreadsheet. More:
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#8-backups-and-restore).

### Sidebar, settings and panes

The sidebar's gear opens **Settings**: Account (password), Sidebar, Backups,
Import & export (CSV upload, General Ledger export and the files on the
share), Modules and Updates, plus a tab for each installed module (its
details, settings and, if hidden from the sidebar, its page) and for each
page hidden from the sidebar. Under **Sidebar** each user chooses which bookkeeping pages and
modules appear and in what order (saved per user, on the server).

Every page, module page and the sidebar are drawn as **windows**: rounded
panels filling the screen with a small gap around them (the dashboard's tiles
are their own panels instead). On a wide screen, hover a sidebar entry and
click its split icon to **open it beside** the current page. Panes fill the
window's height and sit side by side with the same gap between them: drag a
pane's header onto another to move it, drag the gap between two to resize, ✕
to close, or ⤢ to open it full width. Each browser remembers its panes.
Every window has a title bar with ✕, the first one and the last one too:
closing the first while others are open puts the next in its place, and
closing the only window leaves the page area empty until you choose a page
from the sidebar (or **Reopen**).

**Columns and fields resize**, in Ledger and in every module: drag the right
edge of a column heading, or of a text box or dropdown, to make it wider or
narrower; double-click the edge to put it back. Each browser remembers the
sizes, page by page.

### Light or dark

The sidebar's foot is **Settings**, **Updates** (server admins), **Theme** and
**Log out**. **Theme** goes System → Light → Dark; **Settings → UI** offers
the same choice. System follows the device. The choice is remembered in
this browser, and every open Ledger tab and pane follows it.

### Background picture

**Settings → UI** (once called Background) puts a picture behind Ledger's pages, searched
on [Wallhaven](https://wallhaven.cc). Each person chooses their own. The
server asks Wallhaven (safe-for-work pictures only), downloads the picture
you choose once and serves it itself (kept under `.backgrounds` in the data
directory), so pages don't load anything from Wallhaven. A slider sets how
much of the page colour is laid over the picture inside windows to keep
text readable; the picture shows more clearly in the gaps between them. In
root mode the red background takes its place. The server needs to reach
`wallhaven.cc` and `w.wallhaven.cc`; `LEDGER_WALLHAVEN_API_KEY`, if set, is
sent with searches.

### Automatic updates

**Settings → Updates** shows the installed version and sets a
schedule: days of the week, time, time zone, and whether to reboot the
container afterwards, and whether to also check each time the server starts.
At that time a root service installs the latest GitHub
Release if it is newer: it verifies the checksum, backs up the database
first, and rolls back if the new version doesn't start. A release that
only changes the pages is quicker: just the pages are replaced under the
running server, with no backup, no restart and no downtime, and the page
shows which server and which pages are installed. **Reboot now**
restarts the container. Details:
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#9-upgrading).

### Modules

**Settings → Modules** installs extensions from GitHub repositories, such as
invoicing, dashboards or an LLM gateway. Enter `owner/name`; Ledger shows
what the module does, then installs its latest release. A module runs inside
Ledger and appears in the sidebar. It can read the books and post entries,
but it can't edit or delete posted ones. Writing a module:
[docs/MODULES.md](docs/MODULES.md); a small working module to start from is
in `tools/modules/template/`. To have an LLM write one, paste
[docs/MODULE_LLM_CONTEXT.md](docs/MODULE_LLM_CONTEXT.md) into the chat and
describe the module. In Claude Code, the `ledger-module` skill from the
[mastifdogo/claudeskills](https://github.com/mastifdogo/claudeskills)
marketplace (enabled in this repository's `.claude/settings.json`)
scaffolds, checks and publishes modules.

### Reports

Trial balance, balance sheet and income statement, each per currency. Net
income that hasn't been closed to equity appears on the balance sheet as
"Net income (unclosed)", so assets = liabilities + equity always holds.

### Frontend development

```sh
(cd backend && npm ci && npm start) &   # API on :8080, straight from the TypeScript sources
(cd frontend && npm run dev)            # Vite on :5173, proxies /api to :8080
make api-types                          # after editing api/openapi.yaml
```

The frontend only talks to the API through `openapi-fetch` with types
generated from `api/openapi.yaml`, so a contract change that breaks the UI
fails `npm run check`.

In production the app connects as a role that does **not** own the tables, so
it can't drop or disable the triggers (`deploy/setup-db.sh`, `db/grants.sql`).

## Tests

```sh
make test                                                       # type checks + unit tests (backend and frontend)
make test-integration TEST_DATABASE_URL=postgres://postgres:secret@localhost/postgres
```

The integration tests create a throwaway database, apply `db/schema.sql`, test
the API end to end (including direct SQL attempts to bypass the rules), and
drop the database afterwards.
