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

## Application documents (Claude Code, `/prepare-applications`)

Manually invoked skill (`.claude/skills/prepare-applications/SKILL.md`, `disable-model-invocation: true`). Claude Code
writes the German cover letter and email in the session; `scripts/application-docs.mjs` gates, validates and renders.
No API calls, no sending.

Input: `local-files/queue/approved-jobs.json`, schema `approved-jobs/v1`, max 5 jobs. Example (fictional):
`examples/applications/approved-jobs.example.json`. Authorization rules, both fingerprints, revocations and the
Workflow 10/11 obligations: [`docs/approval-contract.md`](docs/approval-contract.md) (approval contract v2).
Reference value: `node scripts/application-docs.mjs fingerprint --id <APP-ID>`.

```bash
node scripts/application-docs.mjs check                       # authorized jobs (with allowlisted facts) and rejections
# in Claude Code:  /prepare-applications                      # writes drafts, renders, reports
node scripts/application-docs.test.mjs                        # fictional end-to-end test (temp dir only)
node scripts/approval-contract.test.mjs                       # shared vectors + Workflow 10 node code vs simulated sheet
node scripts/n8n-workflows.test.mjs                           # exported WF09/WF10, patched in a temp dir, end to end (skips without exports)
node scripts/wf11.test.mjs                                    # WF09 -> WF10 -> WF11 -> mocked worker, fictional (skips without exports)
```

Employer verification (official vacancy page, EMAIL/PORTAL/BOTH route, attachment rules; read-only, robots.txt-respecting):
see [docs/employer-verification.md](docs/employer-verification.md).

```bash
node scripts/employer-verification.mjs verify [--only <APP-ID>]  # writes local-files/jobs/employer-verification.json only
node scripts/employer-verification.test.mjs                     # offline, fictional
```

Output: `local-files/applications/<APP-ID>/v<N>/` with `cover-letter.pdf|json`, `cv.pdf` (approved copy, hash-checked),
`email.txt|html` (EMAIL only), `metadata.json` (`delivery_channel`, ordered `attachments`), `validation.json`.

Status is always `DOCUMENTS_READY_FOR_REVIEW`. Unchanged inputs (approval, CV, profile, personal data, letter template,
supporting documents) are never generated twice; a re-approval creates the next version.

Delivery channel = the reviewer's approved choice, never inferred from an address. Workflow 09 merges the employer
verification (`local-files/jobs/employer-verification.json`) into each job; Workflow 10 shows Verification Status, Available
Channels, Verified Application Email, Official Vacancy URL and **Attachment Requirements** in the Review Queue. With one
verified channel it is used; with EMAIL and PORTAL the reviewer fills **Selected Channel**. Workflows 10/11 write the
channel, the verified recipient and the attachment facts into `application_method` / `application_email`, so both
fingerprints bind them (`deliveryChannel()` and `approvedRequirements()` in `scripts/approval-contract.mjs`):
- **EMAIL** (`E-Mail to the verified employer address (verification …)`): letter, attachments and `email.txt|html`.
- **PORTAL** (`Employer portal (verification …)`, or an approved legacy posting route without an address, such as
  the Betzold application): letter and attachments only, uploaded by a human. No email files.
- Anything else (no selection yet, an address without a verified e-mail route) is rejected.

Verified attachment requirements (`| attachments: certificates, cover_letter, cv | rules: combined_supporting_pdf`):
supporting documents (e.g. `certificates`, `references`) come only from human-approved files listed in
`local-files/documents/approved.json`:

```json
{ "schema": "approved-documents/v1",
  "documents": { "certificates": { "file": "zeugnisse.pdf", "sha256": "<sha256sum of the file>", "status": "approved" } } }
```

A required document that is missing, not `approved`, not a PDF or changed since approval blocks the job at `check` and
`render`; so does an unsupported rule (`single_pdf`, `max_size`, `max_files`: prepare those by hand). `combined_supporting_pdf`
→ one `cv-and-documents.pdf` (`pdfunite`, poppler); otherwise `cv.pdf` + `<type>.pdf`. `metadata.json` lists
`delivery_channel`, ordered `attachments` and `supporting_documents`; Workflows 12–14 deliver exactly those files.

