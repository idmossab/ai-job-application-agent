#!/usr/bin/env node
// Approval contract v2: shared test vectors for both implementations, and Workflow 10's real Code-node source
// (n8n/workflow-10/*.js) run in a VM against a simulated Review Queue sheet. Fictional data only; no network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { reviewFingerprint, approvalFingerprint, sha256, deliveryChannel, approvedRequirements, policyBlockers, POLICY_VIA } from './approval-contract.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = f => readFileSync(join(ROOT, 'n8n/workflow-10', f), 'utf8');
const vec = JSON.parse(readFileSync(join(ROOT, 'examples/applications/approval-vectors.json'), 'utf8'));
const build = src('build-sync-plan.js'), [lib] = build.split('// ---------- Real sync ----------');

// Run an n8n Code node body with stubbed n8n globals.
const node = (code, g) => vm.runInNewContext(`(() => {\n${code}\n})()`, { unescape, encodeURIComponent, ...g });
const wf = node(lib + '\nreturn { sha256, reviewFingerprint, plan };', {});

// 1. Shared vectors: Node module and Workflow 10 code give identical fingerprints; pure-JS SHA-256 = node:crypto.
for (const v of vec.review_fingerprint) {
  assert.equal(reviewFingerprint(v.job, v.cv_sha256, v.profile_id), v.expected, `node ${v.name}`);
  assert.equal(wf.reviewFingerprint(v.job, v.cv_sha256, v.profile_id), v.expected, `workflow 10 ${v.name}`);
}
for (const v of vec.approval_fingerprint) {
  assert.equal(approvalFingerprint(v.record), v.expected);
  assert.equal(approvalFingerprint(v.record, wf.sha256), v.expected, 'Workflow 11 can use the pure-JS sha256');
}
for (const s of ['', 'abc', 'äöü 🚀', 'x'.repeat(1000)]) assert.equal(wf.sha256(s), sha256(s));
// Workflow 11's copy (the contract helpers at the top of its Code nodes) reproduces both fingerprints too.
const [src11] = readFileSync(join(ROOT, 'n8n/workflow-11/build-export-plan.js'), 'utf8').split('// Build Export Plan (Workflow 11)');
const lib11 = node(src11 + '\nreturn { reviewFingerprint, approvalFingerprint };', {});
for (const v of vec.review_fingerprint) assert.equal(lib11.reviewFingerprint(v.job, v.cv_sha256, v.profile_id), v.expected, `workflow 11 ${v.name}`);
for (const v of vec.approval_fingerprint) assert.equal(lib11.approvalFingerprint(v.record), v.expected, 'workflow 11 approval');
// Delivery channel: only the approved Selected Channel (in application_method) decides; an address alone never makes EMAIL.
for (const v of vec.delivery_channel) assert.equal(deliveryChannel(v.job), v.expected, v.name);
for (const v of vec.approved_requirements) assert.deepEqual(approvedRequirements(v.method), v.expected);
// Workflow 12 parses requirements with the same expression.
const w12 = readFileSync(join(ROOT, 'n8n/workflow-12/evaluate-route.js'), 'utf8');
const reqRe = String.raw`/\(verification [0-9a-f]{12}\) \| attachments: ([^|]+) \| rules: ([^|]+)$/`;
assert.ok(w12.includes(reqRe) && approvedRequirements.toString().includes(reqRe), 'Workflow 12 and approval-contract.mjs parse requirements alike');

