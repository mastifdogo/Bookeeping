# Deploying Ledger in a Proxmox LXC container

This guide installs Ledger and PostgreSQL in one small, unprivileged Debian
container, with CSV files on a TrueNAS share and database backups to an NFS
export on the NAS.

```
Proxmox host
 └─ LXC "ledger" (Debian 13, 1 core, 512 MB)
     ├─ caddy 2.11            :80, :443  HTTPS, certificate authority of its own
     ├─ ledger.service        127.0.0.1:8080   (Node.js, ~60–90 MB RAM)
     ├─ postgresql             localhost only
     ├─ /app/csv_data  ◄── bind mount ── TrueNAS dataset (CSV files)
     └─ backups ─────── NFS, from Ledger itself ──► TrueNAS NFS export
```

What runs where:

| Path | Contents |
|------|----------|
| `/usr/local/bin/ledger` | launcher for the server and the `ledger user` CLI |
| `/usr/local/lib/ledger/` | the server (`ledger.mjs`), the web UI (`web/`) and its Node.js runtime (`node`) |
| `/usr/local/sbin/ledger-user` | root wrapper: runs `ledger user …` with the service config |
| `ledger-backup.service` / `.timer` | database backups (`ledger backup run`) to an NFS export on the schedule set in the app (see step 8) |
| `/var/lib/ledger/backup/` | backup settings and the last result (user `ledger`, 0700) |
| `/var/lib/ledger/integrations/` | Settings → LLM API and Gmail: API keys, OAuth tokens (user `ledger`, 0700; not in backups) |
| `ledger-update.timer` / `.path` | automatic updates from GitHub Releases on the schedule set in the app (see step 9) |
| `/var/lib/ledger/update-config/` | the update schedule, written by the app (user `ledger`) |
| `/var/lib/ledger/update-status/` | the updater's last result, written by root, shown in the app |
| `/var/lib/ledger/modules/` | installed modules (root-owned; see [MODULES.md](MODULES.md)) |
| `/etc/ledger/ledger.env` | configuration, including the DB password (root:ledger, 0640) |
| `/usr/local/sbin/ledger-tls` | HTTPS: the certificate's names, Caddy's configuration (see step 7) |
| `/etc/caddy/ledger/` | Caddy's configuration for Ledger (written by `ledger-tls`) and the public root certificate |
| `/usr/local/share/ledger/` | `schema.sql`, `grants.sql`, `setup-db.sh`, PostgreSQL tuning |
| `/app/csv_data/` | the TrueNAS share: CSV uploads/exports |

---

## Quick start: one command on the Proxmox host

`deploy/proxmox-deploy.sh` does steps 2–6 below for you. It creates the
container, bind-mounts and maps the CSV directory, installs PostgreSQL and
Ledger, creates the database and an admin user, starts everything and checks
health. Copy a release tarball to the Proxmox host (see step 1) and run:

```sh
tar xzf ledger-<version>-linux-amd64.tar.gz && cd ledger-<version>-linux-amd64
./deploy/proxmox-deploy.sh --csv-path /mnt/pve/truenas/ledger
```

It shows the plan, asks for confirmation, and at the end prints the URL and a
generated admin password (shown once; change it under **Settings**).

Common options (run `--help` for all of them):

```sh
./deploy/proxmox-deploy.sh --csv-path /mnt/pve/truenas/ledger \
  --ctid 120 --hostname ledger \
  --ip 192.168.1.50/24 --gateway 192.168.1.1 [--vlan 20] \
  --memory 512 --disk 4 --storage local-lvm \
  --admin-user alice --admin-password-file /root/pw.txt \
  --ssh-keys /root/.ssh/authorized_keys \
  --no-chown           # if TrueNAS maps ownership itself (NFS Mapall)
  --dry-run            # print the commands without running them
```

Upgrade an existing container to a new release. It backs up the database
first and keeps the configuration and port:

```sh
./deploy/proxmox-deploy.sh --upgrade --ctid 120 --release ledger-<new>-linux-amd64.tar.gz
```

The rest of this guide explains each step, for manual installs and
troubleshooting.

---

## Alternative: a ready-made LXC template

If you prefer the Proxmox GUI, or want to create several containers, use a
**CT template** with Ledger and PostgreSQL already installed.

**Download it** from the [LXC template release](https://github.com/mastifdogo/Bookeeping/releases/tag/lxc-template),
on the Proxmox host. With the repository private, the template has no public link: the
download needs a GitHub token. Make one at
<https://github.com/settings/personal-access-tokens/new>: a **fine-grained**
token, *Only select repositories* → `mastifdogo/Bookeeping`, *Repository permissions* →
**Contents: Read-only**, nothing else. The same token goes into the
container afterwards, so it can update itself. Keep it somewhere safe
(GitHub shows it once).

```bash
read -rs GITHUB_TOKEN && export GITHUB_TOKEN     # paste the token, then Enter
curl -fsSL -H "Authorization: Bearer $GITHUB_TOKEN" -H "Accept: application/vnd.github.raw" \
  -o pve-template.sh https://api.github.com/repos/mastifdogo/Bookeeping/contents/deploy/pve-template.sh
sh pve-template.sh download
```

It saves `/var/lib/vz/template/cache/debian-13-ledger_amd64.tar.zst` after
checking it against the release's `SHA256SUMS`. (While the repository is
still public, `wget` of
`https://github.com/mastifdogo/Bookeeping/releases/download/lxc-template/debian-13-ledger_amd64.tar.zst`
works too.)

