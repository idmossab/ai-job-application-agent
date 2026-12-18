#!/usr/bin/env node
// End-to-end checks for application-docs.mjs with fictional fixtures (examples/applications/) in a temp dir.
// Never touches real profiles, queue or applications. DEMO_OUT=<dir> keeps a copy of the first generated version.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { renderPdf } from './cover-letter.mjs';
import { approvalFingerprint } from './application-docs.mjs';
import { reviewFingerprint, reviewJob } from './approval-contract.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EX = join(ROOT, 'examples/applications');
const ex = f => JSON.parse(readFileSync(join(EX, f), 'utf8'));
const sha = b => createHash('sha256').update(b).digest('hex');
const T = mkdtempSync(join(tmpdir(), 'appdocs-')), LF = join(T, 'lf'), OUT = join(T, 'out');
for (const d of ['cvs', 'profiles', 'queue']) mkdirSync(join(LF, d), { recursive: true });

try {
  const { pdf } = await renderPdf('<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"></head><body><h1>Erika Beispiel</h1><p>Lebenslauf (fiktiv, Testdaten)</p></body></html>');
  writeFileSync(join(LF, 'cvs/demo-email.pdf'), pdf);
  const cvHash = sha(pdf);
  const profile = ex('demo-profile.json'); profile.meta.cv_sha256 = cvHash;
  writeFileSync(join(LF, 'profiles/demo-email.json'), JSON.stringify(profile));
  writeFileSync(join(LF, 'profiles/personal.json'), JSON.stringify(ex('demo-personal.json')));

  const base = ex('approved-jobs.example.json').jobs[0];
  // A record reviewed and approved now (valid review + approval fingerprints), then optionally altered after approval.
  const rec = (id, change = {}, after = r => r) => {
    const r = structuredClone({ ...base, application_id: id, ...change });
    r.approval = { ...base.approval, cv_sha256: cvHash, approved_at: new Date().toISOString(), ...(change.approval || {}) };
    r.approval.review_fingerprint = change.approval?.review_fingerprint ?? reviewFingerprint(reviewJob(r), r.approval.cv_sha256, r.profile_id);
    r.approval.fingerprint = approvalFingerprint(r);
    return after(r);
  };
  const MAN = { manual_review: true, review: { ...base.review, queue: 'HIGH_PRIORITY_REVIEW' } };
  const revoke = (id, at) => { mkdirSync(join(LF, 'queue/revoked'), { recursive: true }); writeFileSync(join(LF, 'queue/revoked', `${id}.json`), at === null ? '{"applica' : JSON.stringify({ application_id: id, revoked_at: at })); };
  const queue = (jobs, name = 'approved-jobs.json') => { const p = join(LF, 'queue', name); writeFileSync(p, JSON.stringify({ schema: 'approved-jobs/v1', jobs })); return p; };
  const run = (...args) => {
    const r = spawnSync('node', [join(ROOT, 'scripts/application-docs.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, LOCAL_FILES: LF, APPLICATIONS_DIR: OUT } });
    return { code: r.status, out: r.stdout, err: r.stderr, json: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })() };
  };
  const reasons = (res, id) => res.json.rejected.find(x => x.application_id === id)?.reasons.join(' | ') || '';
  const draft = join(EX, 'demo-draft.json');

  // Batch limit.
  let q = queue(Array.from({ length: 6 }, (_, i) => rec(`APP-BATCH00${i}`)), 'six.json');
  let r = run('check', '--queue', q);
  assert.equal(r.code, 1); assert.match(r.err, /maximum 5/);

  // Approval gate: one valid record, every other one rejected for its own reason.
  q = queue([
    rec('APP-DEMO0001'),
    rec('APP-NOAPPROVAL', {}, x => { delete x.approval; return x; }),
    rec('APP-TAMPERED', {}, x => { x.job.company = 'Andere GmbH'; return x; }),
    rec('APP-NOACK', MAN),
    rec('APP-APPLIED', { application_status: 'Applied' }),
  ]);
  r = run('check', '--queue', q);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.authorized.map(a => a.application_id), ['APP-DEMO0001']);
  assert.match(reasons(r, 'APP-NOAPPROVAL'), /approval data missing/);
  assert.match(reasons(r, 'APP-TAMPERED'), /fingerprint mismatch/);
  assert.match(reasons(r, 'APP-NOACK'), /not acknowledged/);
  assert.match(reasons(r, 'APP-APPLIED'), /not Approved/);
  const facts = JSON.stringify(r.json.authorized[0].facts);
  assert.ok(!/Photoshop|C1|erika\.beispiel@|\+43/.test(facts), 'facts exclude internal-only, CEFR and contact data');

  const q2 = queue([
    rec('APP-STALE', { approval: { approved_at: new Date(Date.now() - 30 * 864e5).toISOString() } }),
    rec('APP-BLOCKED', { duplicate_status: 'BLOCKED' }),
    rec('APP-WRONGCV', { approval: { cv_sha256: 'f'.repeat(64) } }),
    rec('APP-ACKED', { ...MAN, manual_review_ack: 'ACKNOWLEDGED: manager title, role is hands-on per posting' }),
    rec('APP-ACKED', {}),
  ], 'q2.json');
  r = run('check', '--queue', q2);
  assert.match(reasons(r, 'APP-STALE'), /stale/);
  assert.match(reasons(r, 'APP-BLOCKED'), /not allowed/);
  assert.match(reasons(r, 'APP-WRONGCV'), /different CV/);
  assert.match(reasons(r, 'APP-ACKED'), /duplicate application_id/);
  assert.deepEqual(r.json.authorized.map(a => a.application_id), ['APP-ACKED']);

  // Contract v2: acknowledgement format, manual flag, review fingerprint, changed description, dates, job data, ids.
  const desc = x => { x.job.description += ' Geändert.'; return x; };
  const checkAll = (jobs, name) => run('check', '--queue', queue(jobs, name));
  r = checkAll([
    rec('APP-BADACK', { ...MAN, manual_review_ack: 'ACKNOWLEDGED gaps' }),
    rec('APP-FLAGLIE', { review: MAN.review }),
    rec('APP-DESCCHG', {}, desc),
    rec('APP-REVIEWFP', {}, x => { desc(x); x.approval.fingerprint = approvalFingerprint(x); return x; }),
    rec('APP-V1OLD', {}, x => { delete x.approval.approved_via; x.approval.approved_by = 'reviewer'; return x; }),
  ], 'q3.json');
  assert.match(reasons(r, 'APP-BADACK'), /not acknowledged/);
  assert.match(reasons(r, 'APP-FLAGLIE'), /manual_review flag does not match/);
  assert.match(reasons(r, 'APP-DESCCHG'), /approval fingerprint mismatch/);
  assert.match(reasons(r, 'APP-REVIEWFP'), /review fingerprint mismatch/);
  assert.match(reasons(r, 'APP-V1OLD'), /approval data missing/);
  r = checkAll([
    rec('APP-NOTISO', { approval: { approved_at: '17/12/2026 10:00' } }),
    rec('APP-FUTURE', { approval: { approved_at: new Date(Date.now() + 864e5).toISOString() } }),
    rec('APP-HTTP', { job: { ...base.job, job_url: 'http://jobs.example.org/x' } }),
    rec('APP-PARTIAL', { job: { ...base.job, description_complete: undefined } }),
    rec('APP-NOJOBID', { job_id: '' }),
  ], 'q4.json');
  assert.match(reasons(r, 'APP-NOTISO'), /approval data missing/);
  assert.match(reasons(r, 'APP-FUTURE'), /stale or invalid date/);
  assert.match(reasons(r, 'APP-HTTP'), /not https/);
  assert.match(reasons(r, 'APP-PARTIAL'), /description incomplete/);
  assert.match(reasons(r, 'APP-NOJOBID'), /job_id missing/);
  assert.equal(r.json.authorized.length, 0);
  assert.match(reasons(checkAll([rec('APP-bad-1')], 'q5.json'), 'APP-bad-1'), /invalid application_id/);

  // Revocations: a revocation after the approval wins; a later re-approval is valid again; unreadable = revoked.
  revoke('APP-REVOKED', new Date(Date.now() + 1000).toISOString().replace(/\.\d+Z$/, 'Z'));
  revoke('APP-REAPPROVED', '2026-01-01T00:00:00Z');
  revoke('APP-BADREVOKE', null);
  r = checkAll([rec('APP-REVOKED'), rec('APP-REAPPROVED'), rec('APP-BADREVOKE')], 'q6.json');
  assert.match(reasons(r, 'APP-REVOKED'), /revoked/); assert.match(reasons(r, 'APP-BADREVOKE'), /revoked/);
  assert.deepEqual(r.json.authorized.map(a => a.application_id), ['APP-REAPPROVED']);
  r = run('render', '--queue', join(LF, 'queue/q6.json'), '--id', 'APP-REVOKED', '--draft', draft);
  assert.equal(r.code, 1); assert.match(r.err, /approval revoked/);

  // Unauthorized records cannot be rendered even when asked directly.
  r = run('render', '--queue', q, '--id', 'APP-TAMPERED', '--draft', draft);
  assert.equal(r.code, 1); assert.match(r.err, /not authorized/);

  // A draft that breaks the rules is refused and nothing is written.
  const bad = join(T, 'bad.json');
  writeFileSync(bad, JSON.stringify({ cover_letter: { body: ['Mein Deutsch ist B1.', 'Als erfahrener Manager steigerte ich die Öffnungsrate um 30 %.'] }, email: { subject: 'Hallo', body: ['Sehr geehrter Herr Schmidt, kurz.'] } }));
  r = run('render', '--queue', q, '--id', 'APP-DEMO0001', '--draft', bad);
  assert.equal(r.code, 1);
  const ids = r.json.validation.issues.map(i => i.id);
  for (const id of ['cefr_level', 'letter_word_count', 'email_word_count', 'email_subject', 'figure_claim', 'manager_or_title_claim', 'missing_relocation', 'invented_recipient'])
    assert.ok(ids.includes(id), `bad draft flags ${id}`);
  assert.ok(!existsSync(join(OUT, 'APP-DEMO0001')), 'no version directory for a refused draft');

  // Happy path: complete document set, review status, approved CV copy.
  r = run('render', '--queue', q, '--id', 'APP-DEMO0001', '--draft', draft, '--date', '2026-12-17');
  assert.equal(r.code, 0, r.err + r.out);
  const v1 = join(OUT, 'APP-DEMO0001/v1');
  for (const f of ['cover-letter.pdf', 'cover-letter.json', 'cv.pdf', 'email.txt', 'email.html', 'metadata.json', 'validation.json'])
    assert.ok(existsSync(join(v1, f)), f);
  const meta = JSON.parse(readFileSync(join(v1, 'metadata.json'), 'utf8'));
  assert.equal(meta.status, 'DOCUMENTS_READY_FOR_REVIEW'); assert.equal(meta.sent, false);
  assert.equal(sha(readFileSync(join(v1, 'cv.pdf'))), cvHash);
  const mail = readFileSync(join(v1, 'email.txt'), 'utf8');
  assert.match(mail, /^Betreff: Bewerbung/); assert.match(mail, /Sehr geehrte Damen und Herren,/); assert.ok(!/portfolio|erika-beispiel\.example/i.test(mail));

  // Repeat with unchanged inputs: refused, and check reports the existing version.
  r = run('render', '--queue', q, '--id', 'APP-DEMO0001', '--draft', draft);
  assert.equal(r.code, 1); assert.match(r.err, /already exist \(v1\)/);
  assert.equal(run('check', '--queue', q).json.authorized[0].already_generated, 'v1');

  // Re-approval (new approval time and fingerprint) = new inputs: v2, v1 preserved.
  await new Promise(res => setTimeout(res, 5));
  q = queue([rec('APP-DEMO0001')]);
  r = run('render', '--queue', q, '--id', 'APP-DEMO0001', '--draft', draft, '--date', '2026-12-17');
  assert.equal(r.code, 0, r.err); assert.equal(r.json.version, 'v2'); assert.ok(existsSync(join(v1, 'metadata.json')));

  // CV replaced after approval: profile check fails, nothing authorized.
  writeFileSync(join(LF, 'cvs/demo-email.pdf'), Buffer.concat([pdf, Buffer.from('\n% changed')]));
  r = run('check', '--queue', q);
  assert.equal(r.json.authorized.length, 0); assert.match(reasons(r, 'APP-DEMO0001'), /CV changed/);

  if (process.env.DEMO_OUT) { cpSync(v1, process.env.DEMO_OUT, { recursive: true }); console.log(`demo copied to ${process.env.DEMO_OUT}`); }
  console.log('application-docs tests ok');
} finally {
  rmSync(T, { recursive: true, force: true });
}
