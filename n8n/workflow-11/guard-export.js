// Approval contract v2 helpers for Workflow 11 Code nodes (n8n cannot import scripts/approval-contract.mjs).
// sha256/clean/reviewFingerprint/isReviewable/needsAck are copied from n8n/workflow-10/build-sync-plan.js;
// scripts/approval-contract.test.mjs pins them and approvalFingerprint to examples/applications/approval-vectors.json.
const REVIEW_QUEUES = ['READY_FOR_APPROVAL', 'HIGH_PRIORITY_REVIEW', 'STANDARD_REVIEW'];
const OK_HISTORY = ['', 'Ready - awaiting approval'];
const OK_DUP = ['NEW', 'EXISTING_UNSENT'];
const ACK = /^ACKNOWLEDGED:\s*\S.{9,}/;
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;
const APP_ID = /^APP-[A-Z0-9]{4,}$/;
const APPROVED_VIA = 'review-queue-sheet';

// Compact SHA-256 (pure JS, UTF-8)
function sha256(str) {
  const K = [], H = [];
  let p = 0;
  for (let n = 2; p < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (!prime) continue;
    if (p < 8) H[p] = (Math.pow(n, 1 / 2) * 4294967296) | 0;
    K[p++] = (Math.pow(n, 1 / 3) * 4294967296) | 0;
  }
  const bytes = Array.from(unescape(encodeURIComponent(str)), c => c.charCodeAt(0));
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 7; i >= 0; i--) bytes.push(i >= 4 ? 0 : (bitLen >>> (i * 8)) & 255);
  const r = (x, n) => (x >>> n) | (x << (32 - n));
  for (let o = 0; o < bytes.length; o += 64) {
    const w = [];
    for (let i = 0; i < 16; i++) w[i] = (bytes[o + 4 * i] << 24) | (bytes[o + 4 * i + 1] << 16) | (bytes[o + 4 * i + 2] << 8) | bytes[o + 4 * i + 3];
    for (let i = 16; i < 64; i++) {
      const s0 = r(w[i - 15], 7) ^ r(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = r(w[i - 2], 17) ^ r(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    [a, b, c, d, e, f, g, h].forEach((v, i) => { H[i] = (H[i] + v) | 0; });
  }
  return H.map(v => (v >>> 0).toString(16).padStart(8, '0')).join('');
}

// Untrusted job text: strip control chars, cap length. Written with RAW cell format
// into plain-text columns, so values starting with = + - @ are stored as text, never formulas.
function clean(v, max = 1500) {
  if (v === null || v === undefined) return '';
  const s = Array.isArray(v) ? v.map(x => clean(x, max)).filter(Boolean).join('\n') : String(v);
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

// Must equal reviewFingerprint() in scripts/approval-contract.mjs (pinned by approval-vectors.json).
function reviewFingerprint(job, cvSha, profileId, hash = sha256) {
  const material = {
    v: 2, id: clean(job.application_id), job_id: clean(job.job_id), company: clean(job.company), title: clean(job.title),
    location: clean(job.location), url: clean(job.job_url), email: clean(job.application_email), method: clean(job.application_method),
    queue: clean(job.queue), profile: profileId, cv: cvSha, decision: clean(job.matching_decision), category: clean(job.match_category),
    missing: (job.missing_mandatory_qualifications || []).map(x => clean(x)).sort(),
    description: hash(String(job.description ?? '')), complete: job.description_complete === true
  };
  return 'fp2-' + hash(JSON.stringify(material)).slice(0, 24);
}

function isReviewable(job) {
  const dup = String(job.duplicate_check || '').toUpperCase();
  const dec = String(job.matching_decision || '').toUpperCase();
  return REVIEW_QUEUES.includes(job.queue) && job.application_id &&
    !/REJECT|ERROR/.test(dec) && OK_DUP.includes(dup) &&
    OK_HISTORY.includes(String(job.historical_status || ''));
}

function needsAck(job) {
  return job.queue !== 'READY_FOR_APPROVAL' || /MANUAL/i.test(String(job.matching_decision || ''));
}

// Must equal approvalFingerprint() in scripts/approval-contract.mjs.
function approvalFingerprint(rec, hash = sha256) {
  const a = rec.approval || {}, j = rec.job || {};
  return hash(JSON.stringify(['approval/v2', rec.application_id ?? null, rec.job_id ?? null, rec.profile_id ?? null,
    a.cv_sha256 ?? null, a.review_fingerprint ?? null, a.approved_via ?? null, a.approved_at ?? null,
    rec.manual_review ?? null, rec.manual_review_ack ?? null, rec.duplicate_status ?? null,
    j.company ?? null, j.title ?? null, j.job_url ?? null, j.application_email ?? null, hash(String(j.description ?? ''))]));
}

// Guard Export (Workflow 11): runs after "Re-read Review Queue", immediately before any file is written. Drops each
// planned export whose sheet row changed since the first read, then forms batches (max 5) and the files to write:
// stage 1 = revocations + batch .json files, stage 2 = .ready markers (sha256 of each batch file), written last.
// Prepended at build time: contract-lib.js.
const cfg = $('Configuration').first().json;
const plan = $('Build Export Plan').first().json;
const cur = new Map($input.all().map(i => i.json).filter(r => r && r['Application ID'] && !String(r['Application ID']).startsWith('AUDIT|')).map(r => [String(r['Application ID']), r]));
const maxBatch = Math.min(Math.max(1, Number(cfg.max_batch) || 5), 5);
const revocations = plan.revocations.slice(), dropped = [], keep = [];
for (const rec of plan.exports) {
  const r = cur.get(rec.application_id);
  const pol = rec.approval.approved_via === 'auto-policy/v1' && rec.approval.policy; // automatic policy: the row must still be undecided and unchanged
  const same = pol ? !!r && ['', 'Pending'].includes(String(r['Human Decision'] || '').trim()) && r['Review Fingerprint'] === pol.sheet_fingerprint &&
    String(r['Selected Channel'] || '') === plan.selected[rec.application_id] : r && r['Human Decision'] === 'Approve' && r['Review Fingerprint'] === rec.approval.review_fingerprint &&
    r['Decision Date'] === rec.approval.approved_at && String(r['Selected Channel'] || '') === plan.selected[rec.application_id] && (!rec.manual_review || String(r['User Notes'] || '').trim() === rec.manual_review_ack);
  if (same) { keep.push(rec); continue; }
  dropped.push({ application_id: rec.application_id, reason: 'approval changed during export; re-checked next run' });
  // Its planned "superseded" revocation must not stand alone: revoke the exported approval outright.
  const i = revocations.findIndex(v => v.application_id === rec.application_id);
  if (i >= 0) revocations[i] = { application_id: rec.application_id, revoked_at: plan.captured_at, reason: 'approval changed during export' };
}
const stamp = plan.captured_at.replace(/[-:]/g, '').replace(/\.\d+/, '');
const batches = [];
for (let i = 0; i < keep.length; i += maxBatch) {
  const batch_id = 'wf11-' + stamp + '-' + (batches.length + 1);
  const body = JSON.stringify({ schema: 'worker-batch/v1', batch_id, submitted_at: plan.captured_at,
    queue: { schema: 'approved-jobs/v1', exported_at: plan.captured_at, exported_by: 'n8n workflow 11', jobs: keep.slice(i, i + maxBatch) } }, null, 2) + '\n';
  batches.push({ batch_id, application_ids: keep.slice(i, i + maxBatch).map(r => r.application_id), body, sha256: sha256(body) });
}
const W = String(cfg.worker_dir).replace(/\/$/, ''), R = String(cfg.revoked_dir).replace(/\/$/, '');
const files1 = revocations.map(v => ({ path: R + '/' + v.application_id + '.json', content: JSON.stringify({ application_id: v.application_id, revoked_at: v.revoked_at, reason: v.reason }) + '\n' }))
  .concat(batches.map(b => ({ path: W + '/inbox/' + b.batch_id + '.json', content: b.body })));
// Automatic policy decisions are recorded on their own, next to the batches (never in the Human Decision column).
const PD = String(cfg.policy_dir || '/files/queue/policy').replace(/\/$/, '');
for (const b of batches) for (const rec of keep.filter(x => b.application_ids.includes(x.application_id) && x.approval.approved_via === 'auto-policy/v1'))
  files1.push({ path: PD + '/' + rec.application_id + '-' + stamp + '.json', content: JSON.stringify({ schema: 'auto-policy-decision/v1', application_id: rec.application_id,
    decided_at: rec.approval.approved_at, recorded_at: plan.captured_at, decision: 'PREPARE_DOCUMENTS', rule: rec.approval.policy, approval_fingerprint: rec.approval.fingerprint,
    review_fingerprint: rec.approval.review_fingerprint, recipient: rec.job.application_email, batch_id: b.batch_id }, null, 2) + '\n' });
const files2 = batches.map(b => ({ path: W + '/inbox/' + b.batch_id + '.ready', content: b.sha256 }));
return [{ json: { ...plan, revocations, dropped_at_recheck: dropped, batches: batches.map(({ body, ...b }) => b), files1, files2 } }];