// 2. Workflow 10 against a simulated sheet. upsert() mimics appendOrUpdate keyed on Application ID:
// only the cells present in a row are written; unknown ids are appended.
const COLS = ['Application ID', 'Human Decision', 'User Notes', 'Decision Date', 'Preparation Status', 'Review Fingerprint'];
const upsert = (sheet, rows) => { for (const r of rows) { const s = sheet.find(x => x['Application ID'] === r['Application ID']); s ? Object.assign(s, r) : sheet.push({ ...Object.fromEntries(COLS.map(c => [c, ''])), ...r }); } };
const job = (id, extra = {}) => ({ application_id: id, job_id: `fixture:${id}`, company: 'Synthetic GmbH', title: 'Test Role', location: 'Berlin',
  job_url: 'https://example.invalid/job', application_method: 'email', historical_status: '', duplicate_check: 'NEW', cv_match_score: 80,
  matching_decision: 'ELIGIBLE', match_category: 'Test', queue: 'READY_FOR_APPROVAL', matched_skills: ['a'], missing_mandatory_qualifications: [],
  review_reasons: [], description: 'Fictional description '.repeat(12), description_complete: true, ...extra });
let t = 0;
const guard = src('guard-resets.js');
// One Workflow 10 run: plan from `snapshot` (first read), then Guard Resets against the sheet as it is at the re-read.
const sync = (jobs, sheet, snapshot = sheet, cv = 'c'.repeat(64)) => {
  const p2 = n => String(n).padStart(2, '0'), iso = `2030-01-01T${p2(10 + Math.floor(t / 60))}:${p2(t % 60)}:00Z`; t++;
  const res = wf.plan(jobs, structuredClone(snapshot), { cvSha: cv, profileId: 'synthetic', now: '01/01/2030 10:00', nowIso: iso, stamp: `20300101${String(t).padStart(6, '0')}`, unavailableIds: new Set(['SYN-GONE']) });
  const g = node(guard, { $: () => ({ first: () => ({ json: res }) }), $input: { all: () => sheet.map(json => ({ json })) } })[0].json;
  assert.ok(g.rows.every(r => !('_seen_decision' in r)), 'internal field never written');
  upsert(sheet, g.rows);
  return { ...g, iso };
};
const row = (sheet, id) => sheet.find(r => r['Application ID'] === id);
const human = (sheet, id, d, n) => Object.assign(row(sheet, id), { 'Human Decision': d, ...(n !== undefined && { 'User Notes': n }) });
const APPROVED = /^Approved for document preparation only/;

const sheet = [];
const A = job('SYN-A'), M = job('SYN-M', { queue: 'HIGH_PRIORITY_REVIEW', matching_decision: 'MANUAL REVIEW' });
let s = sync([A, M, job('SYN-R', { matching_decision: 'REJECT' }), job('SYN-B', { duplicate_check: 'BLOCKED' }), job('SYN-H', { historical_status: 'Applied' })], sheet);
assert.deepEqual(sheet.map(r => r['Application ID']), ['SYN-A', 'SYN-M'], 'rejected, blocked and applied jobs excluded');
assert.ok(sheet.every(r => r['Human Decision'] === 'Pending' && r['Decision Date'] === ''), 'new rows Pending, no date');

// Approval: Decision Date set by the first sync that sees it; existing rows never carry Human Decision/User Notes.
human(sheet, 'SYN-A', 'Approve', 'ok');
s = sync([A, M], sheet);
const approvedAt = s.iso;
assert.equal(row(sheet, 'SYN-A')['Decision Date'], approvedAt); assert.match(row(sheet, 'SYN-A')['Preparation Status'], APPROVED);
assert.ok(s.rows.every(r => !('Human Decision' in r) && !('User Notes' in r)), 'no decision/notes written for existing rows');
s = sync([A, M], sheet);
assert.equal(row(sheet, 'SYN-A')['Decision Date'], approvedAt, 'unchanged approval keeps its date');

