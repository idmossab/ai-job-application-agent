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


// Evaluate & Route (Workflow 12): validates generated application documents and routes each application.
// Prepended at build time: contract-lib (approval contract v2 helpers). Never sends, never creates drafts, never writes files.
// The same rules run on the real records and on the synthetic fixtures.
const cfg = $('Configuration').first().json;
if (cfg.gmail_enabled !== false || cfg.automatic_sending !== false)
  throw new Error('Stopped: gmail_enabled and automatic_sending must stay false (Gmail drafts and sending are not implemented in this version).');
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
    blocked: new Set(d.blocklist.map(v => String(v).trim().toLowerCase()).filter(Boolean)), cvByProfile: new Map(d.cvs),
    autoPolicy: cfg.auto_policy_enabled === true, docReview: new Map((d.docReviewRows || []).filter(x => x['Application ID'] && !String(x['Application ID']).startsWith('AUDIT|')).map(x => [String(x['Application ID']), x])) };
  return candidates(workerFiles, appFiles, d.root).map(a => decide(a, ctx));
}

// Real records
const L = n => $(n).first().json.files || [];
const rowsOf = n => $(n).all().map(i => i.json).filter(x => x && Object.keys(x).length);
const ledgerFiles = L('Load Delivery Ledger'), revFiles = L('Load Revocations');
if (ledgerFiles.concat(revFiles).some(x => x.parse_error)) throw new Error('A delivery ledger or revocation file is unreadable: nothing evaluated.');
const real = run(L('Load Worker Files'), L('Load Application Files'), { root: String(cfg.applications_dir).replace(/\/$/, ''),
  ledger: ledgerFiles.filter(x => x.json).map(x => x.json.application_id + '|' + x.json.version),
  revocations: revFiles.map(x => x.json).filter(Boolean),
  reviewRows: rowsOf('Read Review Queue'), appRows: rowsOf('Read Applications'), docReviewRows: rowsOf('Read Document Review'),
  blocklist: rowsOf('Read Blocklist').flatMap(x => Object.entries(x).filter(([k]) => k !== 'row_number').map(([, v]) => v)),
  cvs: L('Load CV Files').filter(x => /\.pdf$/.test(x.name)).map(x => [x.name.replace(/\.pdf$/, ''), x.sha256]) });
const max = Math.max(0, Number(cfg.max_applications) || 0);
let n = 0;
for (const x of real) if (x.delivery_ready && ++n > max) { x.delivery_ready = false; x.warnings.push('over max_applications (' + max + '): prepare in a later run'); }

// Synthetic records (fixtures only, isolated from real data)
const fx = $('Synthetic Delivery Fixtures').first().json;
const synthetic = run(fx.workerFiles, fx.appFiles, fx.d);
return [{ json: { evaluated_at: new Date().toISOString(), records: real, synthetic_records: synthetic,
  unreadable_files: L('Load Worker Files').concat(L('Load Application Files')).filter(x => x.parse_error).map(x => x.dir + '/' + x.name) } }];