After `pct create` (or creating it in the GUI from that template), and
before its first start:

```sh
sh pve-template.sh token <ctid>
```

It writes the token to `/etc/ledger/github-token` inside the container
(root-only), so first boot can install the newest release. Without it the
container still starts, and **Settings → Updates** says to save a token there.

The template is **not rebuilt for every Ledger release**: it keeps the same
name and URL, and a container made from it installs the latest Ledger release
on its first boot (first-boot setup asks the updater for a check; follow it on
the **Updates** page). So one downloaded template keeps working, and new
features arrive through the updater. The Release workflow
(`.github/workflows/release.yml`) rebuilds the template automatically when a
release raises the middle number (e.g. v0.27.3 → v0.28.0), not for fix
releases; tick **Rebuild the LXC template** to rebuild it for any other
release, e.g. when the container itself changes (first-boot setup, its
packages, PostgreSQL's major version or the Debian release). Skip to "Using it" below.

**Or build it yourself:**

```sh
apt install mmdebstrap zstd             # on any Debian/Ubuntu machine, or the Proxmox host
make lxc-template                       # dist/debian-13-ledger_<version>_amd64.tar.zst
make lxc-template SUITE=bookworm        # Debian 12 instead; ARCH=arm64 for ARM
# from an existing release, without the source tree:
deploy/lxc-template/build-lxc-template.sh --release ledger-<version>-linux-amd64.tar.gz
```

The build runs as root (`mmdebstrap` installs Ledger inside the image with
`deploy/install.sh`) and takes about a minute. The template contains **no
secrets**: SSH host keys, machine-id and the PostgreSQL cluster are removed.
Each container sets itself up on first boot with `ledger-firstboot.service`,
which:

- creates its own PostgreSQL cluster (tuned for a small container)
- creates the `ledger_owner` / `ledger_app` roles with a random password,
  written to `/etc/ledger/ledger.env`
- creates an `admin` login with a generated password, written to the
  root-only `/root/ledger-admin-password` (each container has its own); at the first
  login Ledger asks for a new password (4 or more characters, so a 4-digit
  passcode works) and nothing else can be done until one is chosen
- checks that `/app/csv_data` is writable
- asks the updater to install the latest Ledger release (if the template's is
  older; needs internet access), then starts Ledger

Using it:

1. **Upload:** Datacenter → *storage* → **CT Templates** → **Upload** (or copy
   the file to `/var/lib/vz/template/cache/` on the host).
2. **Create:** Create CT → pick the template. Keep **Unprivileged** checked;
   1 core, 512 MB RAM and 4 GB of disk are enough. After creating it, enable
   Options → Features → **Nesting**, or run `pct set <ctid> --features nesting=1`.
3. **Bind-mount the share** before the first start. Host bind mounts can only
   be added from the host shell:

   ```sh
   pct set <ctid> -mp0 /mnt/pve/truenas/ledger,mp=/app/csv_data
   chown 100990:100990 /mnt/pve/truenas/ledger   # or TrueNAS NFS "Mapall"; see step 3 below
   ```

4. **Start** the container (`pct start <ctid>`). Its console shows the web
   address above the login prompt. Read the first password on the host:

   ```sh
   pct exec <ctid> -- cat /root/ledger-admin-password
   ```

5. Install the container's root certificate on your device (step 7: download
   `http://<container-ip>/ca.crt`, compare its fingerprint with the console's),
   then browse to `https://<container-ip>/`, sign in as `admin` with that
   password, and choose your own password or 4-digit passcode when asked;
   the generated one then stops working.

   First-boot progress: `pct exec <ctid> -- journalctl -u ledger-firstboot`.
   A forgotten password: `pct exec <ctid> -- ledger-user passwd admin`.
   The container's `root` password (for its console and SSH) is the one typed
   in **Create CT**, not Ledger's.

To check a template you built before using it (no Proxmox host needed):
`python3 deploy/lxc-template/check-template.py dist/<file>.tar.zst --require usr/local/bin/ledger`.
CI builds and checks it on every push (`.github/workflows/ci.yml`).

To upgrade a container created from a template, use
`proxmox-deploy.sh --upgrade --ctid <ctid> --release <new tarball>` or
`deploy/install.sh` inside it, as for any other install.

---

## 1. Build a release (on your workstation)

Or download `ledger-<version>-linux-amd64.tar.gz` from a GitHub Release.
Building requires Node.js 22.18+ and `curl`.

```sh
make release                 # dist/ledger-<version>-linux-amd64.tar.gz
make release ARCH=arm64      # for an ARM host
```

The tarball contains the launcher, the bundled server and web UI, the official
Node.js runtime for that architecture (checksum-verified at build time), SQL
files, `deploy/` scripts and these docs. Nothing else needs to be installed on
the server: the system's own `node` package (if any) is not used.

## 2. Create the container (Proxmox host shell)

```sh
pveam update
pveam available --section system | grep debian-13      # note the exact template name
pveam download local debian-13-standard_<version>_amd64.tar.zst

pct create 120 local:vztmpl/debian-13-standard_<version>_amd64.tar.zst \
  --hostname ledger --unprivileged 1 --features nesting=1 \
  --cores 1 --memory 512 --swap 256 --rootfs local-lvm:4 \
  --net0 name=eth0,bridge=vmbr0,ip=dhcp --onboot 1
```

`nesting=1` lets systemd apply the service sandbox (private /tmp, read-only
system, etc.). It is the default for new unprivileged containers in recent
Proxmox versions.

Give the container a fixed IP or a DHCP reservation so the URL stays stable.

## 3. Bind-mount the TrueNAS share

Mount the TrueNAS dataset on the **Proxmox host** first (Datacenter → Storage →
Add → NFS, or an `/etc/fstab` entry). Then pass a directory into the
container:

```sh
mkdir -p /mnt/pve/truenas/ledger            # host path on the TrueNAS mount
pct set 120 -mp0 /mnt/pve/truenas/ledger,mp=/app/csv_data
```

**Permissions.** The service runs as user `ledger` with UID/GID **990** inside
the container (fixed by `install.sh`). In an unprivileged container, UID 990
appears on the host as **100990**. Pick one:

- *TrueNAS NFS share → Advanced → Mapall User/Group* set to a TrueNAS user that
  owns the dataset. Every write from the Proxmox host maps to that user, so
  container UIDs don't matter. Simplest.
- Or make the directory owned by the mapped UID (on the host, or on TrueNAS
  if it lets you chown numerically):
  `chown 100990:100990 /mnt/pve/truenas/ledger`

`install.sh` checks that `ledger` can write to `/app/csv_data` and prints the
right `chown` command if it can't.

## 4. Install (inside the container)

```sh
pct enter 120                        # or ssh root@ledger
apt update && apt install -y curl ca-certificates
```

Copy the release tarball into the container (e.g. `pct push 120
ledger-….tar.gz /root/ledger.tar.gz` on the host), then install PostgreSQL
18 (from the PostgreSQL project's repository: Debian 13's own is 17) and
Ledger:

```sh
cd /root && tar xzf ledger.tar.gz && cd ledger-*/
sh deploy/pgdg.sh && apt update && apt install -y postgresql-18
sh deploy/install.sh
```

Tune PostgreSQL for the small container and restart it:

```sh
cp /usr/local/share/ledger/postgresql-lowmem.conf /etc/postgresql/*/main/conf.d/ledger.conf
systemctl restart postgresql
```

## 5. Create the database

```sh
sh /usr/local/share/ledger/setup-db.sh
```

This creates:

- `ledger_owner` (cannot log in): owns every table, trigger and function.
- `ledger_app` (the service logs in as this, with a generated password): it can
  read data and add new entries, but it **cannot** alter tables, disable the
  balance/immutability triggers, or update/delete posted entries.

It applies `schema.sql` and `grants.sql` and writes `DATABASE_URL` into
`/etc/ledger/ledger.env`. Running it again is safe: existing roles, data and
the password are kept.

## 6. Create a user and start

```sh
ledger-user add alice                # an admin; prompts for a password (4+ characters)
systemctl enable --now ledger ledger-backup.timer ledger-update.timer ledger-update.path
systemctl status ledger
```

Open `https://<container-ip>/` and log in, after installing the root
certificate (step 7).

Managing users later: an admin does it in the app under **Settings → Users**
(add, change role, reset password, disable). On the server:

```sh
ledger-user list
ledger-user add bob --role bookkeeper   # admin, bookkeeper or viewer
ledger-user role bob viewer
ledger-user passwd alice             # also logs out all of alice's sessions
ledger-user disable bob              # blocks login and ends sessions; history keeps the name
ledger-user enable bob
```

Users are never deleted: journal entries record who posted them.

## 7. HTTPS

Ledger is reached only over HTTPS. Inside the container, Caddy listens on
ports 80 and 443 and passes requests to Ledger, which listens on
`127.0.0.1:8080` and nowhere else. This is the same set-up as DMS (DocWiki).

The certificate is signed by a certificate authority (CA) that Caddy creates
**in your container, at its first boot** (or, on a container from before
HTTPS, when the update that brings it is installed). No two containers share
one, the template contains none, and nothing outside your network is
involved.

The price is one step per device: each device that opens Ledger must be told
once to trust this CA's root certificate. Until then it shows a certificate
warning.

> **This root can sign a certificate for any name**, not only Ledger's. A
> device that trusts it would accept a fake `yourbank.com` from whoever holds
> the root's key, which lives in the container
> (`/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.key`).
> Protect the container accordingly, and remove the root from a device when
> you stop using Ledger.

**1. Read the fingerprint from the console.** It is shown above the login
prompt, in the login message, and by `ledger-tls fingerprint`. It looks like
`3B:9F:…:A1` (32 pairs). The same value is on **Settings → Updates**, but
that page is only proof once the connection is already trusted.

**2. Download the root** on the device, over plain http on purpose (nothing
is trusted yet): `http://<container-ip>/ca.crt`. It is the only thing served
without HTTPS; every other http address redirects. It is a certificate, not
a key.

**3. Compare, then install.** Check the file's SHA-256 against the console
**before** trusting it:

| Device | Fingerprint | Install |
|---|---|---|
| Windows | `certutil -hashfile ledger-root.crt SHA256` (no colons, lower case) | double-click → Install Certificate → Local Machine → **Trusted Root Certification Authorities**, or `certutil -addstore -f Root ledger-root.crt` as administrator |
| macOS | `openssl x509 -in ledger-root.crt -noout -fingerprint -sha256` | `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ledger-root.crt` |
| Debian, Ubuntu | as macOS | `sudo cp ledger-root.crt /usr/local/share/ca-certificates/ && sudo update-ca-certificates` |
| iPhone, iPad | shown in the profile's details | open the address in Safari, Settings → General → VPN & Device Management → install, **then** Settings → General → About → Certificate Trust Settings → enable "Caddy Local Authority" |
| Android | Trusted credentials → User → the certificate | Settings → Security → Encryption & credentials → Install a certificate → CA certificate |

Firefox keeps its own list on every system: Settings → Privacy & Security →
Certificates → View Certificates → Authorities → Import, and tick "Trust
this CA to identify websites". On Linux, Chrome does too.

### Names

A certificate is only valid for the names it lists. First boot lists the
container's hostname, `<hostname>.lan` and its IP addresses; an address the
container gets later (a new DHCP lease, Tailscale's `100.x`) is added when
Caddy next starts. By hand:

```sh
ledger-tls names
ledger-tls add-name ledger.home.arpa
ledger-tls remove-name ledger.home.arpa
```

Each change rewrites `/etc/caddy/ledger/Caddyfile` (never edit it by hand),
has Caddy check it and reloads Caddy; if the check fails, nothing changes.
The names are kept in `TLS_NAMES` in `/etc/ledger/ledger.env`.

### What renews by itself

The root lasts 10 years. Caddy renews the 7-day intermediate and the 12-hour
site certificate by itself, so devices notice nothing. The container's
clock must be right.

### Backups and a rebuilt container

The CA's key is never in Ledger's backups, and `/var/lib/caddy` should never
be copied to the NAS. So a container rebuilt from the template has a **new
root**, which every device must trust again (fingerprint check included);
remove the old one. Browsers that visited the old container remember for 30
days that it is HTTPS-only, so they refuse, not just warn, until then. To
carry the CA over instead, follow "Optional: carry the CA over to a new
container" in DMS's `docs/https.md`, with `ledger-tls sync` in place of
`dms tls sync`.

### If Caddy cannot open ports 80 and 443

`journalctl -u caddy` shows `bind: permission denied`: the container needs
nesting (`pct set <ctid> --features nesting=1`, then `pct reboot <ctid>`). If
it has it, let every user in the container open low ports:
`echo 'net.ipv4.ip_unprivileged_port_start=0' > /etc/sysctl.d/90-ledger-ports.conf`,
then `sysctl --system && systemctl restart caddy`.

`bind: address already in use` instead: something else holds port 80 or 443,
and Caddy starts on neither until it lets go. `ss -ltnp 'sport = :443'` names
it, and `ledger-tls sync` (run before every Caddy start) prints it in
`journalctl -u caddy`. Most often it is `tailscaled`: `tailscale serve` (or
`funnel`), set up before Ledger had HTTPS, answers on the Tailscale address.
Caddy covers that address itself now: `tailscale serve status` shows what it
served, `tailscale serve reset` stops it, then `systemctl restart caddy`.

### Another proxy instead

Ledger works behind any reverse proxy that passes the original `Host`
header (Ledger compares `Origin` with `Host` on every write) and sends
`X-Forwarded-Proto: https` (for the `Secure` cookie flag; or set
`COOKIE_SECURE=true`). Ledger takes the visitor's address from
`X-Forwarded-For` only on connections from 127.0.0.1, and only its last
entry, so the proxy must replace (not append to) what a client sends there,
as Caddy does. Then `systemctl disable --now caddy`.

## 8. Backups and restore

**The way to set backups up now:** have the Proxmox host pass a folder on
the NAS into the container at `/backup` (`sh pve-template.sh backup <ctid>
<folder>`). Step by step, with restore and troubleshooting:
[BACKUP-FOLDER.md](BACKUP-FOLDER.md). While it is mounted, it is where
backups go and the NFS export settings below are not used.

Backups are set up in the app under **Settings → Backups**, and go to an
NFS export only. Until one is set, backups are off: the Backups page and the
dashboard say so, **Back up now** is turned off, and `ledger backup run`
(also run by the updater before it installs a release) keeps a copy of each
database on the server itself instead, in
`/var/lib/ledger/backup/local/` (the newest two). That copy is a way back
from a bad update, not a backup: it is on the same disk as the books.

(Ledger 0.46 and earlier could also back up to an SMB share, a folder
mounted into the container, or Google Drive. On upgrade those settings,
with the SMB password and Google tokens, are dropped; an NFS export carries
over as it was. A server that used one of the others has backups off until
an NFS export is set. Backups already on those destinations stay there:
restore one by uploading its `ledger.dump`, below, or by hand.)

Every organization has its own settings: its admins choose its schedule and
retention, and it backs up and restores only its own books. Until an
organization's admins save their own settings, it follows the main books'
schedule and export, in a folder of its own named after its database
(e.g. `ledger-backups/ledger_org2/`). Only admins of the main books can
choose the export and folders (anyone who can reach an export can write as
any user id). Settings are kept in `/var/lib/ledger/backup/` (main books)
and `/var/lib/ledger/backup/orgs/<database>/`.

- **Schedule**: days, time and time zone (default: every day at 02:30).
  `ledger-backup.timer` checks every 15 minutes whether one is due. Ledger
  also backs up before installing an update.
- **NFS export**: server, export path (e.g. `/mnt/tank/backups`), a folder
  inside it (created if missing), and the user and group ids to write as
  (default 990, Ledger's own). Ledger speaks NFSv4.2 over TCP itself (port
  2049 only: no portmapper or mountd), so nothing is mounted and it works
  in unprivileged containers. NFS has no password, so on the NAS:
  - turn on NFSv4 (TrueNAS: System → Services → NFS; it serves 4.2);
  - limit the export to the container's IP address (Hosts/Networks);
  - set **Mapall User/Group** to a NAS user of its own that owns only that
    dataset, or enter that user's ids in Ledger;
  - add a periodic ZFS snapshot task on the dataset: Ledger can delete
    backups on the export (it removes old ones), but not snapshots, so they
    protect the backups even if Ledger is compromised.

  Leave **Allow non-root mount** (`insecure`) off: it applies to every
  export on the NAS. Ledger connects from a reserved port (665–1023), as
  the kernel's own NFS client does: `ledger.service` and the backup units
  give it `CAP_NET_BIND_SERVICE` and no other capability. If **Test** says
  it connected from an ordinary port, the units are older than 0.42.1:
  update Ledger (or rerun `install.sh`). The traffic is not encrypted (NFS
  with `sec=sys`): keep the NAS and Ledger on a network you trust. Servers
  without NFS 4.2 (NFSv3 or 4.0 only) are not supported.

  **Test** checks the export can be written to. Backups older than the
  number of days you set are deleted.

Each backup is a folder named with the date and time it was made, in the
backup schedule's time zone with its UTC offset, e.g.
`ledger-2026-11-11_20-30-00-0600/`. It holds:

```
ledger.dump                    the organization's database (pg_dump custom format, checked with pg_restore --list)
general-ledger.csv             the General Ledger, same columns as the export
<module>.csv                   each module's data (<module>-<table>.csv when it has several tables)
files/_documents/...           Documents: every file kept in Ledger, by kind and year
files/<module>/...             files a module from before Ledger 0.27.0 still keeps of its own
```

Beside it, each run leaves `settings-<same date and time>/settings.json`:
the organization's settings (each module's settings, and the backup schedule
and retention), a rolling backup of its own kept by the same rules. (Backups
made by 0.13.x held every organization's dump in one folder, as
`<database>.dump`; restore those by hand, below.)

The CSV copies (unless turned off under Settings → Backups) are read in
one consistent snapshot and written in batches, so large tables are fine;
binary columns (files a module stores) appear as
`(binary, <n> bytes; in the .dump)`, since the dump has the bytes. They're
for reading in a spreadsheet; the dump is what restores Ledger, and if the
CSV copies can't be made the dump is still saved and the backup reports a
warning. Whole folders are removed once older than the days you set.
(Backups from before 0.13.1, single `ledger-<UTC timestamp>.dump` files,
are tidied away the same way.) If a backup fails, the dashboard says so.
Settings are kept in `/var/lib/ledger/backup/` (not in the database, so not
inside the dumps).

```sh
systemctl start ledger-backup        # back up now (or "Back up now" in the app)
journalctl -u ledger-backup -u ledger-backup-scheduled   # see results
systemctl list-timers ledger-backup.timer
```

To restore by hand, copy the dump into the container first, e.g. from a
machine that mounts the export,
`pct push <ctid> ledger.dump /root/ledger.dump` on the Proxmox host.

**Restore in the app** (Ledger 0.14.0 and later): Settings → Backups →
**Restore from a backup**, in the organization whose books you want to
restore. Choose one of its backups on the NFS export and type RESTORE.
Ledger then:

1. backs up the organization's current books to the export (if that fails,
   it stops; with backups off, it keeps a local copy instead, as above);
