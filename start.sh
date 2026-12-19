#!/usr/bin/env bash
# AI Job Application Agent | Run ./start.sh from the repository root.
# Starts the infrastructure only. Does not invoke a workflow or the Claude Worker.
set -euo pipefail

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
step() { printf '\n[%s] %s\n' "$1" "$2"; }

open_browser=1
case "${1:-}" in
  --no-open) open_browser=0 ;;
  -h|--help) echo 'Usage: ./start.sh [--no-open]'; exit 0 ;;
  '') ;;
  *) die 'Usage: ./start.sh [--no-open]' ;;
esac
(( $# <= 1 )) || die 'Usage: ./start.sh [--no-open]'
(( EUID != 0 )) || die 'Run ./start.sh as your regular user. It asks for sudo only when needed.'

cd -- "$(dirname -- "${BASH_SOURCE[0]}")" || die 'Cannot enter the project directory.'
[[ -f compose.yaml ]] || die 'Place start.sh next to compose.yaml in ai-job-application-agent.'
[[ -s .env && -r .env ]] || die 'Missing or unreadable .env. Restore the original file and encryption key from backup.'
for tool in systemctl docker curl; do
  command -v "$tool" >/dev/null || die "Missing command: $tool"
done
# n8n only mounts local-files; a missing folder makes its file nodes fail.
(umask 077; mkdir -p local-files/{applications,automation/state,cvs,imports,jobs,letter-templates,logs,profiles} \
  local-files/queue/{drafts,policy,revoked} local-files/worker/{inbox,processing,completed,failed} local-files/delivery/{drafts,prepared})
# Let Compose parse its own .env. Never source it or print the resolved configuration.
compose=(docker compose -f compose.yaml)
"${compose[@]}" version >/dev/null || die 'Docker Compose is unavailable.'
"${compose[@]}" config --quiet || die 'Check compose.yaml and .env.'

step 1/5 'Starting Docker and Ollama'
units=()
for unit in docker.service ollama.service; do
  if ! systemctl is-active --quiet "$unit"; then units+=("$unit"); fi
done
if (( ${#units[@]} )); then
  sudo systemctl start "${units[@]}" || die 'Check: systemctl status docker ollama'
fi
docker info >/dev/null || die 'Cannot access Docker as this user. Check docker info and Docker permissions.'

step 2/5 'Starting n8n and the career-ops bridge'
"${compose[@]}" up -d career-ops-bridge n8n || die 'Check: docker compose logs --tail=40 n8n career-ops-bridge'

step 3/5 'Starting the Ollama proxy after Docker networking is available'
if ! systemctl --user start ollama-proxy.service; then
  die 'Check: journalctl --user -u ollama-proxy -n 30 --no-pager'
fi

step 4/5 'Waiting for n8n, the bridge and the Ollama model'
ui='http://localhost:5678'
wait_for() { # name, command; up to 3 minutes
  for _ in $(seq 1 90); do "${@:2}" >/dev/null 2>&1 && return 0; sleep 2; done
  die "$1 is not ready. Check: docker compose logs --tail=40 n8n career-ops-bridge; systemctl status ollama"
}
wait_for n8n curl -fsS "$ui/healthz"
wait_for Ollama curl -fsS http://127.0.0.1:11434/api/tags
wait_for 'career-ops bridge' "${compose[@]}" exec -T n8n wget -qO- http://career-ops-bridge:3000/health

step 5/5 'Ready'
echo "n8n: $ui"
if (( open_browser )) && command -v xdg-open >/dev/null; then xdg-open "$ui" >/dev/null 2>&1 || true; fi