// Bug #9: human edit between the sheet read and the upsert survives.
const snap = structuredClone(sheet);
human(sheet, 'SYN-A', 'Skip', 'changed my mind');
sync([A, M], sheet, snap);
assert.equal(row(sheet, 'SYN-A')['Human Decision'], 'Skip', 'concurrent Skip not reverted to Approve');
assert.equal(row(sheet, 'SYN-A')['User Notes'], 'changed my mind');
const vs = node(src('validate-sync.js'), { $: () => ({ first: () => ({ json: { ...s, rows: s.rows, existing_ids: sheet.map(r => r['Application ID']), stats: {} } }) }), $input: { all: () => sheet.map(json => ({ json })) } });
assert.equal(vs[0].json.result, 'PASSED', JSON.stringify(vs[0].json.failed_checks));
sync([A, M], sheet);
assert.equal(row(sheet, 'SYN-A')['Decision Date'], '', 'Skip clears the date'); assert.equal(row(sheet, 'SYN-A')['Preparation Status'], 'Skipped by user');

// Bug #7: re-approval gets its own date, never the old one.
human(sheet, 'SYN-A', 'Approve');
s = sync([A, M], sheet);
const reapprovedAt = s.iso;
assert.equal(row(sheet, 'SYN-A')['Decision Date'], reapprovedAt); assert.notEqual(reapprovedAt, approvedAt);

// Material change (description): audit row keeps the old decision, live row needs a fresh approval.
const A2 = { ...A, description: A.description + ' Changed.' };
s = sync([A2, M], sheet);
const a = row(sheet, 'SYN-A');
assert.equal(a['Human Decision'], 'Pending'); assert.equal(a['Decision Date'], ''); assert.match(a['Preparation Status'], /Re-approval required/);
assert.equal(a['User Notes'], 'changed my mind', 'notes kept');
assert.ok(sheet.some(r => r['Application ID'].startsWith('AUDIT|SYN-A|') && r['Human Decision'] === 'Approve'), 'audit row keeps old approval');
sync([A2, M], sheet);
assert.equal(row(sheet, 'SYN-A')['Human Decision'], 'Pending', 'old approval never restored');
assert.ok(sync([A2, M], sheet).rows.every(r => !r['Application ID'].startsWith('AUDIT|')), 'audit rows never re-synced or duplicated');

// Changed CV hash is a material change too.
human(sheet, 'SYN-A', 'Approve');
sync([A2, M], sheet);
s = wf.plan([A2, M], structuredClone(sheet), { cvSha: 'd'.repeat(64), profileId: 'synthetic', now: '', nowIso: '2030-01-02T00:00:00Z', stamp: 'x', unavailableIds: new Set() });
assert.equal(s.rows.find(r => r['Application ID'] === 'SYN-A')['Human Decision'], 'Pending', 'CV change resets approval');

// Invalidation never overwrites a decision made during the run (Guard Resets): Approve -> Skip between read and re-read.
human(sheet, 'SYN-A', 'Approve'); sync([A2, M], sheet);
const snap3 = structuredClone(sheet);
human(sheet, 'SYN-A', 'Skip', 'not anymore');
s = sync([{ ...A2, title: 'Retitled' }, M], sheet, snap3);
assert.equal(row(sheet, 'SYN-A')['Human Decision'], 'Skip'); assert.equal(s.resets_skipped_for_concurrent_edit.join(), 'SYN-A');
assert.equal(row(sheet, 'SYN-A')['Decision Date'], '');
s = sync([{ ...A2, title: 'Retitled' }, M], sheet);
assert.equal(row(sheet, 'SYN-A')['Human Decision'], 'Skip', 'next run keeps the Skip'); assert.equal(row(sheet, 'SYN-A')['Preparation Status'], 'Skipped by user');
const A3 = { ...A2, title: 'Retitled' };

// Manual acknowledgement: same rule as application-docs.
human(sheet, 'SYN-M', 'Approve', 'ACKNOWLEDGED gaps');
sync([A2, M], sheet);
assert.match(row(sheet, 'SYN-M')['Preparation Status'], /Approval incomplete/); assert.equal(row(sheet, 'SYN-M')['Decision Date'], '');
human(sheet, 'SYN-M', 'Approve', 'ACKNOWLEDGED: missing CRM tool is learnable');
s = sync([A2, M], sheet);
assert.match(row(sheet, 'SYN-M')['Preparation Status'], APPROVED); assert.equal(row(sheet, 'SYN-M')['Decision Date'], s.iso);

