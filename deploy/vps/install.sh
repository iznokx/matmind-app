#!/bin/bash
# Sets up MatMind's automatic updates on a Linux server with systemd. Run it
# as root, from a clone of the repository: `bash deploy/vps/install.sh`.
# It adds a `matmind` user, two systemd units and /etc/matmind; it touches
# nothing else, and running it again is safe.
set -euo pipefail
cd "$(dirname "$0")"

[ "$(id -u)" = 0 ] || { echo 'Run it as root.' >&2; exit 1; }
for tool in git node npm systemctl; do
  command -v "$tool" > /dev/null || { echo "$tool is missing: install it first." >&2; exit 1; }
done
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit((a === 20 && b >= 19) || (a === 22 && b >= 12) || a > 22 ? 0 : 1)' ||
  { echo "Node $(node -v) is too old: 20.19 or newer (22.12 for Node 22)." >&2; exit 1; }

id matmind > /dev/null 2>&1 ||
  useradd --system --home-dir /var/lib/matmind --shell /usr/sbin/nologin matmind

install -d -m 700 /etc/matmind
if [ ! -f /etc/matmind/env ]; then
  account=
  while [ -z "$account" ]; do read -rp 'Cloudflare account id: ' account; done
  token=
  # Not shown while typed, and in no shell history.
  while [ -z "$token" ]; do read -rsp 'Cloudflare API token: ' token; echo; done
  (umask 077 && printf 'MATMIND_REPO=%s\nCLOUDFLARE_ACCOUNT_ID=%s\nCLOUDFLARE_API_TOKEN=%s\n' \
    "$(git config --get remote.origin.url)" "$account" "$token" > /etc/matmind/env)
fi

install -D -m 755 update.sh /usr/local/lib/matmind/update.sh
install -m 644 matmind-update.service matmind-update.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now matmind-update.timer
echo 'Done. Follow it with: journalctl -u matmind-update -f'