2. fetches the chosen backup and checks its dump;
3. as root (`ledger update run`, started by `ledger-update.path`), restores
   the dump into a new database beside the live one and applies any
   migrations newer than the backup;
4. stops Ledger, swaps the database in, replaces the files the
   organization's modules keep with the backup's, and starts Ledger. If it
   doesn't come up healthy, the previous database and files are put back.

Only that organization's books change: accounts, entries, module data and
module files. Not touched: other organizations; users, passwords, sign-ins
and who may open which books (also when the main books, whose database
holds them, are restored); the organization's settings (modules' settings,
backup settings); and what lives outside the databases (LLM API and Gmail
connections, the update schedule, installed modules, CSV files on the
share). A backup made by a newer Ledger than the one installed is refused.
The outcome is shown on the Backups page and the organization's dashboard;
`journalctl -u ledger-update` has the details.

Instead of a backup on the export, an admin of the main books can **upload a
dump file** (the `ledger.dump` from one of the organization's backup
folders, up to 8 GiB): Ledger checks it and restores it the same way. A dump
file holds the books and module data only, so the files modules keep stay as
they are.

**Restore settings** on the same page puts back the organization's module
settings and backup schedule from one of its `settings-…` backups, without
touching the books. Where backups go (the export) is not in the file and
stays as it is.