// Old acknowledgement cannot authorize changed facts: after the reset, re-approving with the same note is incomplete.
const M2 = { ...M, missing_mandatory_qualifications: ['New mandatory requirement'] };
sync([A3, M2], sheet);
assert.equal(row(sheet, 'SYN-M')['Human Decision'], 'Pending');
human(sheet, 'SYN-M', 'Approve');
sync([A3, M2], sheet);
assert.match(row(sheet, 'SYN-M')['Preparation Status'], /Approval incomplete/); assert.equal(row(sheet, 'SYN-M')['Decision Date'], '');
human(sheet, 'SYN-M', 'Approve', 'ACKNOWLEDGED: new requirement checked, covered by training');
s = sync([A3, M2], sheet);
assert.match(row(sheet, 'SYN-M')['Preparation Status'], APPROVED); assert.equal(row(sheet, 'SYN-M')['Decision Date'], s.iso);
// Also when the acknowledgement was written while Pending and the facts changed before the Approve.
sheet.push({ 'Application ID': 'SYN-P', 'Human Decision': 'Pending', 'User Notes': 'ACKNOWLEDGED: gap is acceptable for me', 'Decision Date': '', 'Preparation Status': '', 'Review Fingerprint': 'fp2-111111111111111111111111' });
const P = job('SYN-P', { queue: 'STANDARD_REVIEW' });
sync([A3, M2, P], sheet);
human(sheet, 'SYN-P', 'Approve');
sync([A3, M2, P], sheet);
assert.match(row(sheet, 'SYN-P')['Preparation Status'], /Approval incomplete/);

// Fingerprint migration (v1 fp- or missing): Approve is reset; Skip and Block Company are kept; old ACK notes audited.
const legacy = (id, d, n = '') => sheet.push({ 'Application ID': id, 'Human Decision': d, 'User Notes': n, 'Decision Date': '17/12/2026 10:00', 'Preparation Status': '', 'Review Fingerprint': 'fp-0123456789abcdef01234567' });
legacy('SYN-L', 'Approve'); legacy('SYN-LS', 'Skip', 'not my field'); legacy('SYN-LB', 'Block Company'); legacy('SYN-LK', 'Skip', 'ACKNOWLEDGED: old reason for old facts');
const LJ = ['SYN-L', 'SYN-LS', 'SYN-LB', 'SYN-LK'].map(id => job(id, { queue: 'HIGH_PRIORITY_REVIEW' }));
s = sync([A3, M2, P, ...LJ], sheet);
assert.equal(row(sheet, 'SYN-L')['Human Decision'], 'Pending');
assert.equal(row(sheet, 'SYN-LS')['Human Decision'], 'Skip'); assert.equal(row(sheet, 'SYN-LS')['User Notes'], 'not my field');
assert.equal(row(sheet, 'SYN-LB')['Human Decision'], 'Block Company'); assert.match(row(sheet, 'SYN-LB')['Preparation Status'], /separate confirmation/);
assert.ok(s.rows.filter(r => /^AUDIT\|SYN-L/.test(r['Application ID'])).map(r => r['Application ID'].split('|')[1]).sort().join() === 'SYN-L,SYN-LK');
human(sheet, 'SYN-LK', 'Approve'); sync([A3, M2, P, ...LJ], sheet);
assert.match(row(sheet, 'SYN-LK')['Preparation Status'], /Approval incomplete/, 'pre-migration ACK does not count');

