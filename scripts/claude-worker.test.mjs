#!/usr/bin/env node
// Worker checks with a mocked Claude CLI and fictional fixtures in a temp dir. Never touches real candidate files.
// WORKER_E2E=1 additionally runs one fictional batch through the real Claude Code CLI (subscription usage);
// WORKER_E2E_OUT=<dir> keeps a copy of that output.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, symlinkSync, chmodSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { renderPdf } from './cover-letter.mjs';
import { approvalFingerprint } from './application-docs.mjs';
import { reviewFingerprint, reviewJob, POLICY_VIA } from './approval-contract.mjs';
import { once, CFG, claudeArgs, parseOneShot } from './claude-worker.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EX = join(ROOT, 'examples/applications');
const ex = f => JSON.parse(readFileSync(join(EX, f), 'utf8'));
const sha = b => createHash('sha256').update(b).digest('hex');
// Fingerprint of real candidate data, to prove the tests never change it.
const realState = () => sha(['profiles', 'cvs', 'queue', 'applications'].map(d => {
  const p = join(ROOT, 'local-files', d);
  return existsSync(p) ? readdirSync(p, { recursive: true }).sort().map(f => { try { return f + sha(readFileSync(join(p, f))); } catch { return f; } }).join() : '';
}).join('|'));
const before = realState();

