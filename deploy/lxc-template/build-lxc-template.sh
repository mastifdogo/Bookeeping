#!/usr/bin/env bash
# Builds a Proxmox LXC template (rootfs .tar.zst) with Ledger and PostgreSQL
# pre-installed. Upload it to a Proxmox storage under "CT Templates" and create
# containers from it in the GUI or with `pct create`.
#
# Run as root on Debian or Ubuntu (the Proxmox host works too) with mmdebstrap:
#   apt install mmdebstrap zstd
#   make build                                  # or use a release tarball
#   sudo deploy/lxc-template/build-lxc-template.sh
#   sudo deploy/lxc-template/build-lxc-template.sh --release dist/ledger-v1-linux-amd64.tar.gz
#
# The template contains no secrets: SSH host keys, machine-id and the
# PostgreSQL cluster are removed, and each new container creates its own
# database password and admin password on first boot (ledger-firstboot).
set -euo pipefail

SUITE=trixie
ARCH=amd64
MIRROR=""
OUT_DIR=""
RELEASE=""
VERSION=""

usage() {
	cat <<EOF
Usage: $0 [options]

  --release FILE   Ledger release tarball (default: this checkout's out/ from 'make build runtime', db/ and deploy/)
  --suite NAME     trixie (Debian 13, default) or bookworm (Debian 12)
  --arch ARCH      amd64 (default) or arm64; must match the release binary
  --mirror URL     Debian mirror (default: deb.debian.org)
  --version V      version string in the file name (default: from the release or git)
  --out DIR        output directory (default: <repo>/dist)
  -h, --help       show this help
EOF
}

die() {
	echo "ERROR: $*" >&2
	exit 1
}
log() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }

while [ $# -gt 0 ]; do
	case "$1" in
	--release) RELEASE=${2:?}; shift ;;
	--suite) SUITE=${2:?}; shift ;;
	--arch) ARCH=${2:?}; shift ;;
	--mirror) MIRROR=${2:?}; shift ;;
	--version) VERSION=${2:?}; shift ;;
	--out) OUT_DIR=${2:?}; shift ;;
	-h | --help) usage; exit 0 ;;
	*) usage >&2; die "unknown option: $1" ;;
	esac
	shift
done

[ "$(id -u)" -eq 0 ] || die "run as root (mmdebstrap needs it to run the install inside the image)"
command -v mmdebstrap >/dev/null || die "mmdebstrap not found: apt install mmdebstrap zstd"
command -v zstd >/dev/null || die "zstd not found: apt install zstd"

# Releases are Debian only: each other distribution is one more thing to test.
case "$SUITE" in
bookworm) OS_VERSION=12 ;;
trixie) OS_VERSION=13 ;;
*) die "unsupported --suite $SUITE (trixie or bookworm)" ;;
esac
case "$ARCH" in amd64 | arm64) ;; *) die "unsupported --arch $ARCH" ;; esac

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
OUT_DIR=${OUT_DIR:-$repo/dist}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# --- Stage the Ledger release ---------------------------------------------------
stage="$work/release"
mkdir -p "$stage"
if [ -n "$RELEASE" ]; then
	[ -f "$RELEASE" ] || die "release file not found: $RELEASE"
	tar -xzf "$RELEASE" -C "$stage" --strip-components=1
	if [ -z "$VERSION" ]; then
		VERSION=$(basename "$RELEASE" | sed -n 's/^ledger-\(.*\)-linux-[a-z0-9]*\.tar\.gz$/\1/p')
	fi
	case "$RELEASE" in *linux-"$ARCH"*) ;; *linux-*) die "release architecture does not match --arch $ARCH" ;; esac
else
	[ -x "$repo/out/bin/ledger" ] && [ -x "$repo/out/lib/ledger/node" ] ||
		die "no $repo/out with a Node.js runtime: run 'make build runtime' or pass --release FILE"
	mkdir -p "$stage/db"
	cp -R "$repo/out/bin" "$repo/out/lib" "$stage/"
	cp -R "$repo/db/schema.sql" "$repo/db/grants.sql" "$repo/db/migrations" "$stage/db/"
	cp -R "$repo/deploy" "$stage/deploy"
fi
for f in bin/ledger lib/ledger/ledger.mjs lib/ledger/node deploy/install.sh; do
	[ -e "$stage/$f" ] || die "the release is missing $f"
done
VERSION=${VERSION:-$(git -C "$repo" describe --tags --always --dirty 2>/dev/null || echo dev)}
for f in ledger-firstboot.sh ledger-firstboot.service ledger-after-firstboot.conf; do
	[ -f "$here/$f" ] || die "missing $here/$f"
	cp "$here/$f" "$work/"
done

