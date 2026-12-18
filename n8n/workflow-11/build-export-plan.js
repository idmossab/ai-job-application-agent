// Build Export Plan (Workflow 11): decides which Review Queue approvals may be exported to the Claude Worker.
// Prepended at build time: contract-lib.js. Spec: docs/approval-contract.md sections 4, 5 and 7. Never approves anything.
// Inputs: Configuration, fresh Workflow 09 summary, fresh CV hash, fresh sheet read, and the batch files already in the
// worker inbox/processing/completed (the export ledger).
const cfg = $('Configuration').first().json;
const summary = $('Run Review Queue (Workflow 09)').first().json;
const cvSha = String($('Hash CV (SHA-256)').first().json.cvSha256 || '');
const P = summary.profile || {};
if (!(P.status === 'approved' && P.cv_hash_verified === true && P.simulate === 'none' && /^[a-z0-9-]+$/.test(P.id || '') && /^[0-9a-f]{64}$/.test(cvSha)))
  throw new Error('CV profile not approved and verified, or CV hash invalid: nothing exported.');
const capturedAt = String(cfg.captured_at || ''); // taken before the sheet read (revocations must not postdate approvals made during the run)
if (!ISO_UTC.test(capturedAt)) throw new Error('Configuration.captured_at must be UTC ISO');
const maxAge = Math.min(Number(cfg.max_age_days) || 14, 14);

const fresh = new Map();
for (const q of REVIEW_QUEUES) for (const j of (summary.queues && summary.queues[q]) || []) if (!fresh.has(j.application_id)) fresh.set(j.application_id, Object.assign({}, j, { queue: q }));

const live = new Map(), audited = new Map();
for (const r of $('Read Review Queue').all().map(i => i.json)) {
  const id = String((r && r['Application ID']) || '');
  if (id.startsWith('AUDIT|')) {
    const [, aid, st] = id.split('|');
    if (!audited.has(aid) || st > audited.get(aid).st) audited.set(aid, { st, notes: String(r['User Notes'] || '').trim() });
  } else if (id && !live.has(id)) live.set(id, r);
}

// Ledger: latest exported approval per application id. Counts batches the worker claimed (processing, completed) and
// inbox batches whose .ready marker exists. Failed batches are not counted (re-exportable). An inbox batch without a
// marker is an interrupted export: not counted (re-exported in a new batch) and reported for manual deletion.
// A ledger file that was read but could not be parsed stops the run: an incomplete ledger could repeat exports.
const batchesOf = (readNode, parseNode) => {
  const files = $(readNode).all().filter(i => i.binary && Object.keys(i.binary).length).length;
  const items = $(parseNode).all();
  if (files && items.some(i => i.json && i.json.error)) throw new Error(readNode + ': a file could not be parsed; nothing exported.');
  return items.map(i => i.json && i.json.data).filter(b => b && b.schema === 'worker-batch/v1' && b.queue && Array.isArray(b.queue.jobs));
};
const markers = new Set($('Read Ready Markers').all().map(i => i.binary && i.binary.data && i.binary.data.fileName).filter(Boolean));
const inbox = batchesOf('Read Inbox Batches', 'Parse Inbox Batches');
const incomplete = inbox.filter(b => !markers.has(b.batch_id + '.ready')).map(b => b.batch_id);
const ledger = new Map();
for (const b of batchesOf('Read Claimed Batches', 'Parse Claimed Batches').concat(inbox.filter(b => markers.has(b.batch_id + '.ready')))) {
  for (const j of b.queue.jobs) {
    const at = String((j.approval || {}).approved_at || '');
    if (!ledger.has(j.application_id) || at > ledger.get(j.application_id).approved_at) ledger.set(j.application_id, { approved_at: at, batch_id: b.batch_id });
  }
}

function evaluate(id, row) {
  const r = [], job = fresh.get(id);
  if (!APP_ID.test(id)) r.push('invalid application_id');
  if (row['Human Decision'] !== 'Approve') r.push('Human Decision is ' + (row['Human Decision'] || 'empty'));
  if (!job) return r.concat('not in the latest Workflow 09 review queues (stale, unavailable, excluded or analysis error)');
  if (!isReviewable(job)) r.push('duplicate, history or matching status not exportable');
  const fp = reviewFingerprint(job, cvSha, P.id);
  if (row['Review Fingerprint'] !== fp) r.push('review fingerprint differs: job facts, CV or profile changed since the review');
  const manual = needsAck(job), notes = String(row['User Notes'] || '').trim();
  if (manual && !(ACK.test(notes) && notes !== (audited.get(id) || {}).notes)) r.push('manual review not acknowledged for the current facts');
  const at = String(row['Decision Date'] || ''), age = (Date.parse(capturedAt) - Date.parse(at)) / 864e5;
  if (!ISO_UTC.test(at)) r.push('Decision Date missing or not UTC ISO (Workflow 10 has not confirmed this approval)');
  else if (!(age >= -5 / 1440 && age <= maxAge)) r.push('approval older than ' + maxAge + ' days or dated in the future');
  if (!/^https:\/\/\S+$/.test(String(job.job_url || ''))) r.push('job_url missing or not https');
  for (const k of ['job_id', 'company', 'title']) if (!String(job[k] || '').trim()) r.push(k + ' missing');
  if (String(job.description || '').trim().length < 200 || job.description_complete !== true) r.push('job description incomplete');
  if (r.length) return r;
  const rec = {
    application_id: id, job_id: job.job_id, profile_id: P.id, application_status: 'Approved', duplicate_status: String(job.duplicate_check).toUpperCase(),
    manual_review: manual, manual_review_ack: manual ? notes : null,
    review: { queue: job.queue, matching_decision: job.matching_decision, match_category: job.match_category,
      missing_mandatory_qualifications: job.missing_mandatory_qualifications || [], application_method: job.application_method },
    approval: { approved: true, approved_via: APPROVED_VIA, approved_at: at, cv_sha256: cvSha, review_fingerprint: fp },
    job: { company: job.company, title: job.title, location: job.location ?? null, job_url: job.job_url, application_email: job.application_email ?? null,
      contact_person: null, salutation: null, reference: null, address_lines: [], description: job.description, description_complete: true }
  };
  rec.approval.fingerprint = approvalFingerprint(rec);
  return rec;
}

const before = iso => new Date(Date.parse(iso) - 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const exports = [], revocations = [], already = [], rejected = [];
let notApproved = 0;
for (const [id, row] of live) {
  const ev = evaluate(id, row), prior = ledger.get(id);
  if (Array.isArray(ev)) {
    if (prior) revocations.push({ application_id: id, revoked_at: capturedAt, reason: 'previously exported approval no longer valid: ' + ev[0] });
    if (row['Human Decision'] === 'Approve') rejected.push({ application_id: id, reasons: ev }); else notApproved++;
    continue;
  }
  if (prior && prior.approved_at === ev.approval.approved_at) { already.push({ application_id: id, batch_id: prior.batch_id }); continue; }
  // A newer approval supersedes an exported older one: revoke everything approved before it.
  if (prior) revocations.push({ application_id: id, revoked_at: before(ev.approval.approved_at), reason: 'superseded by a newer approval' });
  exports.push(ev);
}
return [{ json: { captured_at: capturedAt, profile_id: P.id, exports, revocations, already_exported: already, rejected, incomplete_exports_in_inbox: incomplete, stats: {
  live_rows: live.size, fresh_reviewable_jobs: fresh.size, ledger_ids: ledger.size, not_approved: notApproved, rejected_approvals: rejected.length,
  exportable: exports.length, already_exported: already.length, revocations: revocations.length } } }];