## n8n workflows (09–14)

The live n8n instance is the reference; nothing here writes to it. Code-node sources and a sanitized skeleton
(no credential ids, no spreadsheet id) per workflow live in `n8n/workflow-NN/`.

```bash
docker exec ai-job-agent-n8n n8n export:workflow --all --separate --pretty --output=/files/n8n/live-$(date +%Y%m%d)/
# rename the six files to 09.json … 14.json, then:
node scripts/n8n-sync.mjs extract      # live -> n8n/workflow-NN/*.js + workflow.json (review the git diff)
node scripts/n8n-sync.mjs build        # live export + repo code -> local-files/n8n/import/NN.json (private, importable)
node scripts/n8n-workflows.test.mjs    # static safety, helper copies, WF12-14 self-tests
node scripts/wf11.test.mjs             # WF09 -> WF10 -> WF11 -> worker -> WF12, EMAIL and PORTAL, fictional
```

| WF | Role |
|---|---|
| 09 | Review queues from discovery, duplicates (08), matching (07) and employer verification |
| 10 | Review Queue sheet sync, approval rules, channel selection, attachment requirements |
| 11 | Exports valid approvals to the Claude Worker inbox (approval contract v2) |
| 12 | Validates generated documents, routes EMAIL / PORTAL, writes the delivery ledger |
| 13 | Gmail **drafts** for EMAIL applications only (never sends) |
| 14 | Document Review tab: final human document approval (`document-approval.json`) |

Shared helpers are copied into several Code nodes (n8n cannot import); `n8n-workflows.test.mjs` fails when copies differ.
Raw exports and import files stay in `local-files/n8n/` (git-ignored). Nothing in this repository sends email.

## Local Claude worker (real generation disabled except the one-shot mode)

`scripts/claude-worker.mjs` runs `/prepare-applications` through the installed Claude Code CLI (`claude -p`, your
claude.ai subscription; no API key, no extra billing) for one batch at a time. It's a file queue on the host:
no HTTP endpoint, no Docker socket.

```
local-files/worker/inbox/<batch_id>.json        n8n writes here (write <batch_id>.json.tmp, then rename)
local-files/worker/processing/                  claimed by the worker (atomic rename)
local-files/worker/completed/<batch_id>.json + .report.json
local-files/worker/failed/<batch_id>.json    + .report.json
```

Batch: `{"schema":"worker-batch/v1","batch_id":"<[A-Za-z0-9_-]{1,64}, = file name>","submitted_at":"...","queue":{approved-jobs/v1, max 5 jobs}}`.
Report `status`: `completed`, `nothing_to_do` (unchanged inputs), `partial`, `failed`, `rejected`, `error`;
per job `documents_ready` (with `dir`, `version`, `delivery_channel`, `attachments`), `already_generated`, `rejected` (reasons), `not_generated`.
`retryable: true` (timeout, subscription limit) means resubmit later under a new `batch_id`.

Safety: fixed CLI path and argument array, `--permission-mode dontAsk`, tools limited to `application-docs.mjs
check|render` and writing drafts, no MCP servers, user settings and hooks skipped, API-key variables removed from the
CLI's environment, file names allowlisted, symlinks, oversized, malformed or credential-like batches rejected,
one worker per directory (lock), 20 min timeout (process group killed). Results are verified on disk, not taken from the model.

```bash
node scripts/claude-worker.mjs once --fixture <dir>         # test data only; without --fixture every batch is rejected (9.5)
node scripts/claude-worker.test.mjs                         # mocked CLI, fictional data
WORKER_E2E=1 node scripts/claude-worker.test.mjs            # plus one fictional batch through the real CLI (~35 s)
```

systemd example (not enabled): `scripts/claude-worker.service`. Workflow 11 writes approved rows as batch files into
`local-files/worker/inbox/` (approval contract v2, section 7). Both channels go through the same worker; the gate
(`application-docs.mjs check|render`) decides per job. `REAL_GENERATION_ENABLED` stays false.
