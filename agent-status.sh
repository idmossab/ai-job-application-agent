#!/usr/bin/env bash

cd "$(dirname "$0")" || exit 1

echo "=== SERVICE STATUS ==="
systemctl --user status job-agent-daily.service --no-pager -l

echo
echo "=== RUNNING PROCESSES ==="
pgrep -af 'daily-run|job-pilot|employer-verification|claude-worker' || true

echo
echo "=== DAILY LOG ==="
tail -100 "local-files/logs/daily-$(date +%F).log"

echo
echo "=== WORKFLOW LOGS ==="
find "local-files/logs/runs/$(date +%F)" -type f \
  -exec sh -c 'echo "=== $1 ==="; tail -50 "$1"' _ {} \;

echo
echo "=== AUTOMATION STATUS ==="
node scripts/automation.mjs status

echo
echo "=== NEXT SCHEDULE ==="
systemctl --user list-timers job-agent-daily.timer