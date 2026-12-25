// Approval contract v2 helpers (copied from Workflow 11) (n8n cannot import scripts/approval-contract.mjs).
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



// Workflow 12 rules evaluate documents here without the final document approval gate (that gate is what this workflow produces).
const cfg = { human_document_review_required: false };
const READY = 'DOCUMENTS_READY_FOR_REVIEW';
const REQUIRED = ['cover-letter.pdf', 'cv.pdf', 'email.txt', 'email.html']; // documents generated before metadata.attachments existed (e.g. the Betzold portal application)
// Files that must exist and match their metadata hashes: the attachments the renderer listed, plus the e-mail text for EMAIL.
const docSet = md => (md && Array.isArray(md.attachments) ? md.attachments.concat(md.delivery_channel === 'EMAIL' ? ['email.txt', 'email.html'] : []) : REQUIRED);
const attachmentsOf = md => (md && Array.isArray(md.attachments) ? md.attachments : ['cover-letter.pdf', 'cv.pdf']);
const EMAIL_RE = /^[^\s@<>()",;:]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const CLOSED = /applied|sent|interview|rejected|offer|closed|withdrawn/i;
const ROUTE_EMAIL = 'EMAIL_APPLICATION', ROUTE_PORTAL = 'PORTAL_APPLICATION';
// Automatic policy approval (Step 12). Never a human approval: approved_via = POLICY_VIA, Human Decision stays untouched.
// Only verified e-mail applications: ELIGIBLE, READY_FOR_APPROVAL, score >= POLICY_MIN_SCORE of the profile, no mandatory gaps, no warnings, no manual review.
// Same copy in n8n/workflow-11/build-export-plan.js, workflow-12/evaluate-route.js, workflow-14/evaluate-plan.js.
const POLICY_VIA = 'auto-policy/v1', POLICY_MIN_SCORE = { default: 75, fullstack: 75 };
// Approved by confirming the posting and its e-mail in Email Verification (Workflow 16 -> Workflow 10 note): that confirmation is the reviewer's
// approval, so its documents are approved like an automatic policy job (policy-approval.json, policy CONFIRM_VIA). A human decision still wins.
const CONFIRM_VIA = 'email-confirmation/v1', CONFIRMED_ACK = 'ACKNOWLEDGED: posting and e-mail confirmed by the reviewer in Email Verification, ';
function confirmedApproval(rec) {
  return !!rec && !!rec.approval && rec.approval.approved_via === 'review-queue-sheet' && rec.manual_review === true && String(rec.manual_review_ack || '').startsWith(CONFIRMED_ACK);
}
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

// Completed worker reports + their batch files -> one candidate per (application, version), newest version first.
function candidates(workerFiles, appFiles, root) {
  const reports = [], batches = new Map(), byDir = new Map();
  for (const x of workerFiles) {
    const j = x.json;
    if (!j) continue;
    if (j.schema === 'worker-batch/v1') batches.set(j.batch_id, j);
    else if (j.batch_id && Array.isArray(j.jobs)) reports.push(j);
  }
  for (const x of appFiles) { if (!byDir.has(x.dir)) byDir.set(x.dir, {}); byDir.get(x.dir)[x.name] = x; }
  const list = [];
  for (const rep of reports) for (const job of rep.jobs) {
    const b = batches.get(rep.batch_id);
    const rec = (b && b.queue && (b.queue.jobs || []).find(r => r.application_id === job.application_id)) || null;
    list.push({ batch_id: rep.batch_id, finished_at: rep.finished_at, job, rec, files: byDir.get(root + '/' + job.application_id + '/' + job.version) || null });
  }
  const vnum = v => parseInt(String(v).replace(/^v/, ''), 10) || 0;
  return list.sort((x, y) => String(x.job.application_id).localeCompare(String(y.job.application_id)) || vnum(y.job.version) - vnum(x.job.version) || String(y.finished_at).localeCompare(String(x.finished_at)));
}

// E-mail delivery (Step 10H): the recipient must come from an approved verified e-mail route that is still current in the Review Queue,
// and every attachment the employer requires must exist: cover letter, CV, human-approved supporting documents (separate or combined).
const KNOWN_RULES = ['separate_cover_letter_pdf', 'combined_supporting_pdf', 'pdf_only'], VERIFIED_MAX_DAYS = 14;
function approvedRequirements(method) {
  const m = /\(verification [0-9a-f]{12}\) \| attachments: ([^|]+) \| rules: ([^|]+)$/.exec(method), list = s => s.trim().split(/,\s*/).filter(x => x && x !== 'none' && x !== 'none stated');
  return m ? { documents: list(m[1]), rules: list(m[2]) } : null;
}
// Required documents missing from the validated attachments. Supporting documents count only when the renderer recorded them
// as human-approved (metadata.supporting_documents), as <type>.pdf or inside cv-and-documents.pdf.
function uncovered(req, md, files) {
  const att = attachmentsOf(md), has = n => att.includes(n) && !!files[n], combined = has('cv-and-documents.pdf');
  const sup = new Set(((md && md.supporting_documents) || []).map(d => d && d.type));
  const miss = req.documents.filter(d => d === 'cover_letter' ? !has('cover-letter.pdf') : d === 'cv' ? !(has('cv.pdf') || combined) : !(sup.has(d) && (has(d + '.pdf') || combined)));
  if (req.rules.includes('combined_supporting_pdf') && sup.size && !combined) miss.push('CV and supporting documents as one PDF');
  const limit = Math.min(...req.rules.map(r => /^max_size_(\d+)kb$/.exec(r)).filter(Boolean).map(m => m[1] * 1000));
  if (limit < Infinity && !(att.reduce((n, a) => n + (files[a] ? files[a].bytes : 0), 0) <= limit)) miss.push('PDF files within the employer limit of ' + limit + ' bytes');
  return miss;
}
function emailBlockers(email, method, req, row, files, md) {
  const why = [], vs = /^VERIFIED \((\d{4}-\d\d-\d\d)\)$/.exec(String(row['Verification Status'] || ''));
  if (!req || !method.startsWith('E-Mail to the verified employer address')) return ['application e-mail was not approved from an employer verification; not used'];
  if (!vs) why.push('employer verification is no longer valid in the Review Queue');
  else if ((Date.now() - Date.parse(vs[1])) / 864e5 > VERIFIED_MAX_DAYS + 1) why.push('verified e-mail is outdated (' + vs[1] + '): re-run the employer verification and Workflow 10');
  if (String(row['Verified Application Email'] || '').trim() !== email) why.push('verified application e-mail in the Review Queue differs from the approved recipient');
  if (String(row['Selected Channel'] || '').trim().toUpperCase() === 'PORTAL') why.push('Selected Channel is now PORTAL: run Workflow 10 and approve again');
  const missing = uncovered(req, md, files), rules = req.rules.filter(x => !KNOWN_RULES.includes(x) && !/^max_size_[1-9]\d*kb$/.test(x));
  if (missing.length) why.push('missing required attachments: ' + missing.join(', '));
  if (rules.length) why.push('unsupported attachment rules: ' + rules.join(', '));
  return why;
}

function decide(a, ctx) {
  const id = String(a.job.application_id || ''), ver = String(a.job.version || '');
  const r = { application_id: id, version: ver, batch_id: a.batch_id, company: null, title: null, route: null, delivery_ready: false,
    documents_valid: false, document_review_status: null, reasons: [], warnings: [], delivery: null };
  if (ctx.ledger.has(id + '|' + ver)) { r.route = 'DUPLICATE'; r.reasons.push('already prepared in an earlier run (delivery ledger)'); return r; }
  if (ctx.seen.has(id)) { r.route = 'DUPLICATE'; r.reasons.push('superseded by a newer document version or report of the same application'); return r; }
  ctx.seen.add(id);
  const reject = [], manual = [];
  if (!APP_ID.test(id)) manual.push('invalid application_id');
  if (!/^v\d+$/.test(ver)) manual.push('invalid document version');
  if (a.job.result !== 'documents_ready' || a.job.status !== READY) manual.push('worker result is ' + (a.job.result || 'missing') + ' / ' + (a.job.status || 'missing'));
  if (a.job.dir && !String(a.job.dir).replace(/\/$/, '').endsWith('/' + id + '/' + ver)) manual.push('worker report folder does not match the application id and version');

  // 1. Documents
  const m0 = manual.length, f = a.files || {};
  const md = f['metadata.json'] && f['metadata.json'].json, val = f['validation.json'] && f['validation.json'].json, rec = a.rec;
  const auto = !!rec && !!rec.approval && rec.approval.approved_via === POLICY_VIA;
  if (!md) manual.push('metadata.json missing or unreadable');
  if (!val) manual.push('validation.json missing or unreadable');
  const need = docSet(md), missing = need.filter(n => !f[n]);
  if (missing.length) manual.push('missing documents: ' + missing.join(', '));
  if (md) {
    r.company = (md.job && md.job.company) || null; r.title = (md.job && md.job.title) || null;
    if (md.application_id !== id || md.version !== ver) manual.push('metadata id or version differs from the worker report');
    if (md.status !== READY) manual.push('metadata status is ' + md.status);
    if (md.sent !== false) reject.push('metadata says the application was already sent');
    for (const n of need) {
      if (!md.files || !md.files[n]) manual.push('no metadata hash for ' + n);
      else if (f[n] && f[n].sha256 !== md.files[n]) manual.push('hash mismatch: ' + n);
    }
    if (Number(md.review_items) > 0) r.warnings.push(md.review_items + ' review item(s) flagged by the worker');
  }
  if (val) {
    if (val.errors !== 0 || (val.issues || []).length) manual.push('validation errors: ' + (val.errors || 0) + ', issues: ' + (val.issues || []).length);
    if (val.approval_checks !== 'passed') manual.push('worker approval checks: ' + val.approval_checks);
    if (val.cv_sha256_matches_approval !== true) manual.push('worker could not match the CV to the approval');
    if (val.pdf && (val.pdf.warnings || []).length) r.warnings.push('PDF warnings: ' + val.pdf.warnings.join('; '));
  }
  r.documents_valid = manual.length === m0 && !!md && !!val;

  // 2. Approval (exported record, metadata, current Review Queue, revocations, Applications, Blocklist)
  if (!rec) manual.push('approved batch record not found in the completed worker batches');
  else if (md) {
    const ap = md.approval || {};
    if (rec.application_id !== id || rec.application_status !== 'Approved') manual.push('batch record is not an approval for this application');
    if (approvalFingerprint(rec) !== rec.approval.fingerprint || ap.fingerprint !== rec.approval.fingerprint) manual.push('approval fingerprint invalid or differs from metadata');
    if (ap.review_fingerprint !== rec.approval.review_fingerprint || ap.approved_at !== rec.approval.approved_at) manual.push('metadata approval differs from the exported approval');
    if (md.profile_id !== rec.profile_id || md.cv_sha256 !== rec.approval.cv_sha256) manual.push('CV profile or CV hash differs from the approval');
    if (f['cv.pdf'] && f['cv.pdf'].sha256 !== rec.approval.cv_sha256) manual.push('cv.pdf is not the approved CV');
    if (ctx.cvByProfile.get(rec.profile_id) !== rec.approval.cv_sha256) manual.push('approved CV no longer matches the current CV file of profile ' + rec.profile_id);
    if (!OK_DUP.includes(String(rec.duplicate_status))) reject.push('duplicate status ' + rec.duplicate_status);
    const rv = ctx.revoked.get(id);
    if (rv && String(rv.revoked_at) >= String(rec.approval.approved_at)) reject.push('approval revoked: ' + (rv.reason || 'no reason given'));
    const row = ctx.reviewRows.get(id);
    if (!row) manual.push('application not found in the Review Queue');
    else if (auto) { // automatic policy: the human has not decided; any human decision overrides the policy
      const hd = String(row['Human Decision'] || '').trim();
      if (!ctx.autoPolicy) manual.push('automatic policy approvals are disabled (auto_policy_enabled = false)');
      if (!['', 'Pending'].includes(hd)) reject.push('Human Decision is now ' + hd + ' (overrides the automatic policy)');
      else if (row['Review Fingerprint'] !== (rec.approval.policy || {}).sheet_fingerprint) manual.push('job facts changed in the Review Queue since the automatic policy decision');
      for (const w of policyBlockers(rec)) manual.push('automatic policy: ' + w);
    }
    else if (row['Human Decision'] !== 'Approve') reject.push('Human Decision is now ' + (row['Human Decision'] || 'empty'));
    else {
      if (row['Review Fingerprint'] !== ap.review_fingerprint || row['Decision Date'] !== ap.approved_at) manual.push('approval changed in the Review Queue since the documents were generated');
      if (rec.manual_review && String(row['User Notes'] || '').trim() !== rec.manual_review_ack) manual.push('manual review acknowledgement changed');
    }
    const app = ctx.appRows.get(id);
    if (app && (CLOSED.test(String(app['Application Status'] || '')) || String(app['Applied Date'] || '').trim())) reject.push('Applications sheet status: ' + (app['Application Status'] || 'applied'));
    if (app && /@|e-?mail/i.test(String(app['Recruiter Email'] || '') + ' ' + String(app['Application Channel'] || '')) && !(rec.job && rec.job.application_email))
      r.warnings.push('Applications sheet mentions an e-mail route that is not verified from the posting; not used');
    if (ctx.blocked.has(String((md.job && md.job.company) || '').trim().toLowerCase())) reject.push('company is on the Blocklist');
  }

  // 3. Delivery route: only facts from the approved record (original posting). Never guess an address.
  let route = null;
  if (rec && md) {
    const method = String((rec.review && rec.review.application_method) || '');
    const email = rec.job && rec.job.application_email ? String(rec.job.application_email).trim() : '';
    const saysEmail = /\be-?mail\b/i.test(method);
    const saysPortal = /portal|posting|\bats\b|online|apply|bewerben|website|karriere|career|form/i.test(method);
    const url = String((rec.job && rec.job.job_url) || ''), req = approvedRequirements(method), qrow = ctx.reviewRows.get(id) || {};
    if (url !== String((md.job && md.job.job_url) || '')) manual.push('job URL differs between the approval and metadata');
    if (email) {
      if (!EMAIL_RE.test(email)) manual.push('application e-mail is not a valid address');
      else if (email !== String((md.job && md.job.application_email) || '')) manual.push('application e-mail differs between the approval and metadata');
      else if (saysPortal || !saysEmail) manual.push('conflicting application methods: e-mail address present but method is "' + method + '"');
      else { const why = emailBlockers(email, method, req, qrow, f, md); if (why.length) manual.push(...why); else route = ROUTE_EMAIL; }
    } else if (saysEmail) manual.push('posting asks for an e-mail application but no verified recipient address is available');
    else if (!method) manual.push('application method missing');
    else if (!/^https:\/\/\S+$/.test(url)) manual.push('portal application without a verified https job URL');
    else if (String(qrow['Selected Channel'] || '').trim().toUpperCase() === 'EMAIL') manual.push('Selected Channel is now EMAIL but the approval is for the portal: run Workflow 10 and approve again');
    else route = ROUTE_PORTAL;
    if (route && md.delivery_channel && md.delivery_channel !== (route === ROUTE_EMAIL ? 'EMAIL' : 'PORTAL')) manual.push('documents were generated for ' + md.delivery_channel + ', the approval is for ' + route);
    const dir = ctx.root + '/' + id + '/' + ver;
    if (route === ROUTE_EMAIL) r.delivery = { channel: 'EMAIL', required_documents: req.documents, verified_on: String(qrow['Verification Status']).slice(10, 20), to: email, subject: md.email_subject || '', text: f['email.txt'] && f['email.txt'].text, html: f['email.html'] && f['email.html'].text,
      required_rules: req.rules, attachments: attachmentsOf(md).map(n => dir + '/' + n) };
    if (route === ROUTE_PORTAL) r.delivery = { job_url: url, application_method: method,
      documents: { cover_letter: dir + '/cover-letter.pdf', cv: f['cv.pdf'] ? dir + '/cv.pdf' : null, message_text: f['email.txt'] ? dir + '/email.txt' : null },
      files: attachmentsOf(md).map(n => dir + '/' + n) };
    if (route === ROUTE_PORTAL && req) {
      r.delivery.official_vacancy_url = String(qrow['Official Vacancy URL'] || '');
      const extra = uncovered(req, md, f);
      if (extra.length) r.warnings.push('the portal asks for further documents, add them manually: ' + extra.join(', '));
    }
  }

  // 4. Final human document approval: document-approval.json in the version folder, bound to the current file hashes.
  // 4b. Automatic policy (Step 12): policy-approval.json (written by Workflow 14) replaces the human file only for policy approvals of
  // e-mail applications without warnings, and only while the Document Review row is undecided. A human decision always wins.
  const da = f['document-approval.json'] && f['document-approval.json'].json, pa = f['policy-approval.json'] && f['policy-approval.json'].json;
  const dr0 = ctx.docReview.get(id), hd0 = dr0 ? String(dr0['Review Decision'] || '').trim() : '';
  if (!cfg.human_document_review_required) r.document_review_status = 'NOT_REQUIRED';
  else if (!da && (auto || confirmedApproval(rec)) && route === ROUTE_EMAIL && md && rec) {
    if (!['', 'Pending'].includes(hd0)) { r.document_review_status = 'NOT_APPROVED_IN_SHEET'; r.warnings.push('Document Review decision ' + hd0 + ' overrides the automatic policy'); }
    else if (r.warnings.length) { r.document_review_status = 'PENDING_HUMAN_REVIEW'; r.warnings.push('warnings need a human document review'); }
    else if (!pa || !dr0) r.document_review_status = 'PENDING_POLICY'; // the documents must be visible in the Document Review tab
    else if (pa.schema === 'policy-approval/v1' && pa.application_id === id && pa.version === ver && pa.decision === 'AUTO_APPROVED' && pa.policy === (auto ? POLICY_VIA : CONFIRM_VIA) &&
      pa.approval_fingerprint === rec.approval.fingerprint && ISO_UTC.test(String(pa.decided_at || '')) &&
      docSet(md).every(n => f[n] && pa.documents_sha256 && pa.documents_sha256[n] === f[n].sha256)) r.document_review_status = ctx.autoPolicy ? 'AUTO_APPROVED' : 'PENDING_HUMAN_REVIEW';
    else if (pa.decision === 'AUTO_APPROVED') { r.document_review_status = 'INVALID'; manual.push('policy-approval.json does not match the current documents'); }
    else r.document_review_status = 'PENDING_HUMAN_REVIEW';
  }
  else if (!da) r.document_review_status = 'PENDING_HUMAN_REVIEW';
  else if (da.application_id === id && da.version === ver && da.decision === 'APPROVED' && ISO_UTC.test(String(da.reviewed_at || '')) &&
    docSet(md).every(n => f[n] && da.documents_sha256 && da.documents_sha256[n] === f[n].sha256)) {
    // The approval file alone is not enough: the current Document Review row (Workflow 14) must still be a matching Approve.
    const dr = ctx.docReview.get(id);
    if (dr && String(dr['Review Decision'] || '').trim() === 'Approve' && String(dr['Document Version'] || '') === ver && String(dr['Decision Date'] || '') === String(da.reviewed_at))
      r.document_review_status = 'APPROVED';
    else {
      r.document_review_status = 'NOT_APPROVED_IN_SHEET';
      r.warnings.push('document-approval.json exists but the Document Review row is ' + (dr ? 'not a matching Approve (decision ' + (dr['Review Decision'] || 'empty') + ', version ' + (dr['Document Version'] || '?') + ')' : 'missing') + '; not deliverable');
    }
  }
  else { r.document_review_status = 'INVALID'; manual.push('document-approval.json does not match the current documents'); }

  r.route = reject.length ? 'REJECTED' : manual.length ? 'MANUAL_REVIEW' : route;
  r.reasons = reject.concat(manual);
  if (!r.reasons.length) r.reasons.push(route === ROUTE_EMAIL ? 'verified application e-mail from the posting' : 'posting requires an application on the employer or job portal');
  if (r.route !== route) r.delivery = null;
  r.delivery_ready = !!r.delivery && ['APPROVED', 'NOT_REQUIRED', 'AUTO_APPROVED'].includes(r.document_review_status);
  if (r.route === ROUTE_PORTAL || r.route === ROUTE_EMAIL) r.next_action = r.delivery_ready
    ? (r.route === ROUTE_EMAIL ? 'Ready for a Gmail draft (not enabled in this version)' : 'Submit manually on the portal with the listed documents')
    : r.document_review_status === 'PENDING_POLICY' ? 'Workflow 14 records the automatic policy approval (all checks passed)'
    : (r.document_review_status === 'NOT_APPROVED_IN_SHEET' ? 'Approve the documents again in the Document Review tab (Workflow 14)' : 'Review and approve the documents in the Document Review tab (Workflow 14)');
  else r.next_action = r.route === 'MANUAL_REVIEW' ? 'Resolve the listed reasons manually' : 'No action';
  return r;
}

function run(workerFiles, appFiles, d) {
  const ctx = { root: d.root, seen: new Set(), ledger: new Set(d.ledger), revoked: new Map(d.revocations.map(v => [v.application_id, v])),
    reviewRows: new Map(d.reviewRows.filter(x => x['Application ID'] && !String(x['Application ID']).startsWith('AUDIT|')).map(x => [String(x['Application ID']), x])),
    appRows: new Map(d.appRows.filter(x => x['Application ID']).map(x => [String(x['Application ID']), x])),
    blocked: new Set(d.blocklist.map(v => String(v).trim().toLowerCase()).filter(Boolean)), cvByProfile: new Map(d.cvs) };
  return candidates(workerFiles, appFiles, d.root).map(a => decide(a, ctx));
}


// Approval-file helpers (Workflow 14). document-approval.json uses exactly the Workflow 12 contract:
// { application_id, version, decision: 'APPROVED', reviewed_at: <UTC ISO>, documents_sha256: { every file of the version's document set } }.
// Legacy versions (no metadata.attachments) keep the 4-file set.
const DOC_FILES = ['cover-letter.pdf', 'cv.pdf', 'email.txt', 'email.html'];
const ISO_UTC_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;
// True when the existing document-approval.json is exactly the approval this row would produce (already written earlier).
function approvalFileMatches(d, reviewedAt) {
  const ex = d.existing_approval;
  if (!ex || ex.decision !== 'APPROVED' || !ISO_UTC_RE.test(String(reviewedAt || ''))) return false;
  const want = { application_id: d.id, version: d.ver, decision: 'APPROVED', reviewed_at: String(reviewedAt), documents_sha256: {} };
  for (const n of d.names || DOC_FILES) want.documents_sha256[n] = d.hashes[n];
  return JSON.stringify(ex) === JSON.stringify(want);
}
function approvalPlan(docs, rows, nowIso) {
  const byId = new Map(rows.filter(r => r && r['Application ID'] && !String(r['Application ID']).startsWith('AUDIT|')).map(r => [String(r['Application ID']), r]));
  const writes = [], kept = [];
  for (const d of docs) {
    const row = byId.get(d.id), ex = d.existing_approval, path = d.dir + '/document-approval.json';
    const ok = !d.submitted && !!row && String(row['Review Decision'] || '').trim() === 'Approve' && d.valid && row['Document Fingerprint'] === d.fp &&
      ISO_UTC_RE.test(String(row['Decision Date'] || '')) && (d.names || DOC_FILES).every(n => d.hashes[n]);
    if (ok) {
      const want = { application_id: d.id, version: d.ver, decision: 'APPROVED', reviewed_at: String(row['Decision Date']), documents_sha256: {} };
      for (const n of d.names || DOC_FILES) want.documents_sha256[n] = d.hashes[n];
      if (ex && JSON.stringify(ex) === JSON.stringify(want)) kept.push(d.id);
      else writes.push({ kind: 'APPROVE', application_id: d.id, version: d.ver, path, json: want });
    } else if (d.submitted && ex && ex.decision === 'APPROVED') {
      // Submitted: the approval stays as history, but the file no longer authorizes a delivery (Workflows 12 and 13 accept only APPROVED).
      writes.push({ kind: 'SUBMITTED', application_id: d.id, version: d.ver, path, json: Object.assign({}, ex, { decision: 'SUBMITTED', approved_decision: 'APPROVED', submitted_recorded_at: nowIso }) });
    } else if (ex && ex.decision === 'APPROVED') {
      const why = !row ? 'not in Document Review' : String(row['Review Decision'] || '').trim() !== 'Approve' ? 'Review Decision is ' + (row['Review Decision'] || 'empty')
        : !d.valid ? 'validation failed' : row['Document Fingerprint'] !== d.fp ? 'documents or delivery facts changed' : 'no confirmed Decision Date';
      writes.push({ kind: 'REVOKE', application_id: d.id, version: d.ver, path, json: Object.assign({}, ex, { decision: 'REVOKED', revoked_at: nowIso, revoked_reason: why }) });
    }
  }
  return { writes, kept };
}

// Evaluate & Plan (Workflow 14): discovers completed worker documents, validates them with the Workflow 12 rules
// (copied above at build time; final document approval gate off), and plans the Document Review sheet sync.
// Never approves anything. Existing rows never get Review Decision or User Notes rewritten from this read, except an
// Approve/Regenerate reset to Pending after a material change (Guard Resets drops it if the human changed it meanwhile).
const COLS = ['Application ID', 'Company', 'Job Title', 'Match Score', 'Document Version', 'Delivery Method', 'Recipient Email', 'Application URL',
  'Cover Letter Path', 'CV Path', 'Email Preview', 'Validation Status', 'Review Decision', 'User Notes', 'Decision Date', 'Document Fingerprint', 'Delivery Status'];
const DECISIONS = ['Pending', 'Approve', 'Regenerate', 'Skip'];
const clip = (v, n) => String(v === null || v === undefined ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, n);

const SUBMITTED_STATUS = /applied|sent|interview|rejected|offer|follow/i, SUBMITTED_NOTE = 'Submitted - document approval kept as history; blocked from redelivery';
const isSubmitted = app => !!app && (SUBMITTED_STATUS.test(String(app['Application Status'] || '')) || String(app['Applied Date'] || '').trim() !== '');
function reviewDocs(workerFiles, appFiles, d) {
  const ctx = { root: d.root, seen: new Set(), ledger: new Set(), revoked: new Map(d.revocations.map(v => [v.application_id, v])),
    reviewRows: new Map(d.reviewRows.filter(x => x['Application ID'] && !String(x['Application ID']).startsWith('AUDIT|')).map(x => [String(x['Application ID']), x])),
    appRows: new Map(d.appRows.filter(x => x['Application ID']).map(x => [String(x['Application ID']), x])),
    blocked: new Set(d.blocklist.map(v => String(v).trim().toLowerCase()).filter(Boolean)), cvByProfile: new Map(d.cvs), docReview: new Map(), autoPolicy: d.autoPolicy === true };
  const docs = [];
  for (const a of candidates(workerFiles, appFiles, d.root)) {
    const r = decide(a, ctx);
    if (r.route === 'DUPLICATE') continue; // one row per application: the newest document version
    const f = a.files || {}, md = (f['metadata.json'] && f['metadata.json'].json) || {}, rec = a.rec || {};
    const hashes = {};
    const names = docSet(md);
    for (const n of names) hashes[n] = f[n] ? f[n].sha256 : null;
    const valid = r.route === ROUTE_EMAIL || r.route === ROUTE_PORTAL;
    const to = r.route === ROUTE_EMAIL && r.delivery ? r.delivery.to : '';
    const url = String((rec.job && rec.job.job_url) || (md.job && md.job.job_url) || '');
    const method = String((rec.review && rec.review.application_method) || '');
    const local = String(a.job.dir || '').replace(/\/$/, '') || (d.root + '/' + r.application_id + '/' + r.version);
    const fp = 'dfp1-' + sha256(JSON.stringify({ id: r.application_id, ver: r.version, route: r.route, to, url, method, docs: hashes,
      approval: (md.approval || {}).fingerprint || null, cv: md.cv_sha256 || null, valid })).slice(0, 24);
    const row = ctx.reviewRows.get(r.application_id) || {};
    const da = f['document-approval.json'];
    docs.push({ submitted: isSubmitted(ctx.appRows.get(r.application_id)), id: r.application_id, ver: r.version, company: r.company, title: r.title, score: Number.isFinite(Number(row['Match Score'])) && row['Match Score'] !== '' ? Number(row['Match Score']) : '',
      route: r.route, valid, to, url, cover: local + '/cover-letter.pdf', cv: local + '/' + (names.includes('cv-and-documents.pdf') ? 'cv-and-documents.pdf' : 'cv.pdf'), preview: clip(f['email.txt'] && f['email.txt'].text, 600),
      validation: clip(valid ? 'VALID' + (r.warnings.length ? ' (warnings: ' + r.warnings.join('; ') + ')' : '') : r.route + ': ' + r.reasons.join('; '), 1500),
      fp, hashes, names, dir: d.root + '/' + r.application_id + '/' + r.version, existing_approval: da ? (da.json || { parse_error: true }) : null,
      auto: (rec.approval || {}).approved_via === POLICY_VIA ? POLICY_VIA : confirmedApproval(rec) ? CONFIRM_VIA : null, approval_fp: (rec.approval || {}).fingerprint || null, warnings: r.warnings.length, review_status: r.document_review_status,
      existing_policy: f['policy-approval.json'] ? (f['policy-approval.json'].json || { parse_error: true }) : null });
  }
  return docs;
}

function statusFor(decision, d, valid, filesEnabled, fileOk) {
  if (decision === 'Approve') return valid ? 'Approved - document-approval.json ' + (filesEnabled ? 'written' : fileOk ? 'valid (already written)' : 'not written yet (file writing disabled)') + '; ' +
    (d.route === ROUTE_EMAIL ? 'then Gmail draft (Workflow 13)' : 'then submit manually on the portal') : 'Approval blocked - validation failed (see Validation Status)';
  if (decision === 'Regenerate') return 'Regeneration requested - run the Claude Worker for a new document version';
  if (decision === 'Skip') return 'Skipped by user';
  return d.valid ? 'Awaiting document review' : 'Not reviewable - see Validation Status';
}

function planSync(docs, existing, ctx) {
  const out = [], stats = { documents: docs.length, created: 0, updated: 0, invalidated: 0, audits: 0, stale: 0 };
  const live = new Map();
  for (const r of existing) { const id = String(r['Application ID'] || ''); if (id && !id.startsWith('AUDIT|') && !live.has(id)) live.set(id, r); }
  const seen = new Set();
  for (const d of docs) {
    seen.add(d.id);
    const row = { 'Application ID': d.id, 'Company': clip(d.company, 300), 'Job Title': clip(d.title, 300), 'Match Score': d.score, 'Document Version': d.ver,
      'Delivery Method': d.route, 'Recipient Email': d.to, 'Application URL': clip(d.url, 2000), 'Cover Letter Path': d.cover, 'CV Path': d.cv,
      'Email Preview': d.preview, 'Validation Status': d.validation, 'Document Fingerprint': d.fp };
    const old = live.get(d.id);
    if (d.submitted) { // history: decision, date, notes and fingerprint are never touched again
      if (old && old['Delivery Status'] !== SUBMITTED_NOTE) { out.push({ 'Application ID': d.id, 'Delivery Status': SUBMITTED_NOTE }); stats.updated++; }
      continue;
    }
    if (!old) {
      Object.assign(row, { 'Review Decision': 'Pending', 'User Notes': '', 'Decision Date': '', 'Delivery Status': statusFor('Pending', d, false, ctx.filesEnabled) });
      stats.created++; out.push(row); continue;
    }
    stats.updated++;
    const decision = String(old['Review Decision'] || 'Pending').trim(), notes = String(old['User Notes'] || '').trim();
    const changed = old['Document Fingerprint'] !== d.fp;
    if (changed && (['Approve', 'Regenerate'].includes(decision) || notes)) {
      const audit = {};
      COLS.forEach(c => { audit[c] = old[c] === undefined ? '' : old[c]; });
      audit['Application ID'] = 'AUDIT|' + d.id + '|' + ctx.stamp;
      audit['Delivery Status'] = 'Audit - previous review superseded (documents or delivery facts changed)';
      out.push(audit); stats.audits++;
    }
    if (changed && ['Approve', 'Regenerate'].includes(decision)) {
      Object.assign(row, { 'Review Decision': 'Pending', 'Decision Date': '', _seen_decision: decision,
        'Delivery Status': 'Re-review required - documents or delivery facts changed (previous decision in audit row)' });
      stats.invalidated++;
    } else {
      const valid = decision === 'Approve' && d.valid, oldDate = String(old['Decision Date'] || '');
      const date = valid ? (ISO_UTC_RE.test(oldDate) ? oldDate : ctx.nowIso) : '';
      if (date !== oldDate) row['Decision Date'] = date;
      row['Delivery Status'] = DECISIONS.includes(decision) ? statusFor(decision, d, valid, ctx.filesEnabled, valid && approvalFileMatches(d, date)) : 'Invalid Review Decision - choose Pending, Approve, Regenerate or Skip';
    }
    out.push(row);
  }
  for (const [id, r] of live) {
    if (seen.has(id)) continue;
    const s = 'Stale - documents no longer discovered (not deliverable)';
    if (r['Delivery Status'] === s) continue;
    out.push({ 'Application ID': id, 'Delivery Status': s }); stats.stale++;
  }
  return { rows: out, stats };
}

// ---------- Real documents ----------
const C = $('Configuration').first().json;
const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), stamp = nowIso.replace(/[-:TZ]/g, '');
const L = n => $(n).first().json.files || [];
const rowsOf = n => $(n).all().map(i => i.json).filter(x => x && Object.keys(x).length);
const revFiles = L('Load Revocations');
if (revFiles.some(x => x.parse_error)) throw new Error('A revocation file is unreadable: nothing synced.');
const realDocs = reviewDocs(L('Load Worker Files'), L('Load Application Files'), { root: String(C.applications_dir).replace(/\/$/, ''),
  revocations: revFiles.map(x => x.json).filter(Boolean), reviewRows: rowsOf('Read Review Queue'), appRows: rowsOf('Read Applications'),
  blocklist: rowsOf('Read Blocklist').flatMap(x => Object.entries(x).filter(([k]) => k !== 'row_number').map(([, v]) => v)),
  cvs: L('Load CV Files').filter(x => /\.pdf$/.test(x.name)).map(x => [x.name.replace(/\.pdf$/, ''), x.sha256]), autoPolicy: C.auto_policy_enabled === true });