const T = mkdtempSync(join(tmpdir(), 'worker-'));
try {
  const F = join(T, 'fx'), LF = join(F, 'lf');
  for (const d of ['cvs', 'profiles']) mkdirSync(join(LF, d), { recursive: true });
  const { pdf } = await renderPdf('<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"></head><body><h1>Erika Beispiel</h1><p>Lebenslauf (fiktiv)</p></body></html>');
  writeFileSync(join(LF, 'cvs/demo-email.pdf'), pdf);
  const profile = ex('demo-profile.json'); profile.meta.cv_sha256 = sha(pdf);
  writeFileSync(join(LF, 'profiles/demo-email.json'), JSON.stringify(profile));
  writeFileSync(join(LF, 'profiles/personal.json'), JSON.stringify(ex('demo-personal.json')));
  const job = id => { const r = structuredClone(ex('approved-jobs.example.json').jobs[0]); r.application_id = id;
    r.approval = { ...r.approval, cv_sha256: sha(pdf), approved_at: new Date().toISOString() };
    r.approval.review_fingerprint = reviewFingerprint(reviewJob(r), sha(pdf), r.profile_id); r.approval.fingerprint = approvalFingerprint(r); return r; };
  const inbox = join(F, 'worker/inbox');
  mkdirSync(inbox, { recursive: true });
  // Exporter protocol: batch file first, then the ready marker with its sha256.
  const submit = (id, jobs, extra = {}, ready = true) => {
    const body = typeof jobs === 'string' ? jobs : JSON.stringify({ schema: 'worker-batch/v1', batch_id: id, submitted_at: new Date().toISOString(), queue: { schema: 'approved-jobs/v1', jobs }, ...extra });
    writeFileSync(join(inbox, `${id}.json`), body);
    if (ready) writeFileSync(join(inbox, `${id}.ready`), ready === true ? sha(body) : ready);
  };
  const report = r => JSON.parse(readFileSync(r.report, 'utf8'));

  // Mock CLI: records its argv; MOCK_MODE ok renders with the fictional demo draft like the skill would.
  const mock = join(T, 'claude-mock.mjs'), argvLog = join(T, 'argv.jsonl');
  writeFileSync(mock, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'; import { execFileSync } from 'node:child_process';
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const mode = process.env.MOCK_MODE, out = o => console.log(JSON.stringify({ type: 'result', num_turns: 3, modelUsage: { 'claude-opus-5-5': {} }, ...o }));
if (mode === 'hang') await new Promise(r => setTimeout(r, 60000));
if (mode === 'fail') { out({ is_error: true, result: 'something broke' }); process.exit(1); }
if (mode === 'limit') { out({ is_error: true, result: 'Claude usage limit reached. Your limit will reset at 5pm' }); process.exit(1); }
const queue = process.argv[3].split(' --queue ')[1];
const docs = a => execFileSync('node', [${JSON.stringify(join(ROOT, 'scripts/application-docs.mjs'))}, ...a], { encoding: 'utf8' });
for (const a of JSON.parse(docs(['check', '--queue', queue])).authorized)
  if (!a.already_generated) docs(['render', '--queue', queue, '--id', a.application_id, '--draft', ${JSON.stringify(join(EX, 'demo-draft.json'))}]);
out({ is_error: false, result: 'RESULT done' });
`);
  chmodSync(mock, 0o755);
  CFG.bin = mock;
  const calls = () => (existsSync(argvLog) ? readFileSync(argvLog, 'utf8').trim().split('\n').length : 0);

  // Malformed and hostile input: rejected before any CLI call.
  submit('b-malformed', '{not json');
  submit('b-mismatch', [job('APP-AAAA0001')], { batch_id: 'other' });
  submit('b-six', Array.from({ length: 6 }, (_, i) => job(`APP-SIX0000${i}`)));
  submit('b-traversal', [{ ...job('APP-AAAA0001'), application_id: '../../etc' }]);
  submit('b-secret', [{ ...job('APP-AAAA0001'), api_key: 'x' }]);
  writeFileSync(join(T, 'target.json'), '{}'); symlinkSync(join(T, 'target.json'), join(inbox, 'b-symlink.json')); writeFileSync(join(inbox, 'b-symlink.ready'), sha('{}'));
  writeFileSync(join(inbox, '..evil.json'), '{}'); // name not allowed: never picked up
  let r0;
  const expect = { 'b-malformed': /malformed/, 'b-mismatch': /batch_id/, 'b-six': /1-5 jobs/, 'b-secret': /credential/, 'b-symlink': /regular file/, 'b-traversal': /invalid application_id/ };
  for (let i = 0; i < 6; i++) {
    const r = await once({ fixture: F });
    assert.equal(r.status, 'rejected'); assert.match(report(r).reasons.join(), expect[r.batch_id], r.batch_id);
  }
  assert.equal(calls(), 0); assert.ok(existsSync(join(inbox, '..evil.json')));

  // Partially written batch (no ready marker yet): untouched. Marker that does not match: rejected.
  submit('b-partial', [job('APP-PART0001')], {}, false);
  assert.equal((await once({ fixture: F })).status, 'idle'); assert.ok(existsSync(join(inbox, 'b-partial.json')));
  submit('b-partial', [job('APP-PART0001')], {}, 'f'.repeat(64));
  r0 = await once({ fixture: F });
  assert.equal(r0.status, 'rejected'); assert.match(report(r0).reasons[0], /ready marker/); assert.equal(calls(), 0);
  assert.ok(!existsSync(join(inbox, 'b-partial.ready')));

  // Real mode stays disabled.
  submit('b-real', [job('APP-REAL0001')]);
  let r = await once({ fixture: F, simulateReal: true });
  assert.match(report(r).reasons[0], /real_generation_disabled/); assert.equal(calls(), 0);

  // Success through the (mock) CLI, verified on disk.
  process.env.MOCK_MODE = 'ok';
  submit('b-ok', [job('APP-OK000001')]);
  r = await once({ fixture: F });
  let rep = report(r);
  assert.equal(r.status, 'completed', JSON.stringify(rep)); assert.equal(rep.jobs[0].result, 'documents_ready');
  assert.equal(rep.jobs[0].status, 'DOCUMENTS_READY_FOR_REVIEW'); assert.deepEqual(rep.claude.model, ['claude-opus-5-5']);
  const argv = JSON.parse(readFileSync(argvLog, 'utf8').trim().split('\n').at(-1));
  assert.ok(!argv.join(' ').includes('dangerously'), 'never skips permissions');
  assert.ok(argv.includes('dontAsk') && argv.includes('--strict-mcp-config') && argv[1].startsWith('/prepare-applications --queue '));
  assert.deepEqual(argv, claudeArgs(argv[1].split(' --queue ')[1], join(LF, 'queue/drafts')));

  // One-shot real mode: only the named batch with exactly the named application and checksum; mismatches stay untouched.
  const body = id => readFileSync(join(inbox, `${id}.json`));
  submit('b-shot', [job('APP-SHOT0001')]); submit('b-other', [job('APP-OTHER001')]);
  const shotSha = sha(body('b-shot')), c0 = calls();
  for (const [o, why] of [[{ batch: 'b-shot', app: 'APP-SHOT0001', sha256: 'f'.repeat(64) }, /checksum/], [{ batch: 'b-shot', app: 'APP-OTHER001', sha256: shotSha }, /exactly the one/],
    [{ batch: 'b-missing', app: 'APP-SHOT0001', sha256: shotSha }, /not in the inbox/]]) {
    r = await once({ fixture: F, simulateReal: true, oneShot: o });
    assert.equal(r.status, 'one_shot_refused'); assert.match(r.reasons.join(), why);
  }
  assert.ok(existsSync(join(inbox, 'b-shot.json')) && existsSync(join(inbox, 'b-shot.ready')), 'refused batch untouched'); assert.equal(calls(), c0);
  r = await once({ fixture: F, simulateReal: true, oneShot: { batch: 'b-shot', app: 'APP-SHOT0001', sha256: shotSha } });
  assert.equal(r.status, 'completed'); assert.equal(report(r).jobs[0].result, 'documents_ready'); assert.equal(report(r).one_shot.application_id, 'APP-SHOT0001');
  r = await once({ fixture: F, simulateReal: true });
  assert.match(report(r).reasons[0], /real_generation_disabled/, 'other batches still blocked'); assert.equal(r.batch_id, 'b-other');
  assert.throws(() => parseOneShot({ 'only-batch': 'b-shot' }), /one-shot needs/); assert.equal(parseOneShot({}), null);

  // Duplicate batch id; resubmitted unchanged jobs need no CLI call.
  submit('b-ok', [job('APP-OK000002')]);
  r = await once({ fixture: F });
  assert.match(report(r).reasons[0], /duplicate batch_id/);
  const n = calls();
  submit('b-again', JSON.parse(readFileSync(join(F, 'worker/completed/b-ok.json'), 'utf8')).queue.jobs);
  r = await once({ fixture: F });
  assert.equal(r.status, 'nothing_to_do'); assert.equal(report(r).jobs[0].result, 'already_generated'); assert.equal(calls(), n);

  // Interrupted run: batch left in processing/ is failed as retryable; generated documents are kept and not regenerated.
  const okJobs = JSON.parse(readFileSync(join(F, 'worker/completed/b-ok.json'), 'utf8')).queue.jobs;
  writeFileSync(join(F, 'worker/processing/b-crashed.json'), JSON.stringify({ schema: 'worker-batch/v1', batch_id: 'b-crashed', queue: { schema: 'approved-jobs/v1', jobs: okJobs } }));
  writeFileSync(join(F, 'worker/processing/b-crashed.queue.json'), '{}');
  r = await once({ fixture: F });
  assert.deepEqual(r.recovered, ['b-crashed']); assert.equal(readdirSync(join(F, 'worker/processing')).length, 0);
  rep = JSON.parse(readFileSync(join(F, 'worker/failed/b-crashed.report.json'), 'utf8'));
  assert.equal(rep.status, 'interrupted'); assert.equal(rep.retryable, true);
  submit('b-resubmit', okJobs);
  r = await once({ fixture: F });
  assert.equal(r.status, 'nothing_to_do'); assert.equal(report(r).jobs[0].result, 'already_generated'); assert.equal(calls(), n);
  assert.ok(existsSync(join(F, 'out/APP-OK000001/v1/metadata.json')), 'successful output preserved');

  // Approval revoked after export: rejected before any generation.
  mkdirSync(join(LF, 'queue/revoked'), { recursive: true });
  writeFileSync(join(LF, 'queue/revoked/APP-REV00001.json'), JSON.stringify({ application_id: 'APP-REV00001', revoked_at: new Date(Date.now() + 1000).toISOString() }));
  submit('b-revoked', [job('APP-REV00001')]);
  r = await once({ fixture: F });
  rep = report(r);
  assert.equal(rep.jobs[0].result, 'rejected'); assert.match(rep.jobs[0].reasons.join(), /revoked/); assert.equal(calls(), n);
  assert.ok(!existsSync(join(F, 'out/APP-REV00001')));

  // Failed generation, subscription limit, timeout.
  for (const [mode, st, retry] of [['fail', 'cli_error', false], ['limit', 'subscription_limit', true], ['hang', 'timeout', true]]) {
    process.env.MOCK_MODE = mode; CFG.timeoutMs = mode === 'hang' ? 1500 : 20 * 60000;
    submit(`b-${mode}`, [job(`APP-${mode.toUpperCase()}0001`)]);
    r = await once({ fixture: F });
    rep = report(r);
    assert.equal(r.status, 'failed'); assert.equal(rep.claude.status, st); assert.equal(rep.retryable, retry);
    assert.equal(rep.jobs[0].result, 'not_generated'); assert.ok(existsSync(join(F, `worker/failed/b-${mode}.json`)));
  }

  // Simultaneous runs: one worker processes, the other reports busy; the second batch waits in the inbox.
  process.env.MOCK_MODE = 'ok'; CFG.timeoutMs = 20 * 60000;
  submit('b-par1', [job('APP-PAR00001')]); submit('b-par2', [job('APP-PAR00002')]);
  const both = await Promise.all([once({ fixture: F }), once({ fixture: F })]);
  assert.deepEqual(both.map(x => x.status).sort(), ['busy', 'completed']);
  assert.equal((await once({ fixture: F })).status, 'completed');
  assert.equal((await once({ fixture: F })).status, 'idle');
  assert.ok(!existsSync(join(F, 'worker/worker.lock')));
  // EMAIL and PORTAL (approved Selected Channel) in one batch; the PORTAL employer requires CV + certificates combined (human-approved document).
  const cert = (await renderPdf('<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"></head><body><p>Zeugnis (fiktiv)</p></body></html>')).pdf;
  mkdirSync(join(LF, 'documents'), { recursive: true }); writeFileSync(join(LF, 'documents/zeugnisse.pdf'), cert);
  writeFileSync(join(LF, 'documents/approved.json'), JSON.stringify({ schema: 'approved-documents/v1', documents: { certificates: { file: 'zeugnisse.pdf', sha256: sha(cert), status: 'approved' } } }));
  const portal = id => { const r = job(id); r.review.application_method = 'Employer portal (verification 0123456789ab) | attachments: certificates, cover_letter, cv | rules: combined_supporting_pdf';
    r.job = { ...r.job, application_email: null };
    r.approval.review_fingerprint = reviewFingerprint(reviewJob(r), sha(pdf), r.profile_id); r.approval.fingerprint = approvalFingerprint(r); return r; };
  submit('b-channels', [job('APP-CHEMAIL1'), portal('APP-CHPORTAL')]);
  r = await once({ fixture: F }); rep = report(r);
  assert.equal(r.status, 'completed', JSON.stringify(rep));
  assert.deepEqual(rep.jobs.map(j => [j.application_id, j.result, j.delivery_channel, j.attachments]), [
    ['APP-CHEMAIL1', 'documents_ready', 'EMAIL', ['cover-letter.pdf', 'cv.pdf']],
    ['APP-CHPORTAL', 'documents_ready', 'PORTAL', ['cover-letter.pdf', 'cv-and-documents.pdf']]]);
  // Missing required document: the PORTAL job is rejected before the CLI is called.
  rmSync(join(LF, 'documents/approved.json'));
  const callsBefore = calls();
  submit('b-nodoc', [portal('APP-NODOC001')]);
  r = await once({ fixture: F }); rep = report(r);
  assert.equal(rep.status, 'nothing_to_do'); assert.match(rep.jobs[0].reasons.join(), /required document "certificates"/); assert.equal(calls(), callsBefore);
  console.log('claude-worker mock tests ok');

  if (process.env.WORKER_E2E === '1') {
    CFG.bin = join(process.env.HOME, '.local/bin/claude'); delete process.env.MOCK_MODE;
    // WORKER_E2E_POLICY=1: the fictional job carries an automatic policy approval (Step 12) instead of a human one.
    const e2e = job('APP-E2E00001');
    if (process.env.WORKER_E2E_POLICY === '1') {
      Object.assign(e2e, { manual_review: false, manual_review_ack: null, duplicate_status: 'NEW' });
      Object.assign(e2e.review, { queue: 'READY_FOR_APPROVAL', matching_decision: 'ELIGIBLE', missing_mandatory_qualifications: [] });
      e2e.approval = { ...e2e.approval, approved_via: POLICY_VIA, policy: { rule: POLICY_VIA, min_score: 85, score: 90, warnings: [], sheet_fingerprint: 'fp2-' + '0'.repeat(24) } };
      e2e.approval.review_fingerprint = reviewFingerprint(reviewJob(e2e), e2e.approval.cv_sha256, e2e.profile_id); e2e.approval.fingerprint = approvalFingerprint(e2e);
    }
    submit('b-e2e', [e2e]);
    r = await once({ fixture: F });
    rep = report(r);
    console.log(JSON.stringify(rep, null, 2));
    assert.equal(r.status, 'completed');
    if (process.env.WORKER_E2E_OUT) cpSync(join(F, 'out/APP-E2E00001'), process.env.WORKER_E2E_OUT, { recursive: true });
    console.log('claude-worker e2e ok');
  }
} finally {
  rmSync(T, { recursive: true, force: true });
  assert.equal(realState(), before, 'real candidate files unchanged');
}