// A confirmation in Email Verification is the approval: once per confirmation, never against a Skip, never after the facts changed.
{
  const sh = [], T1 = '2030-01-01T08:00:00.000Z', T2 = '2030-01-05T08:00:00.000Z', NONE = { status: 'NOT_FOUND', channels: [], fact_channels: [] };
  const ver = (at, mail = 'jobs@example.org') => ({ status: 'VERIFIED', detail: 'confirmed by hand', channels: ['EMAIL'], fact_channels: ['EMAIL'], email: mail, fact_email: mail, preferred_channel: 'EMAIL', vacancy_url: 'https://jobs.example.org/x', attachments: { documents: [], grouping: [] }, confirmed_at: at });
  const mk = (id, v, o = {}) => job(id, { queue: 'HIGH_PRIORITY_REVIEW', matching_decision: 'MANUAL REVIEW', verification: v, ...o }), ids = ['SYN-C', 'SYN-CS', 'SYN-CA'], all = (v, o) => ids.map(i => mk(i, v, o));
  sync(all(NONE), sh); human(sh, 'SYN-CS', 'Skip'); human(sh, 'SYN-CA', 'Approve', 'my own note');
  sync(all(NONE), sh); assert.match(row(sh, 'SYN-CA')['Preparation Status'], /Approval incomplete/);
  let r = sync(all(ver(T1)), sh);
  for (const id of ['SYN-C', 'SYN-CA']) { const x = row(sh, id); assert.equal(x['Human Decision'], 'Approve'); assert.ok(x['User Notes'].startsWith('ACKNOWLEDGED: ') && x['User Notes'].includes(T1)); assert.equal(x['Decision Date'], r.iso); assert.match(x['Preparation Status'], APPROVED); }
  assert.match(row(sh, 'SYN-CA')['User Notes'], /\nmy own note$/); assert.equal(row(sh, 'SYN-CS')['Human Decision'], 'Skip'); assert.equal(row(sh, 'SYN-CS')['User Notes'], '');
  const check = p => node(src('validate-sync.js'), { $: () => ({ first: () => ({ json: { ...p, existing_ids: sh.map(x => x['Application ID']), stats: {} } }) }), $input: { all: () => sh.map(json => ({ json })) } })[0].json;
  assert.equal(check(r).result, 'PASSED', JSON.stringify(check(r).failed_checks));
  const date = r.iso; sync(all(ver(T1)), sh); assert.equal(row(sh, 'SYN-C')['Decision Date'], date, 'approved once, date kept');
  sync(all(ver(T1), { description: A.description + ' New facts.' }), sh); sync(all(ver(T1), { description: A.description + ' New facts.' }), sh);
  assert.equal(row(sh, 'SYN-C')['Human Decision'], 'Pending', 'changed job: the old confirmation does not count again');
  // The human skips between read and write: the approval is dropped completely.
  const before = structuredClone(sh); human(sh, 'SYN-C', 'Skip'); sync(all(ver(T2), { description: A.description + ' New facts.' }), sh, before);
  assert.equal(row(sh, 'SYN-C')['Human Decision'], 'Skip'); assert.ok(!row(sh, 'SYN-C')['User Notes'].includes(T2)); assert.equal(row(sh, 'SYN-C')['Decision Date'], '');
  assert.equal(row(sh, 'SYN-CA')['Human Decision'], 'Approve', 'a new confirmation approves the changed job');
  // A clean job stays Pending: the automatic policy takes it.
  const cl = [job('SYN-CL', { verification: NONE })], c2 = [job('SYN-CL', { verification: ver(T1) })]; sync(cl, sh); sync(c2, sh); assert.equal(row(sh, 'SYN-CL')['Human Decision'], 'Pending');
}

