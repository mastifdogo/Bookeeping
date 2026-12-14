#!/bin/sh
# First boot of a container created from the Ledger LXC template.
# Installed as /usr/local/sbin/ledger-firstboot and run once by
# ledger-firstboot.service, before ledger.service. It gives every container
# its own secrets:
#   - a fresh PostgreSQL cluster
#   - the ledger_owner/ledger_app roles, with a random app password written to
#     /etc/ledger/ledger.env
#   - an `admin` login with a generated password, written to the root-only
#     /root/ledger-admin-password and replaced at the first sign-in
#   - HTTPS: Caddy's certificate authority and a certificate for the
#     container's names (ledger-tls setup)
# and then asks the updater to install the latest Ledger release, so a
# template built for an older release still starts on the current version.
# Safe to re-run: it stops at once if /var/lib/ledger/provisioned exists.
set -eu

STATE=/var/lib/ledger/provisioned
ADMIN_USER="${LEDGER_ADMIN_USER:-admin}"
PW_FILE=/root/ledger-admin-password
CSV_DIR=/app/csv_data

log() { echo "ledger-firstboot: $*"; }

[ -f "$STATE" ] && { log "already provisioned"; exit 0; }

# SSH host keys: Proxmox normally generates them when the container is
# created; cover containers created any other way.
if command -v ssh-keygen >/dev/null 2>&1 && ! ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1; then
	log "generating SSH host keys"
	ssh-keygen -A
fi

# PostgreSQL: one cluster per container (the template ships none).
ver=$(find /usr/lib/postgresql -mindepth 1 -maxdepth 1 -printf '%f\n' | sort -V | tail -n1)
[ -n "$ver" ] || { log "PostgreSQL is not installed"; exit 1; }
if [ ! -d "/etc/postgresql/$ver/main" ]; then
	log "creating PostgreSQL $ver cluster"
	pg_createcluster --locale C.UTF-8 "$ver" main >/dev/null
fi
install -m 0644 /usr/local/share/ledger/postgresql-lowmem.conf "/etc/postgresql/$ver/main/conf.d/ledger.conf"
if [ -d /run/systemd/system ]; then
	systemctl start "postgresql@$ver-main"
else
	pg_ctlcluster "$ver" main start # no systemd (e.g. building/testing in a chroot)
fi
for _ in $(seq 1 30); do
	pg_isready -q && break
	sleep 1
done
pg_isready -q || { log "PostgreSQL did not start"; exit 1; }

log "creating the ledger database"
sh /usr/local/share/ledger/setup-db.sh

if ledger-user list | awk 'NR > 1 { print $1 }' | grep -qx "$ADMIN_USER"; then
	log "user $ADMIN_USER already exists"
else
	log "creating login user $ADMIN_USER"
	# A password of its own for every container, in a root-only file. Ledger
	# makes the admin choose their own at the first sign-in, before anything
	# else can be done. Never a known password: until it is changed, anyone
	# who can reach the container could use it.
	first=$(head -c 12 /dev/urandom | base64 | tr -d '/+=' | cut -c1-14)
	(umask 077 && printf '%s\n' "$first" >"$PW_FILE")
	ledger-user add "$ADMIN_USER" --password-stdin --must-change <"$PW_FILE"
fi

# The CSV directory is usually a bind mount from the host. Backups don't go
# here (they go to an NFS export, set in the app), but exports, uploads and
# modules' files do.
if ! runuser -u ledger -- sh -c "touch $CSV_DIR/.write-test && rm $CSV_DIR/.write-test" 2>/dev/null; then
	log "WARNING: $CSV_DIR is not writable by the ledger user (UID $(id -u ledger));"
	log "         exports, uploads and modules' files will fail until it is."
	log "         On the Proxmox host: chown $((100000 + $(id -u ledger))):$((100000 + $(id -g ledger))) <the mounted directory>"
	log "         (see docs/DEPLOYMENT.md, step 3)."
fi

# HTTPS: the certificate's names (hostname, <hostname>.lan, its addresses),
# Caddy's configuration and this container's own certificate authority, made
# here and never in the template. Ledger moves to 127.0.0.1; Caddy, which
# starts after this, answers on ports 80 and 443.
log "setting up HTTPS"
ledger-tls setup
[ -s /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt ] || { log "Caddy did not create its certificate authority"; exit 1; }

# Where Ledger is, and the root's fingerprint, in /etc/motd and above the
# console's login prompt, so nobody has to log in to find the web page.
LEDGER_ADMIN_USER="$ADMIN_USER" CSV_DIR="$CSV_DIR" sh /usr/local/share/ledger/motd.sh

# The template is rebuilt only when the container itself changes, so the
# Ledger inside it may be older than the latest release: ask the updater
# (ledger-update.path) to check now. It waits for the network, installs the
# latest release if it is newer, and its progress shows on the Updates page.
CONFIG_DIR=/var/lib/ledger/update-config
if [ -d "$CONFIG_DIR" ]; then
	log "requesting an update check (installs the latest Ledger release if newer)"
	date -u +%Y-%m-%dT%H:%M:%SZ >"$CONFIG_DIR/run-now"
	chown ledger:ledger "$CONFIG_DIR/run-now"
	chmod 0640 "$CONFIG_DIR/run-now"
fi

mkdir -p "$(dirname "$STATE")"
date -u +%Y-%m-%dT%H:%M:%SZ >"$STATE"
log "done: open $(ledger-tls url), sign in as '$ADMIN_USER' with the password in $PW_FILE; a new one is chosen at the first sign-in"