**Restore by hand** (keeps the current database as `ledger_old`):

```sh
DUMP=/root/ledger.dump    # copied in from the export (or /var/lib/ledger/backup/local/…)
systemctl stop ledger
runuser -u postgres -- psql -c "ALTER DATABASE ledger RENAME TO ledger_old"
runuser -u postgres -- createdb -O ledger_owner ledger
runuser -u postgres -- psql -d ledger -v ON_ERROR_STOP=1 \
  -c "ALTER SCHEMA public OWNER TO ledger_owner" \
  -c "REVOKE CREATE ON SCHEMA public FROM PUBLIC" \
  -c "REVOKE ALL ON DATABASE ledger FROM PUBLIC" \
  -c "GRANT CONNECT ON DATABASE ledger TO ledger_app"
runuser -u postgres -- pg_restore -d ledger --role=ledger_owner --no-owner \
  --exit-on-error --single-transaction < "$DUMP"
{ echo "SET ROLE ledger_owner;"; cat /usr/local/share/ledger/grants.sql; } |
  runuser -u postgres -- psql -d ledger -v ON_ERROR_STOP=1 -v app_role=ledger_app
systemctl start ledger
# once satisfied:  runuser -u postgres -- dropdb ledger_old
```

The dump is fed on standard input because the `postgres` user can't read the
share. Restoring brings back the triggers and constraints, so the restored
ledger is enforced exactly like the original.

