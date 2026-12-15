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
