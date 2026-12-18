#!/usr/bin/env node
// Offline end-to-end simulation: corrected WF09 -> corrected WF10 -> built WF11 -> Claude Worker with a mocked CLI.
// Runs the real Code-node source of all three workflows in a VM; Sheets, n8n file nodes and the CLI are simulated.
// Fictional data only, temp dirs only. Env: WF09_EXPORT, WF10_EXPORT (default ~/Downloads/<name>.json); skips without.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync, chmodSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { renderPdf } from './cover-letter.mjs';
import { once, CFG } from './claude-worker.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const E09 = process.env.WF09_EXPORT || join(homedir(), 'Downloads/09 - Application Review Queue.json');
const E10 = process.env.WF10_EXPORT || join(homedir(), 'Downloads/10 - Human Approval System.json');
if (![E09, E10].every(existsSync)) { console.log('wf11 tests SKIPPED: exports not found'); process.exit(0); }
const sha = b => createHash('sha256').update(b).digest('hex');
const T = mkdtempSync(join(tmpdir(), 'wf11-')), F = join(T, 'fx'), LF = join(F, 'lf'), EX = join(ROOT, 'examples/applications');
const cli = (script, ...a) => { const r = spawnSync('node', [join(ROOT, 'scripts', script), ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
try {
  cli('wf09-patch.mjs', E09, join(T, '09.json')); cli('wf10-patch.mjs', E10, join(T, '10.json')); cli('wf11-build.mjs', join(T, '10.json'), join(T, '11.json'));
  const [w09, w10, w11] = ['09', '10', '11'].map(n => JSON.parse(readFileSync(join(T, `${n}.json`), 'utf8')));
  const code = (wf, name) => wf.nodes.find(n => n.name === name).parameters.jsCode;

  // Static checks of the built workflow.
  const cfgNode = w11.nodes.find(n => n.name === 'Configuration').parameters.assignments.assignments;
  assert.equal(cfgNode.find(a => a.name === 'dry_run').value, true, 'DRY_RUN defaults to true');
  assert.equal(w11.name, '11 - Approved Applications to Claude Worker'); assert.equal(w11.active, false);
  assert.deepEqual(w11.nodes.filter(n => /Trigger/.test(n.type)).map(n => n.type), ['n8n-nodes-base.manualTrigger'], 'manual trigger only');
  assert.ok(!w11.nodes.some(n => /gmail|schedule|webhook|cron/i.test(n.type)));
  assert.ok(w11.nodes.filter(n => n.type.endsWith('googleSheets')).every(n => !n.parameters.operation), 'Sheets nodes are reads only');
  assert.ok(w11.nodes.filter(n => n.type.endsWith('stickyNote')).every(n => n.parameters.color), 'colored notes');
  assert.match(readFileSync(join(ROOT, 'scripts/claude-worker.mjs'), 'utf8'), /const REAL_GENERATION_ENABLED = false;/);

  // n8n simulation helpers. Items are { json, binary? }.
  let clock = Date.now() - 3600e3;
  const iso = () => new Date(clock).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const DateTime = { now: () => { const d = { setZone: () => d, toUTC: () => d, toISO: () => iso(),
    toFormat: f => (f === 'yyyyMMddHHmmss' ? iso().replace(/\D/g, '').slice(0, 14) : '01/01/2030 10:00') }; return d; } };
  const J = o => [{ json: o }];
  const run = (src, $nodes, input = []) => JSON.parse(JSON.stringify(vm.runInNewContext(`(() => {\n${src}\n})()`, { unescape, encodeURIComponent, Buffer, DateTime,
    $input: { all: () => input }, $: n => { if (!$nodes[n]) throw new Error('no output for ' + n); return { first: () => $nodes[n][0], all: () => $nodes[n] }; } })));

  // Fixture candidate (fictional) for the worker gate.
  for (const d of ['cvs', 'profiles']) mkdirSync(join(LF, d), { recursive: true });
  for (const d of ['queue/revoked', '../worker/inbox', '../worker/processing', '../worker/completed', '../worker/failed']) mkdirSync(join(LF, d), { recursive: true, mode: 0o700 });
  const { pdf } = await renderPdf('<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"></head><body><h1>Erika Beispiel</h1><p>Lebenslauf (fiktiv)</p></body></html>');
  writeFileSync(join(LF, 'cvs/demo-email.pdf'), pdf);
  const profile = JSON.parse(readFileSync(join(EX, 'demo-profile.json'), 'utf8')); profile.meta.cv_sha256 = sha(pdf);
  writeFileSync(join(LF, 'profiles/demo-email.json'), JSON.stringify(profile));
  writeFileSync(join(LF, 'profiles/personal.json'), readFileSync(join(EX, 'demo-personal.json')));
  let cv = sha(pdf);

  // WF09 with fictional discovery jobs; WF07/WF08 outputs stubbed. spec: id -> { dec, cls, missing, desc }
  const rules = JSON.parse(w09.nodes.find(n => n.name === 'Configuration').parameters.assignments.assignments.find(a => a.name === 'rules').value);
  let profileOut = { id: 'demo-email', status: 'approved', cv_hash_verified: true, simulate: 'none' };
  const wf09 = specs => {
    const ids = Object.keys(specs), m07 = { ELIGIBLE: [], MANUAL_REVIEW: [], REJECT: [], DUPLICATE: [], ANALYSIS_ERROR: [], profile: profileOut, totals: { input: 0 } };
    const jobs = ids.map((id, i) => ({ application_id: id, job_id: `fixture:${id}`, company: `Fiktiv ${i} GmbH`, title: 'E-Mail-Marketing Manager (m/w/d)', location: 'Köln',
      job_url: `https://jobs.example.org/${id}`, application_email: 'jobs@example.org', application_method: 'email', relevance_score: 70, description_complete: true,
      description: specs[id].desc || 'Fiktive Stelle im E-Mail-Marketing. Aufgaben: Newsletter planen, Verteiler pflegen und HTML-Vorlagen anpassen. '.repeat(3) }));
    const r08 = { current: { jobs: ids.map(id => ({ application_id: id, classification: specs[id].cls || 'NEW', reason: 'fixture', matched_historical_id: null, historical_status: null, warnings: [] })) },
      settings: { 'Daily Application Limit': '50' }, history: { applied_dates: {} } };
    for (const id of ids) if (['NEW', 'EXISTING_UNSENT'].includes(specs[id].cls || 'NEW')) { m07.totals.input++;
      m07[specs[id].dec || 'ELIGIBLE'].push({ application_id: id, job_id: `fixture:${id}`, score: specs[id].dec ? 80 : 90, category: 'Email Marketing', matchedSkills: ['newsletter'],
        missingMandatorySkills: specs[id].missing || [], mainReason: 'fixture', potentialDuplicates: [] }); }
    const n = { Configuration: J({ rules, started_at: new Date().toISOString() }), 'Parse Discovery JSON': J({ data: { jobs, duplicates: { confirmed: [], potential: [] } } }),
      'Run Duplicate Check (Workflow 08)': J(r08), 'Run Matching (Workflow 07)': J(m07) };
    n['Synthetic Queue Fixtures'] = run(code(w09, 'Synthetic Queue Fixtures'), n);
    n['Filter Before Matching'] = run(code(w09, 'Filter Before Matching'), n);
    n['Build Review Queues'] = run(code(w09, 'Build Review Queues'), n);
    n['Expected Outcomes (Test Oracle)'] = run(code(w09, 'Expected Outcomes (Test Oracle)'), n);
    assert.equal(n['Expected Outcomes (Test Oracle)'][0].json.failed.length, 0);
    return run(code(w09, 'Final Summary'), n)[0].json;
  };

  // Review Queue sheet + WF10 run (Guard Resets against the sheet as it is at the re-read).
  const COLS = ['Application ID', 'Human Decision', 'User Notes', 'Decision Date', 'Preparation Status', 'Review Fingerprint'];
  const sheet = [], rows = () => sheet.map(json => ({ json: { ...json } }));
  const upsert = rs => { for (const r of rs) { const s = sheet.find(x => x['Application ID'] === r['Application ID']); s ? Object.assign(s, r) : sheet.push({ ...Object.fromEntries(COLS.map(c => [c, ''])), ...r }); } };
  const row = id => sheet.find(r => r['Application ID'] === id);
  const human = (id, d, n) => Object.assign(row(id), { 'Human Decision': d, ...(n !== undefined && { 'User Notes': n }) });
  const wf10 = (summary, hook) => {
    clock += 60e3;
    const snap = rows(), base = { 'Run Review Queue (Workflow 09)': J(summary), 'Hash CV (SHA-256)': J({ cvSha256: cv }) };
    const plan = run(code(w10, 'Build Sync Plan'), base, snap)[0].json;
    if (hook) hook();
    upsert(run(code(w10, 'Guard Resets'), { 'Build Sync Plan': J(plan) }, rows())[0].json.rows);
  };

  // WF11 run: ledger from the fixture worker dirs, files written as the n8n Write node would.
  const W = join(F, 'worker');
  const local = p => p.startsWith('/files/worker/') ? join(W, p.slice(14)) : p.startsWith('/files/queue/revoked/') ? join(LF, 'queue/revoked', p.slice(21)) : assert.fail('path outside the worker/revoked dirs: ' + p);
  const filesIn = (dirs, re) => dirs.flatMap(d => (existsSync(join(W, d)) ? readdirSync(join(W, d)).filter(f => re.test(f)).map(f => join(W, d, f)) : []));
  const readNode = paths => paths.length ? paths.map(p => ({ json: {}, binary: { data: { fileName: p.split('/').pop() } } })) : [{ json: {} }];
  const parseNode = paths => paths.length ? paths.map(p => ({ json: { data: JSON.parse(readFileSync(p, 'utf8')) } })) : [{ json: { error: 'No binary data' } }];
  const wf11 = (summary, { dry = false, hook, crashBeforeMarkers } = {}) => {
    clock += 60e3;
    const cfg = { dry_run: dry, worker_dir: '/files/worker', revoked_dir: '/files/queue/revoked', max_batch: 5, max_age_days: 14, captured_at: iso() };
    const claimed = filesIn(['processing', 'completed'], /\.json$/), inbox = filesIn(['inbox'], /\.json$/), markers = filesIn(['inbox'], /\.ready$/);
    const n = { Configuration: J(cfg), 'Run Review Queue (Workflow 09)': J(summary), 'Hash CV (SHA-256)': J({ cvSha256: cv }), 'Read Review Queue': rows(),
      'Read Claimed Batches': readNode(claimed), 'Parse Claimed Batches': parseNode(claimed), 'Read Inbox Batches': readNode(inbox), 'Parse Inbox Batches': parseNode(inbox), 'Read Ready Markers': readNode(markers) };
    n['Build Export Plan'] = run(code(w11, 'Build Export Plan'), n);
    if (hook) hook();
    n['Guard Export'] = run(code(w11, 'Guard Export'), n, rows());
    if (cfg.dry_run === false) for (const stage of crashBeforeMarkers ? ['Stage 1 Files'] : ['Stage 1 Files', 'Stage 2 Ready Markers']) {
      const items = run(code(w11, stage), n);
      if (items[0].json.none) break;
      for (const it of items) writeFileSync(local(it.json.path), Buffer.from(it.binary.data.data, 'base64'), { mode: 0o600 });
    }
    return run(code(w11, 'Final Summary'), n)[0].json;
  };
  const inboxFiles = () => (existsSync(join(W, 'inbox')) ? readdirSync(join(W, 'inbox')).sort() : []);

  // Worker with a mocked CLI that renders the fictional demo draft (as the skill would).
  const mock = join(T, 'claude-mock.mjs');
  writeFileSync(mock, `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
const queue = process.argv[3].split(' --queue ')[1];
const docs = a => execFileSync('node', [${JSON.stringify(join(ROOT, 'scripts/application-docs.mjs'))}, ...a], { encoding: 'utf8' });
for (const a of JSON.parse(docs(['check', '--queue', queue])).authorized)
  if (!a.already_generated) docs(['render', '--queue', queue, '--id', a.application_id, '--draft', ${JSON.stringify(join(EX, 'demo-draft.json'))}]);
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'done', num_turns: 1 }));
`);
  chmodSync(mock, 0o755); CFG.bin = mock;
  const results = {};
  const drain = async () => { for (;;) { const r = await once({ fixture: F }); if (r.status === 'idle') return; assert.notEqual(r.status, 'busy');
    for (const j of JSON.parse(readFileSync(r.report, 'utf8')).jobs || []) (results[j.application_id] ??= []).push(j.result === 'rejected' ? 'rejected: ' + j.reasons.join('; ') : j.result); } };
  const last = id => (results[id] || []).at(-1) || '';

  // --- Scenario ---
  const specs = { 'APP-A00001': {}, 'APP-S00001': {}, 'APP-V00001': {}, 'APP-M00001': { dec: 'MANUAL_REVIEW', missing: ['CRM-Zertifikat'] },
    'APP-APPLIED1': { cls: 'ALREADY_APPLIED' }, 'APP-BLOCKED1': { cls: 'BLOCKLISTED' }, 'APP-K00001': {}, 'APP-N00001': {}, 'APP-Z00001': {} };
  for (let i = 1; i <= 8; i++) specs[`APP-B0000${i}`] = {};
  let summary = wf09(specs);
  wf10(summary);
  assert.ok(!row('APP-APPLIED1') && !row('APP-BLOCKED1'), 'applied and blocked jobs never reach the sheet');
  assert.ok(sheet.every(r => r['Human Decision'] === 'Pending'), 'nothing auto-approved');

  // Empty approved queue: success, nothing written.
  let s = wf11(summary);
  assert.equal(s.result, 'nothing to export'); assert.deepEqual(inboxFiles(), []); assert.equal(s.revocations.length, 0);

  // Approvals (M without acknowledgement). DRY_RUN writes nothing.
  for (const id of ['APP-A00001', 'APP-S00001', 'APP-V00001']) human(id, 'Approve');
  human('APP-M00001', 'Approve', 'ACKNOWLEDGED gaps');
  wf10(summary);
  s = wf11(summary, { dry: true });
  assert.match(s.mode, /^DRY_RUN/); assert.equal(s.batches[0].application_ids.length, 3); assert.deepEqual(inboxFiles(), []);
  assert.match(s.rejected_approvals.find(r => r.application_id === 'APP-M00001').reasons.join(), /not acknowledged/);

  // Real export: batch file + matching .ready marker.
  s = wf11(summary);
  const [b1] = s.batches;
  assert.deepEqual(inboxFiles(), [`${b1.batch_id}.json`, `${b1.batch_id}.ready`]);
  assert.equal(readFileSync(join(W, 'inbox', `${b1.batch_id}.ready`), 'utf8'), sha(readFileSync(join(W, 'inbox', `${b1.batch_id}.json`))));

  // Repeated export prevented.
  s = wf11(summary);
  assert.equal(s.batches.length, 0); assert.equal(s.already_exported.length, 3);

  // Revocation: V skipped, S no longer in Workflow 09 (stale) -> both revoked before the worker runs.
  human('APP-V00001', 'Skip');
  delete specs['APP-S00001']; summary = wf09(specs);
  wf10(summary);
  s = wf11(summary);
  assert.deepEqual(s.revocations.map(r => r.application_id).sort(), ['APP-S00001', 'APP-V00001']);
  await drain();
  assert.equal(last('APP-A00001'), 'documents_ready');
  assert.match(last('APP-V00001'), /approval revoked/); assert.match(last('APP-S00001'), /approval revoked/);

  // Manual acknowledgement, then a material change: the old acknowledgement no longer counts.
  human('APP-M00001', 'Approve', 'ACKNOWLEDGED: CRM-Zertifikat wird bis Arbeitsbeginn nachgeholt');
  wf10(summary);
  s = wf11(summary);
  assert.deepEqual(s.batches.flatMap(b => b.application_ids), ['APP-M00001']);
  specs['APP-M00001'].missing = ['CRM-Zertifikat', 'Neue Pflichtanforderung']; summary = wf09(specs);
  wf10(summary);
  assert.equal(row('APP-M00001')['Human Decision'], 'Pending', 'material change resets the approval');
  human('APP-M00001', 'Approve');
  wf10(summary);
  s = wf11(summary);
  assert.equal(s.batches.length, 0); assert.match(s.rejected_approvals.find(r => r.application_id === 'APP-M00001').reasons.join(), /not acknowledged for the current facts/);
  assert.match(s.revocations.find(r => r.application_id === 'APP-M00001').reason, /no longer valid/, 'exported old approval revoked');
  human('APP-M00001', 'Approve', 'ACKNOWLEDGED: beide Anforderungen geprüft, Nachweis folgt');
  wf10(summary);
  s = wf11(summary);
  assert.deepEqual(s.batches.flatMap(b => b.application_ids), ['APP-M00001']); assert.match(s.revocations.find(r => r.application_id === 'APP-M00001').reason, /superseded/);
  await drain();
  assert.deepEqual(results['APP-M00001'].map(x => x.split(':')[0]), ['rejected', 'documents_ready'], 'old approval rejected, new one generated');

  // Batches of max 5; invalid and expired dates.
  for (let i = 1; i <= 8; i++) human(`APP-B0000${i}`, 'Approve');
  wf10(summary);
  row('APP-B00005')['Decision Date'] = '17/12/2026 10:00';
  row('APP-B00006')['Decision Date'] = new Date(Date.now() - 20 * 864e5).toISOString();
  s = wf11(summary);
  assert.deepEqual(s.batches.map(b => b.application_ids.length), [5, 1]);
  assert.match(s.rejected_approvals.find(r => r.application_id === 'APP-B00005').reasons.join(), /not UTC ISO/);
  assert.match(s.rejected_approvals.find(r => r.application_id === 'APP-B00006').reasons.join(), /older than 14 days/);

  // Concurrent edit between the first read and the recheck: dropped, not exported.
  human('APP-K00001', 'Approve'); wf10(summary);
  s = wf11(summary, { hook: () => human('APP-K00001', 'Skip') });
  assert.deepEqual(s.dropped_at_recheck.map(d => d.application_id), ['APP-K00001']);
  // (B00005's non-ISO date was replaced by WF10's sync with a fresh observation date, so it is exported now.)
  assert.deepEqual(s.batches.flatMap(b => b.application_ids), ['APP-B00005']);

  // Interrupted export (no .ready marker): the worker ignores it; the next run re-exports and reports the orphan.
  human('APP-N00001', 'Approve'); wf10(summary);
  s = wf11(summary, { crashBeforeMarkers: true });
  const orphan = s.batches[0].batch_id;
  await drain();
  assert.ok(existsSync(join(W, 'inbox', `${orphan}.json`)) && !results['APP-N00001'], 'incomplete batch not processed');
  s = wf11(summary);
  assert.deepEqual(s.incomplete_exports_in_inbox.batch_ids, [orphan]); assert.deepEqual(s.batches.flatMap(b => b.application_ids), ['APP-N00001']);
  await drain();
  assert.deepEqual(results['APP-N00001'], ['documents_ready']);
  for (const id of ['APP-B00001', 'APP-B00002', 'APP-B00003', 'APP-B00004', 'APP-B00005', 'APP-B00007', 'APP-B00008']) assert.equal(last(id), 'documents_ready', id);
  assert.ok(!results['APP-K00001'] && !results['APP-B00006']);

  // Changed CV: exported approval revoked by WF11, rejected by the worker; an unverified profile stops WF11.
  human('APP-Z00001', 'Approve'); wf10(summary);
  s = wf11(summary);
  assert.deepEqual(s.batches.flatMap(b => b.application_ids), ['APP-Z00001']);
  writeFileSync(join(LF, 'cvs/demo-email.pdf'), Buffer.concat([pdf, Buffer.from('\n% changed')]));
  cv = sha(readFileSync(join(LF, 'cvs/demo-email.pdf')));
  s = wf11(summary);
  assert.match(s.rejected_approvals.find(r => r.application_id === 'APP-Z00001').reasons.join(), /review fingerprint differs/);
  assert.ok(s.revocations.some(r => r.application_id === 'APP-Z00001'));
  profileOut = { ...profileOut, cv_hash_verified: false };
  assert.throws(() => wf11(wf09(specs)), /not approved and verified/);
  await drain();
  assert.match(last('APP-Z00001'), /revoked|CV/);

  // Every generated version exists once; nothing outside the fixture was written.
  const generated = readdirSync(join(F, 'out'));
  for (const id of generated) assert.equal(readdirSync(join(F, 'out', id)).filter(v => /^v\d+$/.test(v)).length, 1, `${id} generated once`);
  console.log(`wf11 tests ok (${generated.length} fictional applications generated, ${Object.keys(results).length} jobs through the worker)`);
} finally {
  rmSync(T, { recursive: true, force: true });
}