An organization's dump restores the same way into its own database (its
name is in the file name, e.g. `ledger_org2`, and in the main database's
`organizations` table), with that name in place of `ledger`.

Test a restore now and then (into a scratch database name) so you know the
backups work.

## Proton Mail (optional)

Modules read and send mail through the mailbox under **Settings → Mail**.
Proton Mail can't be reached with a password alone: Proton's own program,
**Proton Mail Bridge**, signs in to Proton, decrypts the mail and offers it
as ordinary IMAP and SMTP on the machine it runs on (it listens on
`127.0.0.1` only). So the Bridge runs **inside the Ledger container**, and
Ledger talks to it there. It needs a paid Proton plan.

Before starting: the Bridge is a separate program that keeps a copy of the
mailbox's index and uses a few hundred MB of memory with a large mailbox, so
give the container more than the default 512 MB (1 GB is a sensible start:
`pct set <ctid> -memory 1024` on the Proxmox host).

In outline, inside the container (follow Proton's own instructions for the
current package and commands; they change between Bridge versions):

1. Install the Bridge's Debian package from Proton's download page, and
   `pass` and `gnupg`, which it uses to keep its keys on a server without a
   desktop.
2. As the user that will run it, create a GPG key without a passphrase and
   initialise `pass` with it, then start the Bridge's command line
   (`protonmail-bridge --cli`), `login` with the Proton account, and wait for
   the first sync.
