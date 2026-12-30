#!/bin/bash
# Ships the app when `main` has a new commit: checks, tests, builds, migrates
# the database, deploys to Cloudflare. Run by matmind-update.timer as the
# `matmind` user (deploy/vps/install.sh, docs/GUIDE.md "Automatic updates").
#
# Any failure stops before the deploy: the version online stays. A commit is
# tried 3 times, then left alone until a newer one.
set -euo pipefail

STATE=${STATE_DIRECTORY:-/var/lib/matmind}
REPO=${MATMIND_REPO:?set it in /etc/matmind/env}
APP=$STATE/app
export HOME=$STATE CI=1 WRANGLER_SEND_METRICS=false

[ -d "$APP/.git" ] || git clone --quiet --branch main "$REPO" "$APP"
cd "$APP"
git fetch --quiet origin main
new=$(git rev-parse origin/main)
[ "$new" = "$(cat "$STATE/deployed" 2>/dev/null || true)" ] && exit 0

read -r tried count 2>/dev/null < "$STATE/tried" || { tried=; count=0; }
[ "$tried" = "$new" ] || count=0
if [ "$count" -ge 3 ]; then exit 0; fi
echo "$new $((count + 1))" > "$STATE/tried"

echo "New version $new, try $((count + 1))"
git reset --quiet --hard "$new"

# The token is for wrangler's two last steps only: no package or test sees it.
token=${CLOUDFLARE_API_TOKEN:?set it in /etc/matmind/env}
unset CLOUDFLARE_API_TOKEN

npm ci --no-audit --no-fund
npm run check
npx vitest run --maxWorkers=2 --testTimeout=60000
npm run build

CLOUDFLARE_API_TOKEN=$token npx wrangler d1 migrations apply matmind --remote
CLOUDFLARE_API_TOKEN=$token npx wrangler deploy
echo "$new" > "$STATE/deployed"
echo "Online: $new"
