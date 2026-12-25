# Approval contract v2

The path from a human decision in the Review Queue sheet to generated documents. Approval only permits
**preparing documents**. Nothing is ever sent.

```
WF09 analysis ─► WF10 sync ─► Review Queue sheet (human: Approve / Skip / Block, User Notes)
                                     │
WF09 (fresh) + sheet ─► WF11 export ─► worker inbox <batch>.json + <batch>.ready ─► application-docs check/render
                       └► queue/revoked/<APP-ID>.json
```

Code: `scripts/approval-contract.mjs`. Workflow node sources: `n8n/workflow-NN/*.js`. Both implementations must
reproduce `examples/applications/approval-vectors.json`. Run `scripts/approval-contract.test.mjs` to check this.

## 1. Review fingerprint (Workflow 10, column "Review Fingerprint")

`"fp2-" + sha256(JSON.stringify(material)).slice(0, 24)`. `material` is built from the Workflow 09 job (with its `queue`),
in this key order:

| key | value |
|---|---|
| v | `2` |
| id, job_id, company, title, location, url, email, method, queue | `clean()` of application_id, job_id, company, title, location, job_url, application_email, application_method, queue |
| profile | the profile id |
| cv | SHA-256 hex of `cvs/<profile>.pdf` |
| decision, category | `clean()` of matching_decision, match_category |
| missing | `clean()` of each missing_mandatory_qualifications entry, sorted |
| description | sha256 of the **raw, complete** description (`String(description ?? '')`) |
| complete | `description_complete === true` |

`clean()` strips control characters, trims, and caps the value at 1500 characters. Arrays are joined with `\n`.
`null` becomes `''`. All hashes are lowercase hex SHA-256 over UTF-8.

## 2. Document approval fingerprint (Workflow 11 → `approval.fingerprint`)

`sha256(JSON.stringify(["approval/v2", application_id, job_id, profile_id, approval.cv_sha256,
approval.review_fingerprint, approval.approved_via, approval.approved_at, manual_review, manual_review_ack,
duplicate_status, job.company, job.title, job.job_url, job.application_email, sha256(job.description)]))`.
Any missing value is written as `null`, except the description, which is hashed as `''`.

## 3. Sheet rules (Workflow 10)

- New rows start as `Pending`. For an existing row, the sync never writes Human Decision or User Notes back
  from its read. The only exceptions are a **reset to Pending** and a **confirmation** (below).
- **Material change**: the row's review fingerprint differs from the current one. This also covers a missing or
  v1 (`fp-`) fingerprint, so the migration to v2 counts as a change. Any material fact may have changed,
  including the CV or the description.
  - An `Approve` is reset to Pending, Decision Date is cleared, and a fresh Approve is required.
  - `Skip` and `Block Company` are kept as they are.
  - If the decision was Approve or the notes start with `ACKNOWLEDGED:`, the old row is kept as an
    `AUDIT|<id>|<stamp>` row.
- **Confirmation in Email Verification** (Workflow 16) is a human approval: when `verification.confirmed_at` is new for the row, the sync writes
  `Approve`, `ACKNOWLEDGED: posting and e-mail confirmed … <confirmed_at>` (above existing notes) and the Decision Date. Each confirmation counts
  once, so a later material change still resets the row. `Skip` and `Block Company` win. A clean, undecided job stays Pending for the automatic policy (4c).
- **Concurrent edits**: a reset carries `_seen_decision`. After a re-read just before writing, `Guard Resets`
  drops the reset if the sheet no longer shows that decision.
- **Stale acknowledgement**: an acknowledgement equal to the User Notes in the job's latest AUDIT row does not
  count. The reviewer must write a new reason for the new facts.
- **Decision Date** is in UTC ISO format (`YYYY-MM-DDTHH:MM:SSZ`). It records the first sync that saw a
  *complete* approval. The sync clears it whenever the row is not a complete approval. This is an observed time:
  the sheet does not record when the human actually clicked.
- **Complete approval** means `Human Decision = Approve`. If the job needs manual review, User Notes must also
  start with `ACKNOWLEDGED: <reason of at least 10 characters>`, and that note must not be stale. A job needs manual review when its queue is not
  `READY_FOR_APPROVAL` or its matching decision contains `MANUAL`.
- Stale and Unavailable rows get only their Preparation Status written. These rows and `AUDIT|` rows are never
  exportable.

## 4. Export record (`approved-jobs/v1`, at most 5 per batch)

See `examples/applications/approved-jobs.example.json`. Required fields:

