#!/usr/bin/env bash
# Run every few minutes by cron (see install-auto-update.sh): if main on GitHub has new commits, deploy them with
# update.sh (pull, rebuild, restart; migrations run on start). Only tested commits are pushed to main.
# Output goes to ~/ordix-auto-deploy.log. A lock stops two runs overlapping.
set -euo pipefail
cd "$(dirname "$0")/.."
exec 9>/tmp/ordix-auto-deploy.lock
flock -n 9 || exit 0
git fetch --quiet origin main
if [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ]; then exit 0; fi
echo "=== $(date -u '+%Y-%m-%d %H:%M UTC') deploying $(git rev-parse --short origin/main): $(git log -1 --format=%s origin/main)"
bash deploy/update.sh
echo "=== done $(date -u '+%H:%M UTC')"
