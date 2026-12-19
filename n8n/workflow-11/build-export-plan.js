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

// Delivery channel helpers (Step 10H), identical in Workflows 10 and 11. The chosen channel, the recipient and the attachment
// requirements are written into application_email / application_method of the approved record, so the unchanged v2 review and
// approval fingerprints (and the Claude Worker contract) cover them. No verified route = the original posting route, unchanged.
function channelMethod(ch, v) {
  const a = v.attachments || {}, facts = sha256(JSON.stringify([v.vacancy_url, v.fact_email, v.fact_channels, a])).slice(0, 12);
  return (ch === 'EMAIL' ? 'E-Mail to the verified employer address' : ch === 'PORTAL' ? 'Employer portal' : 'Channel selection required') +
    ' (verification ' + facts + ') | attachments: ' + ((a.documents || []).join(', ') || 'none stated') + ' | rules: ' + ((a.grouping || []).join(', ') || 'none');
}
function resolveDelivery(job, row, cvSha, profileId) {
  const v = job.verification || { channels: [], fact_channels: [] }, r = row || {};
  const sel = String(r['Selected Channel'] || '').trim().toUpperCase();
  const fpOf = j => reviewFingerprint(j, cvSha, profileId), legacy = fpOf(job);
  const posting = error => ({ channel: 'POSTING', job, fp: legacy, accept: [legacy], error });
  // An approval confirmed before channel selection existed keeps its approved posting route until the reviewer selects a channel.
  if (!sel && r['Human Decision'] === 'Approve' && ISO_UTC.test(String(r['Decision Date'] || '')) && r['Review Fingerprint'] === legacy && !job.application_email) return posting(null);
  if (!v.fact_channels.length) return posting(sel === 'EMAIL' ? 'EMAIL is not available: no verified application e-mail' : sel && sel !== 'PORTAL' ? 'Selected Channel must be EMAIL or PORTAL'
    : job.application_email ? 'the e-mail address of the posting is not verified' : null);
  const eff = ch => Object.assign({}, job, { application_email: ch === 'PORTAL' ? null : v.fact_email, application_method: channelMethod(ch, v) });
  let channel = 'SELECT', error = null;
  if (sel && !['EMAIL', 'PORTAL'].includes(sel)) error = 'Selected Channel must be EMAIL or PORTAL';
  else if (sel) { channel = sel; if (!v.channels.includes(sel)) error = sel + ' is not available' + (v.detail ? ': ' + v.detail : ''); }
  else if (v.channels.length === 1) channel = v.channels[0];
  else error = v.channels.length ? 'choose EMAIL or PORTAL in Selected Channel' : v.detail || 'no usable channel';
  return { channel, job: eff(channel), fp: fpOf(eff(channel)), accept: ['SELECT', 'EMAIL', 'PORTAL'].map(ch => fpOf(eff(ch))), error };
}