3. In the same command line, `info` prints what mail programs need: the
   IMAP and SMTP ports, the username, and a **Bridge password** (made by the
   Bridge; not the Proton password).
4. Keep the Bridge running after you log out, e.g. with a systemd service
   for that user that runs `protonmail-bridge --noninteractive`.

Then in Ledger, **Settings → Mail → Fill in for Proton Mail Bridge** sets
`127.0.0.1`, ports 1143 (IMAP) and 1025 (SMTP), STARTTLS, and "Accept the
server's own certificate" (the Bridge makes its certificate itself). Change
the ports if `info` shows others, enter the email address, the username and
the Bridge password, and press **Save and test**: Ledger signs in both ways
and says what the Bridge answered. Tick the modules that may read and send.

While a mailbox is set up under Settings → Mail, modules use it instead of
the Gmail account. Any other mailbox with IMAP and SMTP works the same way
("Fill in for Another mailbox"), with its host's server names and usually an
app password; leave the certificate box unticked for those.

## 9. Upgrading

### PostgreSQL 18

Since Ledger 0.18.0 the container template is Debian 13 and it and the
deploy script install PostgreSQL 18. **Debian 12 is deprecated**: a server
set up earlier keeps working on it for now, but new work targets Debian 13
only, so plan to move it (set up a new container from the current template
and restore a backup into it). Such a server also runs an older
PostgreSQL (15 as Debian 12 shipped it, or 16 from Ledger 0.17); its
database is **moved to 18 by the updater**, once, a few minutes after it has
updated to 0.18.0 or later:

1. it backs up every organization as usual (if that fails, nothing happens);
2. `/usr/local/share/ledger/pg-upgrade.sh` installs PostgreSQL 18 from
   apt.postgresql.org, saves all databases and roles to
   `/var/lib/ledger/pg-upgrade/before-pg18-….sql.gz`, stops Ledger and runs
   Debian's `pg_upgradecluster` (the data is copied into a new PostgreSQL 18
   cluster on the same port; the old cluster is left in place, stopped);
3. Ledger is started and checked. If it doesn't answer, the old cluster is
   put back and the new one removed.

