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
  const names = o.att ? o.att.concat(o.channel === 'EMAIL' ? ['email.txt', 'email.html'] : []) : NAMES; // o.att: documents with metadata.attachments
  const present = names.filter(n => !(o.drop || []).includes(n));
  const hashes = {};
  for (const n of names) hashes[n] = hashOf(n);
  if (o.badHash) hashes['cover-letter.pdf'] = sha256('tampered');
  const md = { application_id: id, version: ver, status: 'DOCUMENTS_READY_FOR_REVIEW', sent: false, profile_id: 'syn-profile', cv_sha256: CV,
    approval: { fingerprint: rec.approval.fingerprint, review_fingerprint: rec.approval.review_fingerprint, approved_via: 'review-queue-sheet', approved_at: NOW },
    job: { company: rec.job.company, title: rec.job.title, job_url: rec.job.job_url, application_email: rec.job.application_email },
    email_subject: 'Fictional application ' + t, review_items: 0, files: hashes,
    ...(o.att && { delivery_channel: o.channel, attachments: o.att, supporting_documents: (o.sup || []).map(type => ({ type, sha256: hashOf(type + '.pdf') })) }) };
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
const CL = 'cover-letter.pdf', CVD = 'cv-and-documents.pdf';
const EM = (docs, rules) => 'E-Mail to the verified employer address (verification 0123456789ab) | attachments: ' + docs + ' | rules: ' + rules;
const PO = (docs, rules) => 'Employer portal (verification 0123456789ab) | attachments: ' + docs + ' | rules: ' + rules;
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
  mk('S20', { method: EM('certificates, cover_letter, cv', 'separate_cover_letter_pdf'), email: 'jobs@fictional-company.example', channel: 'EMAIL', att: [CL, 'cv.pdf', 'certificates.pdf'], sup: ['certificates'] }), // e-mail, separate supporting PDF
  mk('S21', { method: EM('certificates, cover_letter, cv', 'combined_supporting_pdf'), email: 'jobs@fictional-company.example', channel: 'EMAIL', att: [CL, CVD], sup: ['certificates'] }), // e-mail, combined CV + supporting PDF
  mk('S22', { method: EM('certificates, cover_letter, cv', 'combined_supporting_pdf'), email: 'jobs@fictional-company.example', channel: 'EMAIL', att: [CL, 'cv.pdf', 'certificates.pdf'], sup: ['certificates'] }), // combined rule broken
  mk('S23', { method: PO('cover_letter, cv', 'none'), channel: 'PORTAL', att: [CL, 'cv.pdf'] }),                                  // portal, no e-mail files
  mk('S24', { method: PO('certificates, cover_letter, cv', 'combined_supporting_pdf'), channel: 'PORTAL', att: [CL, CVD], sup: ['certificates'] }), // portal, combined PDF
  mk('S25', { method: EM('cover_letter, cv', 'none'), email: 'jobs@fictional-company.example', channel: 'PORTAL', att: [CL, 'cv.pdf'] }), // documents made for PORTAL, approval is EMAIL
  mk('S10'), mk('S11'), mk('S12'), mk('S13'), mk('S14')                                                               // applied, decision withdrawn, approval changed, blocklisted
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
// Document Review rows (Workflow 14 tab): Approve with the approval file's date, except S14 (approval file exists, decision now Skip).
const firstOf = C.filter((c, i) => C.findIndex(x => x.rec.application_id === c.rec.application_id) === i);
const docReviewRows = firstOf.map(c => ({ 'Application ID': c.rec.application_id, 'Document Version': c.job.version,
  'Review Decision': c.rec.application_id.endsWith('S14') ? 'Skip' : 'Approve', 'Decision Date': '2026-12-17T12:00:00Z' }));
return [{ json: { workerFiles, appFiles: C.flatMap(c => c.files), d: { root: ROOT, ledger: ['APP-SYNS06|v1'],
  revocations: [{ application_id: 'APP-SYNS05', revoked_at: '2026-12-17T11:00:00Z', reason: 'fictional revocation' }],
  reviewRows, docReviewRows, appRows: [{ 'Application ID': 'APP-SYNS10', 'Application Status': 'Applied', 'Applied Date': '2026-12-16' }],
  blocklist: ['Fictional Co S13'], cvs: [['syn-profile', CV]] } } }];