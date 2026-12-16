# AI Job Application Agent

Local n8n (Docker) that will drive job applications with Google Sheets and Gmail.
Gmail is drafts-only: nothing is sent without a human.

## Run

```bash
cp .env.example .env              # first time only, then set N8N_ENCRYPTION_KEY (openssl rand -hex 32)
docker compose up -d              # UI: http://localhost:5678
docker compose logs -f n8n
docker compose down               # data stays in volume ai-job-agent-n8n-data
```

Back up `.env` (the encryption key) and the `ai-job-agent-n8n-data` volume: without the key, saved credentials are unreadable.

Files n8n may read or write live in `./local-files` (`/files` inside the container); n8n cannot touch any other host path.
Execute Command stays disabled (n8n's default).

## career-ops bridge

`bridge/server.mjs` is a small read-only API (Node, no dependencies) that n8n calls at
`http://career-ops-bridge:3000`. It has no host port, so it is reachable only on the Compose network.

| Endpoint | Returns |
|---|---|
| `GET /health` | `{"status":"ok", ...}` |
| `GET /capabilities` | endpoints, career-ops version, which exposed files are readable, disabled features |
| `GET /test-jobs` | 3 fictional jobs from `bridge/fixtures/test-jobs.json` (edit freely) |

Any other path returns 404; any method other than GET returns 405.

- Set `CAREER_OPS_DIR` in `.env` (absolute path). career-ops is never mounted whole: each file the bridge needs is
  mounted read-only in `compose.yaml` **and** listed in `EXPOSED_FILES`. Today that is only `VERSION`.
- Hardened container: runs as `node`, read-only filesystem, all capabilities dropped, no Docker socket, no shell execution.
- Code changes are picked up with `docker compose restart career-ops-bridge` (the code is bind-mounted, not built).

```bash
docker compose up -d --no-deps career-ops-bridge            # start without touching n8n
docker exec -i ai-job-agent-n8n node - < bridge/smoke-test.mjs   # test from n8n's side of the network
```

## Ollama (host) for n8n

Ollama runs natively on the host at `127.0.0.1:11434` and stays loopback-only. n8n reaches it via a small
restricted relay, `ollama-proxy/ollama_proxy.py` (Python stdlib, systemd **user** service):

```
n8n (172.29.114.2, network ai-job-agent-ollama) -> ollama-proxy 172.29.114.1:11435 (gateway IP only) -> 127.0.0.1:11434
```

- In n8n, create an **Ollama** credential with Base URL `http://ollama-proxy:11435` (`OLLAMA_BASE_URL`).
- Default model: `OLLAMA_MODEL` (`qwen3.5:4b-q4_K_M`). Both are in `.env`, along with the subnet, gateway, n8n IP and port.
- The relay accepts only n8n's fixed IP (`N8N_OLLAMA_IP`), and only `GET /api/version`, `GET /api/tags` and
  `POST /api/chat` (`OLLAMA_PROXY_ROUTES` to change). Everything else returns 403, so model pull/delete is impossible from n8n.
- It refuses to bind `0.0.0.0` and to relay anywhere other than loopback.

```bash
# install once (no root)
ln -sf "$PWD/ollama-proxy/ollama-proxy.service" ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now ollama-proxy
journalctl --user -u ollama-proxy -f                      # one line per request

# test from inside n8n (fictional data)
docker exec -i ai-job-agent-n8n node - < ollama-proxy/smoke-test.mjs
```

The service starts at login. To start it at boot without logging in, run `sudo loginctl enable-linger $USER` once.
If you change `OLLAMA_SUBNET`/`OLLAMA_GATEWAY`, run `docker compose up -d` and `systemctl --user restart ollama-proxy`.

## Candidate profiles

Personal data lives only in `local-files/` (git-ignored). Schemas: `examples/profiles/`.

- `local-files/cvs/<id>.pdf` ↔ `local-files/profiles/<id>.json` (facts extracted once, with the CV's SHA-256).
  A new profile type (e.g. `development`, `content-creator`, `automation`) is just a new PDF + JSON: no code change.
- `local-files/profiles/personal.json`: shared facts (languages, location, authorization). CEFR levels are internal only.

```bash
python3 scripts/profiles.py check              # ok / new / changed / orphan, exit 1 if action needed
python3 scripts/profiles.py approve <id>       # after reviewing a pending profile
python3 scripts/profiles.py merge <id>         # personal + profile as JSON; refuses a changed CV
python3 scripts/profiles.py --self-test
```

A changed CV only flips `meta.status` to `needs_regeneration`; facts are never overwritten.
Regenerate into `profiles/<id>.draft.json`, review, then replace the profile by hand.