- `application_id` matching `^APP-[A-Z0-9]{4,}$`
- `job_id`
- `profile_id`
- `application_status: "Approved"`
- `duplicate_status`: `NEW` or `EXISTING_UNSENT`
- `manual_review`: boolean, equal to the manual-review rule above
- `manual_review_ack`: the User Notes, when manual review is needed
- `review`: `{ queue, matching_decision, match_category, missing_mandatory_qualifications, application_method }`
- `approval`:
  - `approved: true`
  - `approved_via: "review-queue-sheet"` (the sheet cannot identify the reviewer, so no person is named)
  - `approved_at` = Decision Date
  - `cv_sha256`
  - `review_fingerprint`
  - `fingerprint`
- `job`:
  - `company`, `title`, `location`
  - `job_url` (https)
  - `application_email`, `contact_person`, `salutation`, `reference`, `address_lines`
  - `description` (200+ characters)
  - `description_complete: true`

`application-docs.mjs` checks every record twice: at `check`, and again at `render` (just before generation).
A record passes only if all of these hold (plus section 4a):

1. Every field above is valid.
2. The **review fingerprint**, recomputed from `review` + `job` + `approval.cv_sha256` + `profile_id`, matches.
3. The **approval fingerprint** matches.
4. `approved_at` is at most 14 days old (`MAX_APPROVAL_AGE_DAYS` can only lower this) and no more than
   5 minutes in the future.
5. `cv_sha256` equals the approved profile's CV hash, and the CV file is unchanged.
6. There is no revocation dated at or after `approved_at`.

## 4a. Delivery channel and attachment requirements (Step 10H)

- Workflow 10 resolves the channel from the employer verification and the sheet's **Selected Channel** (one verified
  channel = used; EMAIL and PORTAL = the reviewer chooses). For a verified route it writes into the approved job:
  `application_email` = the verified address (EMAIL) or `null` (PORTAL), and `application_method` =
  `"<E-Mail to the verified employer address | Employer portal> (verification <12 hex>) | attachments: <docs> | rules: <rules>"`.
  Both fields are already in the review and approval fingerprints, so the channel and the requirements are approved facts.
  Workflow 11 recomputes the same (`resolveDelivery()`, identical copy).
- `deliveryChannel()` (`scripts/approval-contract.mjs`): EMAIL only for the verified e-mail method with a valid address;
  PORTAL for the portal method without an address, or a legacy posting route (approved before channel selection) without
  an address. An address alone never makes EMAIL. An exported `delivery_channel`, if present, must match.
- `approvedRequirements()` parses the attachments and rules (same expression as Workflow 12). Supporting documents
  (all but `cover_letter`, `cv`, `salary_expectation`, `start_date`) must be `status: "approved"` with a matching sha256
  in `$LOCAL_FILES/documents/approved.json` (`approved-documents/v1`). Supported rules: `separate_cover_letter_pdf`,
  `combined_supporting_pdf` (CV + supporting documents → `cv-and-documents.pdf`), `pdf_only`, `max_size_<n>kb` (employer limit, 1 kB = 1000 bytes, checked
  against the real size of all PDFs together at render time and again in Workflows 12–14; a limit that could not be read stays
  `max_size` and blocks). Anything else blocks.
- Workflows 12–14 validate exactly `metadata.attachments` (+ `email.txt|html` for EMAIL). Versions without
  `metadata.attachments` (generated earlier, e.g. Betzold) keep the four-file set and their document approval.
- Vectors: `approval-vectors.json` → `delivery_channel`, `approved_requirements`.

## 4b. Submitted applications (Step 11)

An application whose Applications row shows a submission is never prepared for delivery again:
- Submitted = Application Status matching `applied|sent|submitted|interview|rejected|offer|follow|closed|withdrawn`, a non-empty
  Applied Date, a Submission Confirmation, or such a Tracking Status (Workflow 15 vocabulary).
- Workflow 12 rejects it (Applications sheet status). Workflow 14 marks its `document-approval.json` as `SUBMITTED`
  (kept as history, no longer `APPROVED`) and stops syncing its row.
- Workflow 13 re-reads the live Applications sheet immediately before `users.drafts.create` (`Guard Submitted`) and drops
  such drafts. This does not depend on `approval_files_enabled`, `document-approval.json` or the draft ledger.
  No rows, or a missing `Application ID` / `Application Status` / `Applied Date` column, stops the run before any pending
  marker or Gmail call. TEST-mode drafts use fictional ids and pass unless a row with that id is submitted.

## 4c. Automatic policy approval (Step 12)

Not a human approval and never written into a human column. Enabled only by `auto_policy_enabled` (WF11, WF12, WF13, WF14).

