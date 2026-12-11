#!/usr/bin/env bash
# One-time setup: check GitHub for new commits every 5 minutes and deploy them automatically.
# Run again any time; it replaces its own cron line. To stop: bash deploy/install-auto-update.sh --off
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
line="*/5 * * * * bash $dir/auto-update.sh >> \$HOME/ordix-auto-deploy.log 2>&1"
current="$(crontab -l 2>/dev/null | grep -v 'auto-update.sh' || true)"
if [ "${1:-}" = "--off" ]; then
  printf '%s\n' "$current" | crontab -
  echo "Automatic deploys are off."
else
  printf '%s\n%s\n' "$current" "$line" | sed '/^$/d' | crontab -
  echo "Automatic deploys are on: new commits on main go live within about 5 minutes."
  echo "See what happened with: tail -n 40 ~/ordix-auto-deploy.log"
fi