// Automatic policy approval (Step 12). Never a human approval: approved_via = POLICY_VIA, Human Decision stays untouched.
// Only verified e-mail applications: ELIGIBLE, READY_FOR_APPROVAL, score >= POLICY_MIN_SCORE of the profile, no mandatory gaps, no warnings, no manual review.
// Same copy in n8n/workflow-11/build-export-plan.js, workflow-12/evaluate-route.js, workflow-14/evaluate-plan.js.
const POLICY_VIA = 'auto-policy/v1', POLICY_MIN_SCORE = { default: 85, fullstack: 75 };
const LANG_ADVISORY = /^Language warning \(advisory/; // set by Workflow 09 from Workflow 07 languageWarnings
function policyBlockers(rec) {
  const a = (rec && rec.approval) || {}, p = a.policy || {}, rv = (rec && rec.review) || {}, why = [];
  if (a.approved_via !== POLICY_VIA) return ['not an automatic policy approval'];
  if (rv.queue !== 'READY_FOR_APPROVAL') why.push('queue is ' + rv.queue);
  if (rv.matching_decision !== 'ELIGIBLE') why.push('matching decision is ' + rv.matching_decision);
  const min = POLICY_MIN_SCORE[rec.profile_id] || POLICY_MIN_SCORE.default;
  if (!(Number(p.score) >= min)) why.push('score ' + p.score + ' is below ' + min);
  if ((rv.missing_mandatory_qualifications || []).length) why.push('unresolved mandatory requirements');
  if (!Array.isArray(p.warnings) || p.warnings.length) why.push('unresolved warnings');
  if (rec.manual_review !== false) why.push('manual review required');
  if (rec.duplicate_status !== 'NEW') why.push('duplicate status is ' + rec.duplicate_status);
  if (!String(rv.application_method || '').startsWith('E-Mail to the verified employer address (verification ')) why.push('not a verified e-mail application');
  if (!/^fp2-[0-9a-f]{24}$/.test(String(p.sheet_fingerprint || ''))) why.push('no Review Queue fingerprint');
  return why;
}

// Build Export Plan (Workflow 11): decides which Review Queue approvals may be exported to the Claude Worker.
// Prepended at build time: contract-lib.js. Spec: docs/approval-contract.md sections 4, 5 and 7. Never approves anything.
// Inputs: Configuration, fresh Workflow 09 summary, fresh CV hash, fresh sheet read, and the batch files already in the
// worker inbox/processing/completed (the export ledger).
const cfg = $('Configuration').first().json;
const summary = $('Run Review Queue (Workflow 09)').first().json;
const P = summary.profile || {};
// Step 13: each record uses the CV of its own profile (profile_id from Workflow 09). One hash item per CV file read;
// a lone hash without a file name belongs to the legacy single profile.
const profilesIn = summary.profiles && Object.keys(summary.profiles).length ? summary.profiles : summary.profile ? { [summary.profile.id]: summary.profile } : {};
const hashItems = $('Hash CV (SHA-256)').all(); // the Crypto node drops the binary: the file name is only in json.fileName
const shaOf = Object.fromEntries(hashItems.map(it => { const f = String(it.json.fileName || '').replace(/\.pdf$/, '');
  return [f || (hashItems.length === 1 && summary.profile ? summary.profile.id : ''), String(it.json.cvSha256 || '')]; }));
const cvOk = pid => { const p = profilesIn[pid]; return !!p && p.status === 'approved' && p.cv_hash_verified === true && (p.simulate === undefined || p.simulate === 'none') && /^[a-z0-9-]+$/.test(pid) && /^[0-9a-f]{64}$/.test(shaOf[pid] || ''); };
if (!Object.keys(profilesIn).some(pid => cvOk(pid) && profilesIn[pid].simulate === 'none'))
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
    if (!ledger.has(j.application_id) || at > ledger.get(j.application_id).approved_at)
      ledger.set(j.application_id, { approved_at: at, batch_id: b.batch_id, via: (j.approval || {}).approved_via, review_fingerprint: (j.approval || {}).review_fingerprint });
  }
}

