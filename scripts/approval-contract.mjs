// Approval contract v2 shared by n8n Workflow 10 (review), Workflow 11 (export) and application-docs.mjs (gate).
// Spec: docs/approval-contract.md. n8n Code nodes cannot import this file: n8n/workflow-10/build-sync-plan.js keeps
// byte-identical copies of clean() and reviewFingerprint(); examples/applications/approval-vectors.json pins both.
import { createHash } from 'node:crypto';

export const sha256 = s => createHash('sha256').update(String(s), 'utf8').digest('hex');
export const APP_ID = /^APP-[A-Z0-9]{4,}$/;
export const ACK = /^ACKNOWLEDGED:\s*\S.{9,}/;
export const OK_DUP = ['NEW', 'EXISTING_UNSENT'];
export const MAX_AGE_DAYS = 14;
export const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;
export const REVIEW_FP = /^fp2-[0-9a-f]{24}$/;
export const APPROVED_VIA = 'review-queue-sheet';

// Same as Workflow 10: strip control chars, trim, cap.
export function clean(v, max = 1500) {
  if (v === null || v === undefined) return '';
  const s = Array.isArray(v) ? v.map(x => clean(x, max)).filter(Boolean).join('\n') : String(v);
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

// Review fingerprint: every fact the reviewer approved, plus CV hash and full description hash. job = Workflow 09 job.
export function reviewFingerprint(job, cvSha, profileId, hash = sha256) {
  const material = {
    v: 2, id: clean(job.application_id), job_id: clean(job.job_id), company: clean(job.company), title: clean(job.title),
    location: clean(job.location), url: clean(job.job_url), email: clean(job.application_email), method: clean(job.application_method),
    queue: clean(job.queue), profile: profileId, cv: cvSha, decision: clean(job.matching_decision), category: clean(job.match_category),
    missing: (job.missing_mandatory_qualifications || []).map(x => clean(x)).sort(),
    description: hash(String(job.description ?? '')), complete: job.description_complete === true
  };
  return 'fp2-' + hash(JSON.stringify(material)).slice(0, 24);
}

// Manual review needs "ACKNOWLEDGED: <reason>" at the start of User Notes.
export const needsAck = job => job.queue !== 'READY_FOR_APPROVAL' || /MANUAL/i.test(String(job.matching_decision || ''));

// Workflow 09 job view of an exported record, for recomputing the review fingerprint at the gate.
export const reviewJob = rec => ({ ...rec.review, ...rec.job, application_id: rec.application_id, job_id: rec.job_id });

// Document approval fingerprint: binds the exported record to the review fingerprint, the approval and the CV.
export function approvalFingerprint(rec, hash = sha256) {
  const a = rec.approval || {}, j = rec.job || {};
  return hash(JSON.stringify(['approval/v2', rec.application_id ?? null, rec.job_id ?? null, rec.profile_id ?? null,
    a.cv_sha256 ?? null, a.review_fingerprint ?? null, a.approved_via ?? null, a.approved_at ?? null,
    rec.manual_review ?? null, rec.manual_review_ack ?? null, rec.duplicate_status ?? null,
    j.company ?? null, j.title ?? null, j.job_url ?? null, j.application_email ?? null, hash(String(j.description ?? ''))]));
}

// Delivery channel (Step 10H). Workflows 10/11 write the reviewer's Selected Channel, the verified recipient and the verified
// attachment requirements into review.application_method / job.application_email, which both fingerprints bind.
// An address alone never makes EMAIL. Same rules as Workflow 12 "Evaluate & Route" (n8n/workflow-12/evaluate-route.js).
export const METHOD_EMAIL = 'E-Mail to the verified employer address', METHOD_PORTAL = 'Employer portal';
export const EMAIL_RE = /^[^\s@<>()",;:]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
export function deliveryChannel(job) {
  const m = clean(job.application_method), e = clean(job.application_email);
  if (m.startsWith(METHOD_EMAIL)) return EMAIL_RE.test(e) ? 'EMAIL' : null;
  if (m.startsWith(METHOD_PORTAL)) return e ? null : 'PORTAL';
  // Legacy posting route (approved before channel selection, e.g. "arbeitsagentur.de (Bewerben on the posting)"): portal only.
  if (!m || e || /\be-?mail\b/i.test(m) || /^Channel selection required/.test(m)) return null;
  return /^https:\/\/\S+$/.test(clean(job.job_url)) ? 'PORTAL' : null;
}

// Verified attachment requirements carried in the approved method ("... | attachments: cv, certificates | rules: combined_supporting_pdf").
export function approvedRequirements(method) {
  const m = /\(verification [0-9a-f]{12}\) \| attachments: ([^|]+) \| rules: ([^|]+)$/.exec(String(method || '')), list = s => s.trim().split(/,\s*/).filter(x => x && x !== 'none' && x !== 'none stated');
  return m ? { documents: list(m[1]), rules: list(m[2]) } : null;
}
export const TEXT_ITEMS = ['salary_expectation', 'start_date']; // answered in the texts, not attached files
export const SUPPORTED_RULES = ['separate_cover_letter_pdf', 'combined_supporting_pdf', 'pdf_only'];
export const supportedRule = r => SUPPORTED_RULES.includes(r) || /^max_size_[1-9]\d*kb$/.test(r); // plain max_size = limit not readable: blocks
// Employer size limit in bytes (1 kB = 1000 bytes), applied to all PDFs together; Infinity when none is stated.
export const maxBytes = rules => Math.min(...(rules || []).map(r => /^max_size_(\d+)kb$/.exec(r)).filter(Boolean).map(m => m[1] * 1000));
// Supporting documents = required documents other than the generated cover letter, the CV and text items.
export const supportingTypes = req => ((req && req.documents) || []).filter(d => !['cover_letter', 'cv', ...TEXT_ITEMS].includes(d));

// Automatic policy approval (Step 12). Never a human approval: approved_via = POLICY_VIA, Human Decision stays untouched.
// Only verified e-mail applications: ELIGIBLE, READY_FOR_APPROVAL, score >= POLICY_MIN_SCORE of the profile, no mandatory gaps, no warnings, no manual review.
// Same copy in n8n/workflow-11/build-export-plan.js, workflow-12/evaluate-route.js, workflow-14/evaluate-plan.js.
export const POLICY_VIA = 'auto-policy/v1', POLICY_MIN_SCORE = { default: 75, fullstack: 75 };
export function policyBlockers(rec) {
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