- **Job (WF11)**: a Review Queue row with Human Decision Pending/empty whose fresh WF09 job passes `policyBlockers()`
  (`scripts/approval-contract.mjs`, copies in WF11/WF12/WF14): queue `READY_FOR_APPROVAL`, matching `ELIGIBLE`, `cv_match_score` ≥ the
  profile's minimum (`POLICY_MIN_SCORE`: 75),
  no missing mandatory qualifications, no review warnings (incl. daily capacity), `manual_review = false`, duplicate `NEW`, verified
  e-mail route (with EMAIL and PORTAL available the policy chooses EMAIL), and the row's Review Fingerprint is one WF10 wrote for these
  facts. Export record: `approval.approved_via = "auto-policy/v1"`, `approved_at` = first decision time (kept while the facts are
  unchanged, so it is never re-exported), `approval.policy = { rule, min_score, score, sheet_fingerprint, warnings: [] }`. At most
  `auto_policy_daily_limit` (20, a ceiling, never a quota) new policy exports per UTC day. Each export also writes `queue/policy/<APP-ID>-<stamp>.json`
  (`auto-policy-decision/v1`). An unchanged, already exported job that WF15 has since recorded in Applications (`EXISTING_UNSENT`) stays
  valid and is not exported again. A later human decision or changed facts revoke it (section 5).
- **Generation**: `application-docs.mjs check|render` re-run `policyBlockers()` on the record; German spelling (hunspell `de_DE`) is
  mandatory for policy records.
- **Documents (WF14)**: `policy-approval.json` (`policy-approval/v1`, `decision: AUTO_APPROVED`, `approval_fingerprint`, `documents_sha256`)
  only for a valid EMAIL route without warnings whose Document Review row exists, has the current Document Fingerprint and is still
  undecided. A human Review Decision, a validation change or disabling the policy marks it `REVOKED`; a submission marks it `SUBMITTED`.
  `document-approval.json` (the human file) is never written by the policy.
- **Delivery (WF12, WF13)**: `AUTO_APPROVED` requires the policy record, the matching `policy-approval.json`, the Document Review row
  undecided and `auto_policy_enabled`; WF13 drafts it like a human-approved application (same checks, guard and daily limit).

## 5. Revocation

The revocation file is `local-files/queue/revoked/<APP-ID>.json`
(`{ "application_id": "...", "revoked_at": "<UTC ISO>" }`).

- It rejects every approval with `approved_at ≤ revoked_at`.
- A later re-approval (a new Decision Date) is valid again.
- A file that cannot be read counts as a revocation.

## 6. Worker inbox protocol

1. Write `<worker>/inbox/<batch_id>.json`.
2. Then write `<batch_id>.ready` containing the sha256 hex of that file's bytes.

The worker handles each case like this:

| Situation | What the worker does |
|---|---|
| `.json` without `.ready` | Leaves it alone (still being written). |
| `.ready` does not match the batch file | Rejects the batch. |
| Batch found in `processing/` at start | Fails it as `interrupted` (retryable). Documents already generated are kept. |
| Same inputs resubmitted | Reports `already_generated`; nothing is regenerated. |

## 7. Workflow 11 (source: `n8n/workflow-11/`)

Code nodes and sanitized skeleton in `n8n/workflow-11/`; `node scripts/n8n-sync.mjs build` writes the importable file to
`local-files/n8n/import/11.json` (git-ignored). `scripts/wf11.test.mjs` runs Workflow 09 → 10 → 11 → the worker → 12 offline.

- **Trigger and safety**: manual trigger only. `dry_run: true` in Configuration means nothing is written.
  The workflow only reads Sheets.
- **Inputs**: a fresh Workflow 09 run, the CV hash, a fresh Review Queue read, and the export ledger.
  `captured_at` is taken before any read.
- **Export ledger**: batches in `processing/` and `completed/`, plus inbox batches that have a `.ready` marker.
  - A failed batch can be exported again.
  - An inbox batch without a marker is an interrupted export. It is re-exported in a new batch and reported
    for manual deletion.
  - A ledger file that can't be parsed stops the run.
- **Export rule**: everything in section 4, recomputed from the fresh job. One approval (application id +
  `approved_at`) is exported only once.
- **Revocations**, for approvals that were already exported:
  - no longer valid: `revoked_at = captured_at`;
  - replaced by a newer approval: `revoked_at = new approved_at − 1 s`.
  They are rewritten on every run while the approval stays invalid.
- **Recheck before writing**: the sheet is read again, and any approval that changed is dropped.
  Batches hold at most 5 records.
- **Write order**: revocations and batch `.json` files first, `.ready` markers last.

**Not yet confirmed against a live n8n instance:**
- how a glob that matches no files behaves in the Read Files node;
- whether the binary data on the Read Files node carries `fileName`;
- whether the Write node accepts binary built with `Buffer` in a Code node;
- Luxon's `toISO()` output format.

A dry run shows all four. Running Workflow 11 also runs Workflows 09 and 07, which means local Ollama inference.