// Stale / unavailable rows: only the status is written; a concurrent decision edit survives.
sheet.push({ 'Application ID': 'SYN-GONE', 'Human Decision': 'Approve', 'User Notes': '', 'Decision Date': approvedAt, 'Preparation Status': APPROVED.source, 'Review Fingerprint': 'fp2-000000000000000000000000' });
const snap2 = structuredClone(sheet);
human(sheet, 'SYN-M', 'Skip');
s = sync([A2], sheet, snap2);
assert.deepEqual(Object.keys(s.rows.find(r => r['Application ID'] === 'SYN-GONE')), ['Application ID', 'Preparation Status']);
assert.match(row(sheet, 'SYN-GONE')['Preparation Status'], /^Unavailable/); assert.match(row(sheet, 'SYN-M')['Preparation Status'], /^Stale/);
assert.equal(row(sheet, 'SYN-M')['Human Decision'], 'Skip');
assert.equal(new Set(sheet.map(r => r['Application ID'])).size, sheet.length, 'no duplicate ids');

// 3. Full node with n8n stubs: refuses an unapproved profile; runs with an approved one.
const DateTime = { now: () => { const d = { setZone: () => d, toUTC: () => d, toFormat: f => f.replace(/[a-zA-Z]/g, '0'), toISO: () => '2030-01-01T10:00:00Z' }; return d; } };
const stub = (profile, cv = 'c'.repeat(64)) => ({ DateTime, $input: { all: () => [] }, $: n => { const it = { json: n.startsWith('Hash') ? { cvSha256: cv } : { profile, timezone: 'UTC', queues: { READY_FOR_APPROVAL: [A] } } }; return { first: () => it, all: () => [it] }; } });
assert.throws(() => node(build, stub({ id: 'synthetic', status: 'stale', cv_hash_verified: true })), /not approved/);
assert.throws(() => node(build, stub({ id: 'synthetic', status: 'approved', cv_hash_verified: true }, 'short')), /not approved/);
const out = node(build, stub({ id: 'synthetic', status: 'approved', cv_hash_verified: true }))[0].json;
assert.equal(out.rows[0]['Human Decision'], 'Pending'); assert.match(out.rows[0]['Review Fingerprint'], /^fp2-[0-9a-f]{24}$/);

// Automatic policy (Step 12): only a clean, verified e-mail job qualifies; a human approval is never a policy approval.
const pol = (o = {}, p = {}, rv = {}) => ({ manual_review: false, duplicate_status: 'NEW', ...o,
  review: { queue: 'READY_FOR_APPROVAL', matching_decision: 'ELIGIBLE', missing_mandatory_qualifications: [], application_method: 'E-Mail to the verified employer address (verification 0123456789ab) | attachments: cover_letter, cv | rules: none', ...rv },
  approval: { approved_via: POLICY_VIA, policy: { score: 85, warnings: [], sheet_fingerprint: 'fp2-' + '0'.repeat(24), ...p } } });
assert.deepEqual(policyBlockers(pol()), []);
// Minimum score per profile: 75 for every profile.
for (const [profile_id, score, n] of [['fullstack', 75, 0], ['fullstack', 74, 1], ['email-marketing', 74, 1], ['email-marketing', 75, 0], [undefined, 74, 1]]) assert.equal(policyBlockers(pol({ profile_id }, { score })).length, n, profile_id + ' ' + score);
const blocked = [pol({}, { score: 74 }), pol({}, { warnings: ['Potential duplicate within this batch'] }), pol({}, { warnings: undefined }), pol({ manual_review: true }), pol({ duplicate_status: 'EXISTING_UNSENT' }),
  pol({}, {}, { queue: 'HIGH_PRIORITY_REVIEW' }), pol({}, {}, { matching_decision: 'MANUAL REVIEW' }), pol({}, {}, { missing_mandatory_qualifications: ['B2'] }),
  pol({}, {}, { application_method: 'Employer portal (verification 0123456789ab) | attachments: cover_letter, cv | rules: none' }), pol({}, { sheet_fingerprint: '' })];
blocked.forEach((r, i) => assert.equal(policyBlockers(r).length, 1, 'policy case ' + i + ': ' + policyBlockers(r)));
assert.deepEqual(policyBlockers({ ...pol(), approval: { approved_via: 'review-queue-sheet' } }), ['not an automatic policy approval']);
console.log('approval-contract tests ok');