The outcome is on the dashboard and in `journalctl -u ledger-update`. It
needs free disk space of about three times the database's size plus 500 MB,
and the container must reach apt.postgresql.org and www.postgresql.org. A
failed attempt is not repeated until the next Ledger update; run it by hand
with `ledger update pg-upgrade` (as root). To keep a server on its current
PostgreSQL, add `LEDGER_PG_UPGRADE=off` to `/etc/ledger/ledger.env`.

Afterwards the old cluster still takes disk space. Once satisfied, remove
it: `pg_lsclusters` shows it as `15 main … down` (or `16`), and
`pg_dropcluster 15 main` deletes it. Backups made by PostgreSQL 18 can't be
restored on a server running an older PostgreSQL; the other way round works.

### The update that brings HTTPS

A container from before HTTPS is moved over by the first update that has
it: the installer adds Caddy (the Caddy project's own package, pinned to 2.11.9
by `deploy/caddy-install.sh`, which later releases keep current; if that
fails, nothing changes and the old version keeps running), creates the
container's certificate authority, sets `HTTP_ADDR=127.0.0.1:8080` and
starts Caddy. **The old address `http://<container-ip>:8080/` then stops
answering.** Read the root's fingerprint on the console (or
`pct exec <ctid> -- ledger-tls fingerprint`), install the root on each
device (step 7) and open `https://<container-ip>/`. Programs that talk to
Ledger's API need the root too (`NODE_EXTRA_CA_CERTS`, `curl --cacert`).

### Automatically (recommended)

Open **Settings → Updates** in the app. Choose the days, time and time zone,
whether to reboot the container, and tick **Install updates
automatically on a schedule**. **Check for updates now** runs a check
straight away. **Update when the server starts** also checks once each time
the container boots (about a minute after, `OnBootSec=1min` in
`ledger-update.timer`), with or without the schedule: Ledger, then modules,
like a manual check. The first run after each boot leaves a marker in
`/run/ledger-update/`, so it happens once per boot.

At the scheduled time, `ledger-update.service` (root) runs:

1. It asks GitHub for the latest release of `mastifdogo/Bookeeping`. Set
   `LEDGER_UPDATE_REPO=owner/name` in `/etc/ledger/ledger.env` to follow a
   fork. If the repository is renamed or moved on GitHub, an admin can enter
   its new name under Settings → Updates → **Change**; the updater accepts it
   only if GitHub confirms it is the same repository (same repository id), so
   the web app can never point the root updater at someone else's code.
2. If that release is newer than the installed one, it downloads the
   tarball and `SHA256SUMS` and verifies the checksum.
3. It backs up the database (the same dump as the nightly backup), keeps a
   copy of the installed program and runs the release's `install.sh`.
   Then it restarts the service and checks `/api/v1/health`.
4. If the new version doesn't come up within a minute, it puts the previous
   one back.