// Automatic policy (Step 12, auto_policy_enabled): a row the human has not decided (Pending) may be exported as approved_via
// auto-policy/v1 when policyBlockers() finds nothing. Human Decision, User Notes and Decision Date are never written. A human
// Skip, Block or Approve always wins. Portal-only and ambiguous jobs stay in the Review Queue for a human.
const autoOn = cfg.auto_policy_enabled === true, policyLimit = Math.max(0, Number(cfg.auto_policy_daily_limit) || 0);
let policyLeft = policyLimit - [...ledger.values()].filter(l => l.via === POLICY_VIA && String(l.approved_at).slice(0, 10) === capturedAt.slice(0, 10)).length;
const policyNotQualified = [];
const notQualified = (id, reasons, j) => policyNotQualified.push({ application_id: id, company: clean(j.company || j.Company, 80), title: clean(j.title || j['Job Title'], 120), score: j.cv_match_score ?? null, reasons });
function evaluate(id, row) {
  const r = [], base = fresh.get(id), hd = String(row['Human Decision'] || '').trim(), auto = autoOn && ['', 'Pending'].includes(hd);
  if (!APP_ID.test(id)) r.push('invalid application_id');
  if (hd !== 'Approve' && !auto) r.push('Human Decision is ' + (hd || 'empty'));
  if (!base) return r.concat('not in the latest Workflow 09 review queues (stale, unavailable, excluded or analysis error)');
  if (!isReviewable(base)) r.push('duplicate, history or matching status not exportable');
  const pid = base.profile_id || P.id, cvSha = shaOf[pid] || '';
  if (!(cvOk(pid) && profilesIn[pid].simulate === 'none')) return r.concat('CV profile ' + pid + ' not approved and verified, or its CV hash is invalid');
  // The policy only ever uses the verified e-mail route (with EMAIL and PORTAL available it chooses EMAIL).
  const sel = auto && !String(row['Selected Channel'] || '').trim() ? Object.assign({}, row, { 'Selected Channel': 'EMAIL' }) : row;
  const del = resolveDelivery(base, sel, cvSha, pid), job = del.job, fp = del.fp; // job = facts with the approved channel and recipient
  if (del.error) r.push('delivery channel: ' + del.error);
  if (auto ? !del.accept.includes(row['Review Fingerprint']) : row['Review Fingerprint'] !== fp) r.push('review fingerprint differs: job facts, CV or profile changed since the review');
  const manual = needsAck(job), notes = String(row['User Notes'] || '').trim(), prior = ledger.get(id);
  let at = String(row['Decision Date'] || '');
  if (auto) at = prior && prior.via === POLICY_VIA && prior.review_fingerprint === fp ? prior.approved_at : capturedAt; // stable: never re-exported
  else {
    const age = (Date.parse(capturedAt) - Date.parse(at)) / 864e5;
    if (manual && !(ACK.test(notes) && notes !== (audited.get(id) || {}).notes)) r.push('manual review not acknowledged for the current facts');
    if (!ISO_UTC.test(at)) r.push('Decision Date missing or not UTC ISO (Workflow 10 has not confirmed this approval)');
    else if (!(age >= -5 / 1440 && age <= maxAge)) r.push('approval older than ' + maxAge + ' days or dated in the future');
  }
  if (!/^https:\/\/\S+$/.test(String(job.job_url || ''))) r.push('job_url missing or not https');
  for (const k of ['job_id', 'company', 'title']) if (!String(job[k] || '').trim()) r.push(k + ' missing');
  if (String(job.description || '').trim().length < 200 || job.description_complete !== true) r.push('job description incomplete');
  if (r.length && !auto) return r;
  const rec = {
    application_id: id, job_id: job.job_id, profile_id: pid, application_status: 'Approved', duplicate_status: String(job.duplicate_check).toUpperCase(),
    manual_review: manual, manual_review_ack: manual ? notes : null,
    review: { queue: job.queue, matching_decision: job.matching_decision, match_category: job.match_category,
      missing_mandatory_qualifications: job.missing_mandatory_qualifications || [], application_method: job.application_method },
    approval: { approved: true, approved_via: auto ? POLICY_VIA : APPROVED_VIA, approved_at: at, cv_sha256: cvSha, review_fingerprint: fp },
    job: { company: job.company, title: job.title, location: job.location ?? null, job_url: job.job_url, application_email: job.application_email ?? null,
      contact_person: null, salutation: null, reference: null, address_lines: [], description: job.description, description_complete: true }
  };
  if (auto) {
    rec.approval.policy = { rule: POLICY_VIA, min_score: POLICY_MIN_SCORE[pid] || POLICY_MIN_SCORE.default, score: base.cv_match_score, sheet_fingerprint: row['Review Fingerprint'],
      // Language gaps are advisory for every profile: recorded for the human, never a policy blocker.
      language_warnings: (base.review_reasons || []).filter(x => LANG_ADVISORY.test(String(x))),
      warnings: (base.review_reasons || []).filter(x => !/^ELIGIBLE with score \d+$/.test(String(x)) && !LANG_ADVISORY.test(String(x))).concat(base.within_daily_capacity === false ? ['outside daily capacity'] : []) };
    // Workflow 15 records a drafted application in the Applications sheet; that own record must not revoke its unchanged, exported approval.
    const own = rec.duplicate_status === 'EXISTING_UNSENT' && prior && prior.approved_at === at;
    const why = policyBlockers(own ? Object.assign({}, rec, { duplicate_status: 'NEW' }) : rec).map(x => 'automatic policy: ' + x);
    if (!r.length && !why.length && !(prior && prior.approved_at === at) && policyLeft <= 0) why.push('automatic policy: daily automatic limit (' + policyLimit + ') reached; next run');
    if (r.length || why.length) return r.concat(why); // early gate failures first, then every policy blocker
    if (!(prior && prior.approved_at === at)) policyLeft--;
  }
  rec.approval.fingerprint = approvalFingerprint(rec);
  return rec;
}

