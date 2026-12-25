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
# Oldest first, with the time: <step>.failed.out may be older than a later success.
find "local-files/logs/runs/$(date +%F)" -type f -printf '%T@ %p\n' | sort -n | cut -d' ' -f2- |
  while IFS= read -r f; do echo "=== $f ($(date -r "$f" +%T)) ==="; tail -50 "$f"; done

echo
echo "=== AUTOMATION STATUS ==="
node scripts/automation.mjs status

echo
echo "=== NEXT SCHEDULE ==="
systemctl --user list-timers job-agent-daily.timer