5. It reboots the container according to the reboot setting:
   - **always**: every scheduled run, even when already up to date.
   - **only after an update**: only when it installed a release.
   - **never**: no reboot.

   A manual or startup check reboots only after installing an update (so
   a startup check can't reboot in a loop).

**A release that only changes the pages** (the web UI) is quicker. Every
release carries `UPDATE.json`, which says which server release its pages go
with, and `ledger-web-<tag>.tar.gz`, the pages alone (a few hundred kB). The
release workflow works this out by itself: when nothing outside `frontend/`
(and docs or tests) changed since the release before, the new release keeps
that release's server version. When the installed server is that one
(`/usr/local/lib/ledger/SERVER_VERSION`), steps 2 to 5 become: download the
pages and verify their checksum, replace `/usr/local/lib/ledger/web` (the
pages that were there are kept in `web.previous`), check the server hands
them out, and put the old ones back if it doesn't. There is no database
backup, no `install.sh`, no restart and no reboot: the server keeps running
and people get the new pages the next time they load one. Settings →
Updates then shows both, e.g. "v0.35.2 (server v0.35.0, pages v0.35.2)".
Any other case (the server changed, an install from before 0.35.0, an
`UPDATE.json` that is missing or doesn't add up) is a full update as above,
which always works: every release still has the whole tarball.

**Reboot now** on the same page reboots the container straight away. The
app writes `/var/lib/ledger/update-config/reboot-now`; `ledger-update.path`
starts the updater, which finishes anything else it was asked to do and then
runs `systemctl reboot`. It is refused while an update is installing.

The timer wakes every 5 minutes and exits at once when nothing is due. A
run missed by more than 6 hours (the container was off, say) waits for the
next slot. The updater needs outbound HTTPS to `api.github.com` and
GitHub's download hosts (`*.githubusercontent.com`). Its log is in
`journalctl -u ledger-update`.

**A private repository** needs a GitHub token. Under Settings → Updates →
**GitHub token**, save a fine-grained token with **Contents: Read-only** on
`mastifdogo/Bookeeping` only. The page hands it to the updater, which keeps it
in `/etc/ledger/github-token` (root, 0600: the app can't read it back), sends
it only to `api.github.com`, downloads releases through the API, and checks
for updates with it straight away. **Remove** forgets it. When it expires
the page says GitHub refused it: save a new one. `LEDGER_GITHUB_TOKEN` in
`ledger.env` still works, and is used when no token is saved on the page.
Modules in other private repositories need a token that can read those
too; it is only used by the updater, so **Preview** on the Modules page
can't see a private module.

The web app never installs anything itself. It only writes the schedule
and "check now" and "reboot now" requests; the root service validates them and installs
only official releases from the configured repository.

### By hand

Build a new release and copy it into the container, then:

```sh
tar xzf ledger-<new>.tar.gz && cd ledger-<new>/
sh deploy/install.sh                 # replaces the program, scripts and units; keeps ledger.env
systemctl restart ledger
```

Upgrading from 0.4.x (the Go version) works the same way: the database,
users, passwords and sessions carry over unchanged, and `GOMEMLIMIT` in
`ledger.env` is simply ignored. Optionally add `LEDGER_MAX_HEAP_MB=96` there
(the default) to make the heap limit explicit.

Database changes ship as numbered files in `db/migrations/`. `install.sh`
applies the new ones (as `ledger_owner`, each in a transaction, recorded in
`schema_migrations`) before replacing the program, then re-applies the
grants, in the main database and in every organization's; automatic updates
do the same. To run them by hand:
`sh /usr/local/share/ledger/migrate-db.sh` (and with `DB_NAME=ledger_org2`
for an organization's database).

New organizations' databases are created by root: the app writes
`/var/lib/ledger/update-config/orgs-run-now`, `ledger-update.path` starts
`ledger update run`, which runs `/usr/local/share/ledger/create-org-db.sh`
and the installed modules' migrations. If the path unit isn't enabled, the
organization stays "being created" until the next `ledger update run`.

## 10. Troubleshooting

| Symptom | Fix |
|---------|-----|
| `status=226/NAMESPACE` when starting | Enable `nesting=1` on the container (`pct set 120 --features nesting=1`, then restart it). Or comment out the `Protect*`/`Private*` lines in `/etc/systemd/system/ledger.service` and run `systemctl daemon-reload`. |
| Exports or uploads fail with "permission denied" | `/app/csv_data` isn't writable by UID 990 (host UID 100990). See step 3. |
| Backups fail with NFS "permission denied" | The uid/gid Ledger sends can't write to the backup folder; the message names the folder's owner and mode. On TrueNAS set the export's Mapall User and Group (Shares → NFS → edit → Advanced Options) to the dataset's owner, or set Ledger's NFS uid/gid to the owner's (Settings → Backups). A root-owned dataset needs an ordinary owner first. |
| `ledger.service` waits forever at boot | `RequiresMountsFor=/app/csv_data`: the bind mount is missing. Check `pct config 120` and the host's TrueNAS mount. |
| `password authentication failed for user "ledger_app"` | Re-run `APP_PASSWORD=<new> sh /usr/local/share/ledger/setup-db.sh`; it resets the password and updates `ledger.env`. |
| Log in works but you're logged out immediately behind a proxy | The proxy serves HTTPS but doesn't send `X-Forwarded-Proto`, or `COOKIE_SECURE=true` is set while you browse over plain HTTP. |
| "cross-origin request rejected" (403) behind a proxy | The proxy rewrites `Host`. Pass the original host through. |
| Settings → Updates says updates aren't set up | The server was installed without `deploy/install.sh` 0.6+; run it from a current release. |
| Update failed: GitHub answered 403 | GitHub's rate limit for unauthenticated requests (60 per hour per IP); it clears within an hour. |
| "GitHub answered 403" when checking for updates or adding a module | GitHub allows a server's address 60 requests an hour without a token, and every check of Ledger and of each module uses some. Wait for the time the message gives, or save a GitHub token under Settings → Updates (or add `LEDGER_GITHUB_TOKEN=<a GitHub token>` to `/etc/ledger/ledger.env` and `systemctl restart ledger`): the limit becomes 5,000. |
| "has no published release, or it is private" | The repository is private and no token is saved: save one under Settings → Updates → **GitHub token** (fine-grained, Contents: Read-only on the repository). |
| Forgot the only password | `ledger-user passwd <name>` as root in the container. |
| The container's console goes back to `login:` without asking for a password | Templates from Ledger 0.18.0 to 0.19.1 lack the login program. On the Proxmox host: `pct enter <ctid>`, then `apt update && apt install -y login`. Ledger itself is not affected. |
| `JavaScript heap out of memory` in the log | Raise `LEDGER_MAX_HEAP_MB` in `ledger.env` (keep it well below `MemoryMax=256M`) and restart. |

Logs: `journalctl -u ledger -f` (JSON lines, one per request).

## Resource use

Measured: the server uses about 65–75 MB RSS idle and around 80 MB after a
full workflow (accounts, entries, CSV import/export, reports). The heaviest
case tested, a 10 MB / 50,000-row import running alongside three
100,000-line account ledgers and a General Ledger export, peaked at about
235 MB. It runs with `MemoryMax=256M` and a 96 MB JavaScript heap limit
(`LEDGER_MAX_HEAP_MB`). PostgreSQL with `postgresql-lowmem.conf` uses about
100–150 MB, so 512 MB of RAM covers the whole container. The program takes
about 130 MB of disk, most of it the Node.js runtime.