# --- Packages and sources --------------------------------------------------------
# --variant=apt installs almost nothing, so everything is listed, including
# what a person notices only when it is missing:
#   login: the program behind the console's login prompt. Debian 12 always
#   installed it; from Debian 13 it has to be asked for, and without it the
#   console returns to "login:" without asking for a password.
#   ifupdown, isc-dhcp-client: Proxmox configures Debian guests through
#   /etc/network/interfaces.
#   openssl prints the HTTPS root certificate's fingerprint. Caddy itself is
#   the Caddy project's package, installed by deploy/install.sh
#   (deploy/caddy-install.sh), not Debian's older one.
packages=(
	systemd-sysv dbus login iproute2 iputils-ping ifupdown isc-dhcp-client openssh-server
	ca-certificates curl less nano procps tzdata debian-archive-keyring openssl
)
# PostgreSQL 18, from the PostgreSQL project's repository (installed inside
# the image below): Debian's own is older (13 has 17, 12 has 15).
PG_VERSION=18
# Units enabled in the image, and checked to be.
UNITS=(ledger-firstboot.service ledger.service caddy.service ledger-backup.timer ledger-update.timer ledger-update.path)
# Files that must exist in the finished image; the build fails if one is missing.
REQUIRE=(
	usr/bin/login sbin/init usr/local/bin/ledger usr/local/lib/ledger/node usr/local/sbin/ledger-user
	usr/local/sbin/ledger-firstboot usr/local/share/ledger/setup-db.sh "usr/lib/postgresql/$PG_VERSION/bin/postgres"
	etc/ssl/certs/ca-certificates.crt usr/bin/caddy usr/bin/openssl usr/local/sbin/ledger-tls
	etc/systemd/system/caddy.service.d/ledger.conf usr/local/share/ledger/caddy-install.sh
)
# Run inside the finished image as the ledger user: the bundled Node.js loads
# Ledger's program and answers with the update command's usage text. Catches
# a missing shared library or a broken bundle that no file check does.
SMOKE_TEST="/usr/local/bin/ledger update 2>&1 | grep -q 'usage:'"
# Sources name Debian's keyring explicitly (signed-by), so the build works on
# any host: apt on an Ubuntu build machine does not trust Debian's archive
# keys by default, and an old keyring doesn't know a new release's. The
# keyring package is also in the image so the same path resolves inside.
MIRROR=${MIRROR:-http://deb.debian.org/debian}
keyring=/usr/share/keyrings/debian-archive-keyring.gpg
sources=(
	"deb [signed-by=$keyring] $MIRROR $SUITE main"
	"deb [signed-by=$keyring] $MIRROR $SUITE-updates main"
	"deb [signed-by=$keyring] http://security.debian.org/debian-security $SUITE-security main"
)
[ -s "$keyring" ] || die "$keyring not found (or empty) on this machine: apt install debian-archive-keyring (from the release being built)"
pkg_list=$(IFS=,; echo "${packages[*]}")

name="debian-$OS_VERSION-ledger_${VERSION}_$ARCH.tar.zst"
mkdir -p "$OUT_DIR"
output="$OUT_DIR/$name"

# --- In-image customisation (runs on the build host, $1 = image root) --------------
cat >"$work/customize.sh" <<CUSTOMIZE
#!/bin/sh
set -eu
root=\$1
in_root() { chroot "\$root" env DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 "\$@"; }
# Checked from inside the image: a symlink with an absolute target would
# otherwise be followed on this machine and look missing.
need() { in_root test -e "/\$1" || { echo "the image is missing /\$1" >&2; exit 1; }; }

mkdir -p "\$root/opt/ledger-release"
cp -R "$stage/." "\$root/opt/ledger-release/"

# PostgreSQL from apt.postgresql.org. The image needs name resolution for
# this step only.
made_resolv=0
if [ ! -s "\$root/etc/resolv.conf" ]; then cp /etc/resolv.conf "\$root/etc/resolv.conf"; made_resolv=1; fi
in_root sh /opt/ledger-release/deploy/pgdg.sh
in_root apt-get update -q >/dev/null
in_root apt-get install -y -q postgresql-$PG_VERSION >/dev/null
in_root apt-get clean
need "usr/lib/postgresql/$PG_VERSION/bin/postgres"

# Ledger, installed by its own installer inside the image.
mkdir -p "\$root/app/csv_data"
# (It downloads Caddy too, so the image still has name resolution here.)
in_root env LEDGER_UID=990 CSV_DIR=/app/csv_data sh /opt/ledger-release/deploy/install.sh >/dev/null
if [ "\$made_resolv" = 1 ]; then rm -f "\$root/etc/resolv.conf"; fi
in_root sh /usr/local/share/ledger/caddy-install.sh --check || { echo "the image does not have the pinned Caddy" >&2; exit 1; }
in_root chown ledger:ledger /app/csv_data
chmod 0750 "\$root/app/csv_data"
rm -rf "\$root/opt/ledger-release"

# First-boot provisioning, and Ledger waits for it.
install -m 0755 "$work/ledger-firstboot.sh" "\$root/usr/local/sbin/ledger-firstboot"
install -m 0644 "$work/ledger-firstboot.service" "\$root/etc/systemd/system/ledger-firstboot.service"
install -d "\$root/etc/systemd/system/ledger.service.d"
install -m 0644 "$work/ledger-after-firstboot.conf" "\$root/etc/systemd/system/ledger.service.d/firstboot.conf"
in_root systemctl enable ${UNITS[*]} >/dev/null 2>&1

# PostgreSQL: drop the cluster created at package install, so every container
# gets its own on first boot.
for c in "\$root"/etc/postgresql/*/main; do
	[ -d "\$c" ] || continue
	in_root pg_dropcluster "\$(basename "\$(dirname "\$c")")" main
done

# Debian's sample Caddyfile (a welcome page on port 80) is not used: the unit
# reads /etc/caddy/ledger/Caddyfile, written at first boot.
cat >"\$root/etc/motd" <<'MOTD'

  Ledger: first-boot setup has not finished yet.
  Check:  systemctl status ledger-firstboot

MOTD

# What a person finds missing only on their own server: check it now.
for f in ${REQUIRE[*]}; do need "\$f"; done
for u in ${UNITS[*]}; do
	in_root systemctl is-enabled "\$u" >/dev/null || { echo "\$u is not enabled in the image" >&2; exit 1; }
done
# HTTPS: Caddy may open 80 and 443 as its own user, and no certificate
# authority is in the image. Running caddy, even "caddy validate", creates
# one: nothing in the build may do that (first boot does, in each container).
[ "\$(in_root id -un caddy)" = caddy ] || { echo "the image has no caddy user" >&2; exit 1; }
in_root sh -c 'grep -q "^AmbientCapabilities=.*CAP_NET_BIND_SERVICE" /usr/lib/systemd/system/caddy.service /lib/systemd/system/caddy.service 2>/dev/null' ||
	{ echo "caddy.service does not grant CAP_NET_BIND_SERVICE" >&2; exit 1; }
for d in var/lib/caddy/.local var/lib/caddy/.config root/.local/share/caddy root/.config/caddy; do
	[ ! -e "\$root/\$d" ] || { echo "the image contains Caddy data (/\$d): a certificate authority must never be built in" >&2; exit 1; }
done
if find "\$root/var/lib/caddy" "\$root/root" "\$root/etc/caddy" \\( -name '*.key' -o -name 'root.crt' -o -name 'intermediate.crt' \\) 2>/dev/null | grep -q .; then
	echo "the image contains certificate or key files under /var/lib/caddy, /root or /etc/caddy" >&2; exit 1
fi
# And that it runs: the same binary, user and libraries the container will have.
in_root runuser -u ledger -- sh -c "cd /tmp && $SMOKE_TEST" || { echo "the smoke test failed inside the image" >&2; exit 1; }

# Remove anything that must be unique per container, and caches.
rm -f "\$root"/etc/ssh/ssh_host_*
: >"\$root/etc/machine-id"
rm -f "\$root/var/lib/dbus/machine-id" "\$root/etc/hostname"
rm -rf "\$root"/var/lib/apt/lists/* "\$root"/var/cache/apt/*.bin "\$root"/var/cache/apt/archives/*.deb
find "\$root/var/log" -type f -exec truncate -s 0 {} +
rm -rf "\$root"/tmp/* "\$root"/var/tmp/* "\$root/root/.bash_history"
CUSTOMIZE
chmod +x "$work/customize.sh"

log "building $name (Ledger $VERSION on Debian $OS_VERSION, $ARCH)"
mmdebstrap \
	--variant=apt \
	--architectures="$ARCH" \
	--include="$pkg_list" \
	--skip=output/dev \
	--dpkgopt='path-exclude=/usr/share/man/*' \
	--dpkgopt='path-exclude=/usr/share/doc/*' \
	--dpkgopt='path-include=/usr/share/doc/*/copyright' \
	--dpkgopt='path-exclude=/usr/share/locale/*' \
	--dpkgopt='path-include=/usr/share/locale/locale.alias' \
	--customize-hook="$work/customize.sh \"\$1\"" \
	"$SUITE" "$output" "${sources[@]}"

size=$(du -h "$output" | cut -f1)
log "template written: $output ($size)"
cat <<EOF

Next steps:
  1. Upload it to Proxmox: Datacenter > <storage> > CT Templates > Upload
     (or copy it to /var/lib/vz/template/cache/ on the host).
  2. Create a container from it: Create CT > Template: $name
     Unprivileged: yes. Under Options > Features, enable nesting.
     1 core and 512 MB RAM are enough.
  3. On the Proxmox host, bind-mount the CSV directory (before the first start):
       pct set <ctid> -mp0 /mnt/pve/truenas/ledger,mp=/app/csv_data
       chown 100990:100990 /mnt/pve/truenas/ledger
  4. Start it. On first boot it creates the database and an 'admin' user
     with a generated password; read it on the host with
       pct exec <ctid> -- cat /root/ledger-admin-password
     At the first sign-in you choose your own.
  5. Browse to http://<container-ip>:8080/ (the console shows the address).
  Check the image: python3 deploy/lxc-template/check-template.py $output --require usr/local/bin/ledger
EOF