const existing = $('Read Document Review').all().map(i => i.json).filter(r => r && r['Application ID']);
const plan = planSync(realDocs, existing, { nowIso, stamp, filesEnabled: C.approval_files_enabled === true });

// ---------- Self-tests (fictional, in memory; reuses the Workflow 12 fixtures; expected outcomes live in Test Oracle) ----------
const T = {};
{
  const fx = (() => {
// Synthetic Delivery Fixtures (Workflow 12): fictional records in memory only. Never written, never sent, never mixed with real data.
// Prepended at build time: contract-lib (sha256, approvalFingerprint).
const ROOT = '/synthetic/applications', NOW = '2026-12-17T10:00:00Z', CV = sha256('fictional cv');
const NAMES = ['cover-letter.pdf', 'cv.pdf', 'email.txt', 'email.html'];
const hashOf = n => (n === 'cv.pdf' ? CV : sha256('fictional ' + n));
function mk(t, o = {}) {
  const id = 'APP-SYN' + t, ver = o.ver || 'v1', dir = ROOT + '/' + id + '/' + ver;
  const rec = { application_id: id, job_id: 'syn:' + t, profile_id: 'syn-profile', application_status: 'Approved', duplicate_status: 'NEW',
    manual_review: false, manual_review_ack: null, review: { application_method: o.method || 'Employer portal (apply on the posting)' },
    approval: { approved: true, approved_via: 'review-queue-sheet', approved_at: NOW, cv_sha256: CV, review_fingerprint: 'fp2-' + t.toLowerCase().padEnd(24, '0') },
    job: { company: 'Fictional Co ' + t, title: 'Fictional role', job_url: 'https://fictional.example/' + t, application_email: o.email || null, description: 'Fictional description' } };
  rec.approval.fingerprint = approvalFingerprint(rec);
  const present = NAMES.filter(n => !(o.drop || []).includes(n));
  const hashes = {};
  for (const n of NAMES) hashes[n] = hashOf(n);
  if (o.badHash) hashes['cover-letter.pdf'] = sha256('tampered');
  const md = { application_id: id, version: ver, status: 'DOCUMENTS_READY_FOR_REVIEW', sent: false, profile_id: 'syn-profile', cv_sha256: CV,
    approval: { fingerprint: rec.approval.fingerprint, review_fingerprint: rec.approval.review_fingerprint, approved_via: 'review-queue-sheet', approved_at: NOW },
    job: { company: rec.job.company, title: rec.job.title, job_url: rec.job.job_url, application_email: rec.job.application_email },
    email_subject: 'Fictional application ' + t, review_items: 0, files: hashes };
  const val = { errors: 0, issues: [], pdf: { warnings: [] }, cv_sha256_matches_approval: true, approval_checks: 'passed' };
  const files = present.map(n => ({ dir, name: n, sha256: hashOf(n), text: n.startsWith('email.') ? 'Fictional ' + n : undefined }))
    .concat([{ dir, name: 'metadata.json', json: md }, { dir, name: 'validation.json', json: val }]);
  if (!o.noDocApproval) {
    const ds = {};
    for (const n of present) ds[n] = hashOf(n);
    files.push({ dir, name: 'document-approval.json', json: { application_id: id, version: ver, decision: 'APPROVED', reviewed_at: '2026-12-17T12:00:00Z', documents_sha256: ds } });
  }
  return { rec, files, job: { application_id: id, version: ver, result: 'documents_ready', status: 'DOCUMENTS_READY_FOR_REVIEW', dir: '/host/applications/' + id + '/' + ver, review_items: 0 } };
}
const C = [
  mk('S01', { method: 'E-Mail to the verified employer address (verification 0123456789ab) | attachments: cover_letter, cv | rules: separate_cover_letter_pdf', email: 'jobs@fictional-company.example' }), // valid e-mail application
  mk('S02', { ver: 'v2' }), mk('S02', { ver: 'v1' }),                                                      // portal; older version = duplicate
  mk('S03', { method: 'Application by e-mail only' }),                                                     // missing recipient
  mk('S04', { badHash: true }),                                                                            // invalid attachment hash
  mk('S05'),                                                                                               // revoked approval
  mk('S06'),                                                                                               // duplicate (delivery ledger)
  mk('S07', { drop: ['email.html'] }),                                                                     // missing documents
  mk('S08', { noDocApproval: true }),                                                                      // missing final document approval
  mk('S09', { method: 'Employer portal (apply on the posting)', email: 'hr@fictional-company.example' }),   // conflicting methods
  mk('S15', { method: 'E-Mail to the verified employer address (verification 0123456789ab) | attachments: certificates, cover_letter, cv | rules: combined_supporting_pdf', email: 'jobs@fictional-company.example' }), // required certificates missing
  mk('S16', { method: 'E-Mail to the verified employer address (verification 0123456789ab) | attachments: none stated | rules: none', email: 'jobs@fictional-company.example' }), // outdated verification
  mk('S17', { method: 'E-Mail to the verified employer address (verification 0123456789ab) | attachments: none stated | rules: none', email: 'jobs@fictional-company.example' }), // channel switched to PORTAL
  mk('S18', { method: 'E-Mail to the address given in the job ad', email: 'jobs@fictional-company.example' }), // never verified
  mk('S19', { method: 'Employer portal (verification 0123456789ab) | attachments: certificates | rules: none' }), // verified portal
  mk('S10'), mk('S11'), mk('S12'), mk('S13')                                                               // applied, decision withdrawn, approval changed, blocklisted
];
const recs = [];
for (const c of C) if (!recs.some(r => r.application_id === c.rec.application_id)) recs.push(c.rec);
const workerFiles = [
  { json: { schema: 'worker-batch/v1', batch_id: 'syn-batch-1', queue: { schema: 'approved-jobs/v1', jobs: recs } } },
  { json: { batch_id: 'syn-batch-1', status: 'completed', finished_at: NOW, jobs: C.map(c => c.job) } }
];
const reviewRows = recs.map(r => ({ 'Application ID': r.application_id, 'Human Decision': r.application_id.endsWith('S11') ? 'Skip' : 'Approve', 'User Notes': '',
  'Review Fingerprint': r.application_id.endsWith('S12') ? 'fp2-changed0000000000000000' : r.approval.review_fingerprint, 'Decision Date': NOW,
  ...(r.job.application_email && !r.application_id.endsWith('S18') ? { 'Verification Status': 'VERIFIED (' + (r.application_id.endsWith('S16') ? '2026-01-01' : new Date().toISOString().slice(0, 10)) + ')',
    'Verified Application Email': r.job.application_email, 'Selected Channel': r.application_id.endsWith('S17') ? 'PORTAL' : 'EMAIL' } : {}) }));
return [{ json: { workerFiles, appFiles: C.flatMap(c => c.files), d: { root: ROOT, ledger: ['APP-SYNS06|v1'],
  revocations: [{ application_id: 'APP-SYNS05', revoked_at: '2026-12-17T11:00:00Z', reason: 'fictional revocation' }],
  reviewRows, appRows: [{ 'Application ID': 'APP-SYNS10', 'Application Status': 'Applied', 'Applied Date': '2026-12-16' }],
  blocklist: ['Fictional Co S13'], cvs: [['syn-profile', CV]] } } }];
  })()[0].json;
  const d = Object.assign({}, fx.d, { ledger: [] });
  const docs = reviewDocs(fx.workerFiles, fx.appFiles, d), D = id => docs.find(x => x.id === 'APP-SYN' + id) || {};
  const row = (id, decision, o = {}) => Object.assign({ 'Application ID': 'APP-SYN' + id, 'Review Decision': decision, 'User Notes': '', 'Decision Date': '', 'Document Fingerprint': D(id).fp, 'Delivery Status': '' }, o);
  const sheet = [row('S08', 'Approve'), row('S02', 'Approve', { 'Decision Date': '2026-12-17T12:00:00Z' }), row('S01', 'Regenerate'),
    row('S09', 'Skip', { 'Document Fingerprint': 'dfp1-old000000000000000000', 'User Notes': 'skip note' }),
    row('S04', 'Approve', { 'Document Fingerprint': 'dfp1-old000000000000000000', 'User Notes': 'keep', 'Decision Date': '2026-12-16T09:00:00Z' }),
    row('S05', 'Approve', { 'Decision Date': '2026-12-16T09:00:00Z' }), row('S07', 'Yes'), row('S10', 'Approve', { 'Document Fingerprint': 'dfp1-beforesubmission', 'User Notes': 'history', 'Decision Date': '2026-12-16T09:00:00Z' }), row('OLD1', 'Pending', { 'Document Fingerprint': 'dfp1-x' })];
  const p = planSync(docs, sheet, { nowIso: '2026-12-18T08:00:00Z', stamp: '20261218080000', filesEnabled: false });
  const after = sheet.map(r => Object.assign({}, r)), by = new Map(after.map(r => [r['Application ID'], r]));
  for (const w of p.rows) { const { _seen_decision, ...x } = w; if (by.has(x['Application ID'])) Object.assign(by.get(x['Application ID']), x); else { after.push(x); by.set(x['Application ID'], x); } }
  const ap = approvalPlan(docs, after, '2026-12-18T08:00:00Z');
  const W = id => p.rows.find(r => r['Application ID'] === 'APP-SYN' + id) || {}, S = id => by.get('APP-SYN' + id) || {};
  const AW = (id, kind) => ap.writes.find(w => w.application_id === 'APP-SYN' + id && w.kind === kind);
  // Cross-check: the generated approval for S08 must pass the Workflow 12 contract (final document approval gate on).
  let crossCheck = null;
  const w8 = AW('S08', 'APPROVE');
  if (w8) {
    const a = candidates(fx.workerFiles, fx.appFiles, d.root).find(c => c.job.application_id === 'APP-SYNS08');
    a.files = Object.assign({}, a.files, { 'document-approval.json': { name: 'document-approval.json', json: w8.json } });
    cfg.human_document_review_required = true;
    const ctx2 = { root: d.root, seen: new Set(), ledger: new Set(), revoked: new Map(), reviewRows: new Map(d.reviewRows.map(x => [x['Application ID'], x])), appRows: new Map(), blocked: new Set(), cvByProfile: new Map(d.cvs),
      docReview: new Map(after.map(x => [x['Application ID'], x])) }; // the Document Review sheet as synced: Workflow 12 also requires a matching Approve row
    const r = decide(a, ctx2);
    cfg.human_document_review_required = false;
    crossCheck = { route: r.route, document_review_status: r.document_review_status, delivery_ready: r.delivery_ready };
  }
  T.docs = docs.map(x => ({ id: x.id, ver: x.ver, route: x.route, valid: x.valid, to: x.to, fp: x.fp }));
  T.rows = p.rows.map(r => ({ id: r['Application ID'], keys: Object.keys(r) }));
  T.sheet = after.map(r => ({ id: r['Application ID'], decision: r['Review Decision'], date: r['Decision Date'], notes: r['User Notes'], status: r['Delivery Status'] }));
  T.writes = ap.writes.map(w => ({ id: w.application_id, kind: w.kind, keys: Object.keys(w.json), reason: w.json.revoked_reason || null })); T.kept = ap.kept;
  T.cross_check = crossCheck; T.stats = p.stats;
  T.checks = {
    one_row_per_application: docs.filter(x => x.id === 'APP-SYNS02').length === 1 && D('S02').ver === 'v2',
    new_rows_pending: ['S03', 'S06'].every(t => S(t)['Review Decision'] === 'Pending' && S(t)['Decision Date'] === ''),
    approve_sets_utc_date: /^2026-12-18T08:00:00Z$/.test(S('S08')['Decision Date']),
    approve_writes_contract_file: !!w8 && JSON.stringify(Object.keys(w8.json)) === JSON.stringify(['application_id', 'version', 'decision', 'reviewed_at', 'documents_sha256']) &&
      JSON.stringify(Object.keys(w8.json.documents_sha256)) === JSON.stringify(DOC_FILES) && w8.json.reviewed_at === S('S08')['Decision Date'],
    approval_passes_workflow12: !!crossCheck && crossCheck.document_review_status === 'APPROVED' && crossCheck.route === 'PORTAL_APPLICATION',
    identical_approval_not_rewritten: ap.kept.includes('APP-SYNS02') && !ap.writes.some(w => w.application_id === 'APP-SYNS02'),
    regenerate_preserved: S('S01')['Review Decision'] === 'Regenerate' && /Regeneration requested/.test(S('S01')['Delivery Status']) && !('Review Decision' in W('S01')),
    submitted_approval_kept: S('S10')['Review Decision'] === 'Approve' && S('S10')['Decision Date'] === '2026-12-16T09:00:00Z' && S('S10')['User Notes'] === 'history' && S('S10')['Document Fingerprint'] === 'dfp1-beforesubmission' &&
      S('S10')['Delivery Status'] === SUBMITTED_NOTE && !after.some(r => String(r['Application ID']).startsWith('AUDIT|APP-SYNS10|')),
    submitted_blocked_from_redelivery: D('S10').valid === false && D('S10').route === 'REJECTED' && !AW('S10', 'APPROVE') && !AW('S10', 'REVOKE') && (AW('S10', 'SUBMITTED') || { json: {} }).json.decision === 'SUBMITTED',
    submitted_not_rewritten: !planSync(docs, after, { nowIso: '2026-12-19T08:00:00Z', stamp: '20261219080000', filesEnabled: false }).rows.some(r => r['Application ID'].includes('APP-SYNS10')),
    regenerate_revokes_old_approval: !!AW('S01', 'REVOKE'),
    skip_preserved_after_change: S('S09')['Review Decision'] === 'Skip' && !('Review Decision' in W('S09')) && after.some(r => String(r['Application ID']).startsWith('AUDIT|APP-SYNS09|')),
    changed_documents_reset: S('S04')['Review Decision'] === 'Pending' && S('S04')['Decision Date'] === '' && S('S04')['User Notes'] === 'keep' &&
      after.some(r => String(r['Application ID']).startsWith('AUDIT|APP-SYNS04|') && r['Review Decision'] === 'Approve' && r['User Notes'] === 'keep') && !!AW('S04', 'REVOKE'),
    revoked_approval_blocks: !D('S05').valid && S('S05')['Decision Date'] === '' && /Approval blocked/.test(S('S05')['Delivery Status']) && !!AW('S05', 'REVOKE') && !AW('S05', 'APPROVE'),
    invalid_decision_flagged: /Invalid Review Decision/.test(S('S07')['Delivery Status']),
    stale_row_marked: /^Stale/.test(by.get('APP-SYNOLD1')['Delivery Status']),
    notes_never_written_for_existing: p.rows.filter(r => sheet.some(s => s['Application ID'] === r['Application ID'])).every(r => !('User Notes' in r)),
    decisions_only_reset_to_pending: p.rows.filter(r => sheet.some(s => s['Application ID'] === r['Application ID']) && 'Review Decision' in r).every(r => r['Review Decision'] === 'Pending'),
    unverified_or_incomplete_email_blocked: ['S15', 'S16', 'S17', 'S18'].every(t => D(t).valid === false && D(t).to === '') && /missing required attachments: certificates/.test(D('S15').validation),
    email_recipient_from_record_only: D('S01').route === 'EMAIL_APPLICATION' && D('S01').to === 'jobs@fictional-company.example',
    portal_has_no_recipient: docs.filter(x => x.route !== 'EMAIL_APPLICATION').every(x => x.to === ''),
    existing_valid_file_status: /valid \(already written\)/.test(S('S02')['Delivery Status']) && /not written yet/.test(S('S08')['Delivery Status']),
    fingerprint_format: docs.every(x => /^dfp1-[0-9a-f]{24}$/.test(x.fp)),
    no_approval_without_valid_human_approve: ap.writes.filter(w => w.kind === 'APPROVE').every(w => S(w.application_id.replace('APP-SYN', ''))['Review Decision'] === 'Approve')
  };
}
return [{ json: { rows: plan.rows, stats: plan.stats, existing_rows: existing.length, existing_ids: existing.map(r => String(r['Application ID'])), now: nowIso,
  docs: realDocs, fingerprints: realDocs.map(x => x.id + '=' + x.fp), self_tests: T } }];