const before = iso => new Date(Date.parse(iso) - 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const exports = [], revocations = [], already = [], rejected = [];
let notApproved = 0;
for (const [id, row] of live) {
  const ev = evaluate(id, row), prior = ledger.get(id);
  if (Array.isArray(ev)) {
    if (autoOn && ['', 'Pending'].includes(String(row['Human Decision'] || '').trim())) notQualified(id, ev, fresh.get(id) || row);
    if (prior) revocations.push({ application_id: id, revoked_at: capturedAt, reason: 'previously exported approval no longer valid: ' + ev[0] });
    if (row['Human Decision'] === 'Approve') rejected.push({ application_id: id, reasons: ev }); else notApproved++;
    continue;
  }
  if (prior && prior.approved_at === ev.approval.approved_at) { already.push({ application_id: id, batch_id: prior.batch_id }); continue; }
  // A newer approval supersedes an exported older one: revoke everything approved before it.
  if (prior) revocations.push({ application_id: id, revoked_at: before(ev.approval.approved_at), reason: 'superseded by a newer approval' });
  exports.push(ev);
}
// Jobs of this run that never reached the Review Queue sheet (rejected, analysis error, possible duplicate) are reported too.
if (autoOn) for (const [q, jobs] of Object.entries(summary.queues || {})) for (const j of jobs || []) if (!live.has(j.application_id))
  notQualified(j.application_id, ['not in the Review Queue sheet (queue ' + q + ')'].concat((j.review_reasons || []).map(x => clean(x, 300))), j);
// Best opportunities first (Workflow 09 order: score band, then verified e-mail routes).
const order = [...fresh.keys()];
exports.sort((a, b) => order.indexOf(a.application_id) - order.indexOf(b.application_id));
const selected = Object.fromEntries([...live].map(([id, r]) => [id, String(r['Selected Channel'] || '')]));
const delivery = exports.map(e => ({ application_id: e.application_id, recipient: e.job.application_email, method: e.review.application_method }));
return [{ json: { selected, delivery, captured_at: capturedAt, profile_id: P.id, exports, revocations, already_exported: already, rejected, incomplete_exports_in_inbox: incomplete, stats: {
  auto_policy: { enabled: autoOn, exported: exports.filter(e => e.approval.approved_via === POLICY_VIA).length, not_qualified: policyNotQualified }, live_rows: live.size, fresh_reviewable_jobs: fresh.size, ledger_ids: ledger.size, not_approved: notApproved, rejected_approvals: rejected.length,
  exportable: exports.length, already_exported: already.length, revocations: revocations.length } } }];
