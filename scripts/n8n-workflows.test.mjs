#!/usr/bin/env node
// Offline check of the exported n8n workflows against approval contract v2. Patches WF09/WF10 exports into a temp dir,
// runs their real Code-node source in a VM with fictional data, and verifies:
// matching rules unchanged (WF09 test oracle + identical queues), the fields the contract needs, and that
// WF09 -> WF10 review fingerprint -> exported record -> gate recomputation agree. Exports are never modified.
// Env: WF09_EXPORT, WF10_EXPORT (default ~/Downloads/<name>.json). Skips when an export is missing.
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { reviewFingerprint, reviewJob, needsAck, approvalFingerprint, APPROVED_VIA } from './approval-contract.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const E09 = process.env.WF09_EXPORT || join(homedir(), 'Downloads/09 - Application Review Queue.json');
const E10 = process.env.WF10_EXPORT || join(homedir(), 'Downloads/10 - Human Approval System.json');
if (![E09, E10].every(existsSync)) { console.log('n8n-workflows tests SKIPPED: exports not found'); process.exit(0); }
const sha = f => createHash('sha256').update(readFileSync(f)).digest('hex');
const before = [sha(E09), sha(E10)];
const T = mkdtempSync(join(tmpdir(), 'n8nwf-'));
try {
  const patch = (script, src, out) => { const r = spawnSync('node', [join(ROOT, 'scripts', script), src, out], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return JSON.parse(readFileSync(out, 'utf8')); };
  const w09 = JSON.parse(readFileSync(E09, 'utf8')), p09 = patch('wf09-patch.mjs', E09, join(T, '09.json'));
  const w10 = JSON.parse(readFileSync(E10, 'utf8')), p10 = patch('wf10-patch.mjs', E10, join(T, '10.json'));
  const code = (wf, name) => wf.nodes.find(n => n.name === name).parameters.jsCode;
  const run = (src, $nodes, input = []) => JSON.parse(JSON.stringify(vm.runInNewContext(`(() => {\n${src}\n})()`, {
    unescape, encodeURIComponent, DateTime: stubDate, $input: { all: () => input.map(json => ({ json })) },
    $: n => { if (!(n in $nodes)) throw new Error('no output for ' + n); return { first: () => ({ json: $nodes[n] }) }; } })))[0].json;
  const stubDate = { now: () => { const d = { setZone: () => d, toUTC: () => d, toFormat: () => '20300101100000', toISO: () => '2030-01-01T10:00:00Z' }; return d; } };

  // WF10 patch: only the intended nodes and wiring changed.
  const changed = p10.nodes.filter(n => JSON.stringify(n) !== JSON.stringify(w10.nodes.find(o => o.name === n.name))).map(n => n.name).sort();
  assert.deepEqual(changed, ['Build Sync Plan', 'Guard Resets', 'Re-read Before Write', 'Sticky Note', 'Validate Sync']);
  assert.equal(p10.connections['Guard Resets'].main[0][0].node, 'Split Rows');
  const reread = p10.nodes.find(n => n.name === 'Re-read Before Write'), read = w10.nodes.find(n => n.name === 'Read Review Queue');
  assert.deepEqual(reread.parameters, read.parameters); assert.deepEqual(reread.credentials, read.credentials);

  // WF09 with fictional discovery data (one email-marketing job, description from job-pilot's discovery format).
  const cfg = w09.nodes.find(n => n.name === 'Configuration').parameters.assignments.assignments;
  const rules = JSON.parse(cfg.find(a => a.name === 'rules').value);
  const desc = 'Fiktive Stelle im E-Mail-Marketing. Aufgaben: Newsletter planen, Verteiler pflegen, HTML-Vorlagen anpassen. ' .repeat(3);
  const disc = { jobs: [{ application_id: 'APP-FIX0000001', job_id: 'arbeitnow:fix-1', company: 'Fiktiv GmbH', title: 'E-Mail-Marketing Manager (m/w/d)', location: 'Köln',
    job_url: 'https://jobs.example.org/fix-1', application_email: 'jobs@example.org', application_method: 'email', description: desc, description_complete: true, relevance_score: 70 }], duplicates: { confirmed: [], potential: [] } };
  const r08 = { current: { jobs: [{ application_id: 'APP-FIX0000001', classification: 'NEW', reason: 'new', historical_status: null, warnings: [] }] }, settings: { 'Daily Application Limit': '5' }, history: { applied_dates: {} } };
  const profile = { id: 'demo-email', status: 'approved', cv_hash_verified: true, simulate: 'none' };
  const m07 = { ELIGIBLE: [{ application_id: 'APP-FIX0000001', job_id: 'arbeitnow:fix-1', score: 90, category: 'Email Marketing', matchedSkills: ['newsletter'], missingMandatorySkills: [], mainReason: 'fit', potentialDuplicates: [] }], profile, totals: { input: 1 } };
  const nodes = { Configuration: { rules, started_at: new Date().toISOString() }, 'Parse Discovery JSON': { data: disc }, 'Run Duplicate Check (Workflow 08)': r08, 'Run Matching (Workflow 07)': m07 };
  nodes['Synthetic Queue Fixtures'] = run(code(w09, 'Synthetic Queue Fixtures'), nodes);
  nodes['Filter Before Matching'] = run(code(w09, 'Filter Before Matching'), nodes);
  const orig = run(code(w09, 'Build Review Queues'), nodes), patched = run(code(p09, 'Build Review Queues'), nodes);
  const ADDED = ['job_id', 'application_email', 'description', 'description_complete'];
  const strip = b => JSON.stringify(b, (k, v) => (ADDED.includes(k) ? undefined : v));
  assert.equal(strip(patched), strip(orig), 'matching rules and queues unchanged; only fields added');
  const oracle = run(code(p09, 'Expected Outcomes (Test Oracle)'), { ...nodes, 'Build Review Queues': patched });
  assert.equal(oracle.failed.length, 0, JSON.stringify(oracle.failed)); assert.ok(oracle.total > 40);
  const r0 = orig.queues.READY_FOR_APPROVAL[0], r = patched.queues.READY_FOR_APPROVAL[0];
  assert.ok(ADDED.every(k => !(k in r0)), 'original WF09 lacks the contract fields');
  assert.deepEqual(ADDED.map(k => r[k]), ['arbeitnow:fix-1', 'jobs@example.org', desc, true]);
  const summary = run(code(p09, 'Final Summary'), { ...nodes, 'Build Review Queues': patched, 'Expected Outcomes (Test Oracle)': oracle });
  assert.equal(summary.profile.id, 'demo-email'); assert.equal(summary.queues.READY_FOR_APPROVAL[0].description, desc);

  // WF10 (patched) consumes the WF09 summary; the fingerprint it writes is what WF11 + the gate recompute.
  const cv = 'e'.repeat(64);
  const plan = run(code(p10, 'Build Sync Plan'), { 'Run Review Queue (Workflow 09)': summary, 'Hash CV (SHA-256)': { cvSha256: cv } });
  const sheetFp = plan.rows[0]['Review Fingerprint'];
  assert.match(sheetFp, /^fp2-[0-9a-f]{24}$/);
  const unpatched = run(code(p10, 'Build Sync Plan'), { 'Run Review Queue (Workflow 09)': run(code(w09, 'Final Summary'), { ...nodes, 'Build Review Queues': orig, 'Expected Outcomes (Test Oracle)': oracle }), 'Hash CV (SHA-256)': { cvSha256: cv } });
  assert.notEqual(unpatched.rows[0]['Review Fingerprint'], sheetFp, 'without the WF09 fields the description is not bound');

  // WF11 simulation: record from the same fresh WF09 job.
  const j = { ...r, queue: 'READY_FOR_APPROVAL' };
  const rec = { application_id: j.application_id, job_id: j.job_id, profile_id: summary.profile.id, application_status: 'Approved', duplicate_status: j.duplicate_check,
    manual_review: needsAck(j), manual_review_ack: null,
    review: { queue: j.queue, matching_decision: j.matching_decision, match_category: j.match_category, missing_mandatory_qualifications: j.missing_mandatory_qualifications, application_method: j.application_method },
    approval: { approved: true, approved_via: APPROVED_VIA, approved_at: '2030-01-01T10:00:00Z', cv_sha256: cv, review_fingerprint: sheetFp },
    job: { company: j.company, title: j.title, location: j.location, job_url: j.job_url, application_email: j.application_email, contact_person: null, salutation: null, reference: null, address_lines: [], description: j.description, description_complete: j.description_complete } };
  rec.approval.fingerprint = approvalFingerprint(rec);
  assert.equal(reviewFingerprint(reviewJob(rec), cv, rec.profile_id), sheetFp, 'gate recomputes the sheet fingerprint');
  assert.equal(rec.manual_review, false);
  console.log(`n8n-workflows tests ok (WF09 oracle ${oracle.passed}/${oracle.total})`);
} finally {
  rmSync(T, { recursive: true, force: true });
  assert.deepEqual([sha(E09), sha(E10)], before, 'exports unchanged');
}
