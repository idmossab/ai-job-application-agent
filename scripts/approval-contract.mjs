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
