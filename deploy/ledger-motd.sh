#!/bin/sh
# Writes /etc/motd and /etc/issue (above the console's login prompt): where
# Ledger is, and the fingerprint of this container's root certificate, which
# every device compares before trusting it. Run by first boot and by the
# installer; installed as /usr/local/share/ledger/motd.sh.
set -eu

ADMIN_USER=${LEDGER_ADMIN_USER:-admin}
PW_FILE=/root/ledger-admin-password
CSV_DIR=${CSV_DIR:-/app/csv_data}

if [ -s /etc/caddy/ledger/root.crt ] && command -v ledger-tls >/dev/null 2>&1; then
	web=$(ledger-tls url)
	first=$(ledger-tls names | head -n1)
	fingerprint=$(ledger-tls fingerprint)
	issue_web="  Ledger: open https://\\4/ in a web browser
  Its root certificate: http://\\4/ca.crt   SHA-256:
  $fingerprint"
	motd_web="  Web UI:     $web
  Root cert:  http://$first/ca.crt   install it once on every device that
              opens Ledger, after comparing its SHA-256 fingerprint with this one:
              $fingerprint
  Names:      ledger-tls names | add-name NAME | remove-name NAME"
else
	issue_web="  Ledger: open http://\\4:8080/ in a web browser"
	motd_web="  Web UI:     http://<this container's IP>:8080/   (hostname -I)"
fi

if [ -f "$PW_FILE" ]; then
	login="$ADMIN_USER / the password in $PW_FILE the first time;
              you then choose your own password or 4-digit passcode"
else
	login="$ADMIN_USER / the password you chose"
fi

# agetty replaces \4 with the container's IPv4 address each time it draws the prompt.
cat >/etc/issue <<ISSUE
Debian GNU/Linux \\n \\l

$issue_web

ISSUE

cat >/etc/motd <<MOTD

  Ledger double-entry accounting
  ------------------------------
$motd_web
  Login:      $login
  Forgotten:  ledger-user passwd $ADMIN_USER
  Users:      ledger-user add|passwd|disable|enable|list
  Logs:       journalctl -u ledger -u caddy -f
  CSV files:  $CSV_DIR   (bind-mount your TrueNAS share here)

MOTD
