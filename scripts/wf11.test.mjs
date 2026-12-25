#!/usr/bin/env node
// Offline end-to-end simulation: WF09 -> WF10 -> WF11 -> Claude Worker (mocked CLI) -> WF12 routing, built from the repository
// sources (n8n/workflow-NN, = live workflows). Runs the real Code-node source in a VM; Sheets, n8n file nodes and the CLI are
// simulated. Covers EMAIL, PORTAL and a reviewer-selected channel with verified attachment requirements. Fictional data only.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { renderPdf } from './cover-letter.mjs';
import { once, CFG } from './claude-worker.mjs';
import { skeleton } from './n8n-sync.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha = b => createHash('sha256').update(b).digest('hex');
const T = mkdtempSync(join(tmpdir(), 'wf11-')), F = join(T, 'fx'), LF = join(F, 'lf'), EX = join(ROOT, 'examples/applications');
try {
  const [w09, w10, w11, w12, w14] = ['09', '10', '11', '12', '14'].map(skeleton);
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
  const wf09 = (specs, runs) => { // runs(m07): optional Workflow 07 output items, one per CV profile (Step 13)
    const ids = Object.keys(specs), m07 = { ELIGIBLE: [], MANUAL_REVIEW: [], REJECT: [], DUPLICATE: [], ANALYSIS_ERROR: [], profile: profileOut, totals: { input: 0 } };
    const jobs = ids.map((id, i) => ({ application_id: id, discovery_profile: specs[id].profile || profileOut.id, job_id: `fixture:${id}`, company: `Fiktiv ${i} GmbH`, title: 'E-Mail-Marketing Manager (m/w/d)', location: 'Köln',
      job_url: `https://jobs.example.org/${id}`, application_email: specs[id].route === 'PORTAL' ? null : 'jobs@example.org', application_method: specs[id].route === 'PORTAL' ? 'external: https://jobs.example.org/apply' : 'email', relevance_score: 70, description_complete: true,
      description: specs[id].desc || 'Fiktive Stelle im E-Mail-Marketing. Aufgaben: Newsletter planen, Verteiler pflegen und HTML-Vorlagen anpassen. '.repeat(3) }));
    const r08 = { current: { jobs: ids.map(id => ({ application_id: id, classification: specs[id].cls || 'NEW', reason: 'fixture', matched_historical_id: null, historical_status: null, warnings: [] })) },
      settings: { 'Daily Application Limit': '50' }, history: { applied_dates: {} } };
    for (const id of ids) if (['NEW', 'EXISTING_UNSENT'].includes(specs[id].cls || 'NEW')) { m07.totals.input++;
      m07[specs[id].dec || 'ELIGIBLE'].push({ application_id: id, job_id: `fixture:${id}`, score: specs[id].score ?? (specs[id].dec ? 80 : 90), category: 'Email Marketing', matchedSkills: ['newsletter'], languageWarnings: specs[id].lang || [],
        missingMandatorySkills: specs[id].missing || [], mainReason: 'fixture', potentialDuplicates: [] }); }
    // Employer verification (fictional): every job verified; default route EMAIL, else PORTAL or BOTH, with attachment facts.
    const records = jobs.map(j => { const route = specs[j.application_id].route || 'EMAIL', mail = route !== 'PORTAL';
      return { application_id: j.application_id, job_id: j.job_id, company: j.company, title: j.title, status: 'VERIFIED', verified_at: new Date(clock).toISOString(),
        vacancy: { url: j.job_url, match: { level: 'VERIFIED' } }, route, conflicts: [], email_refused: false, channel_guard: {},
        application_emails: mail ? [{ address: 'jobs@example.org', type: 'APPLICATION', domain_matches_employer: true }] : [],
        portals: route === 'EMAIL' ? [] : [{ url: 'https://jobs.example.org/apply', kind: 'ats' }], preferred_channel: mail ? 'EMAIL' : 'PORTAL',
        attachments: specs[j.application_id].att || { documents: ['cover_letter', 'cv'], grouping: [] } }; });
    const n = { Configuration: J({ rules, started_at: new Date().toISOString() }), 'Parse Discovery JSON': J({ data: { jobs, duplicates: { confirmed: [], potential: [] } } }),
      'Parse Employer Verification': J({ data: { records } }),
      'Run Duplicate Check (Workflow 08)': J(r08), 'Run Matching (Workflow 07)': runs ? runs(m07) : J(m07) };
    n['Synthetic Queue Fixtures'] = run(code(w09, 'Synthetic Queue Fixtures'), n);
    n['Filter Before Matching'] = run(code(w09, 'Filter Before Matching'), n);
    if (runs) n['Matching Input'] = run(code(w09, 'Matching Input'), n, n['Filter Before Matching']);
    n['Build Review Queues'] = run(code(w09, 'Build Review Queues'), n);
    n['Expected Outcomes (Test Oracle)'] = run(code(w09, 'Expected Outcomes (Test Oracle)'), n);
    assert.equal(n['Expected Outcomes (Test Oracle)'][0].json.failed.length, 0);
    return run(code(w09, 'Final Summary'), n)[0].json;
  };

  // Review Queue sheet + WF10 run (Guard Resets against the sheet as it is at the re-read).
  const COLS = ['Application ID', 'Human Decision', 'User Notes', 'Decision Date', 'Preparation Status', 'Review Fingerprint', 'Selected Channel'];
  const sheet = [], rows = () => sheet.map(json => ({ json: { ...json } }));
  const upsert = rs => { for (const r of rs) { const s = sheet.find(x => x['Application ID'] === r['Application ID']); s ? Object.assign(s, r) : sheet.push({ ...Object.fromEntries(COLS.map(c => [c, ''])), ...r }); } };
  const row = id => sheet.find(r => r['Application ID'] === id);
  const human = (id, d, n) => Object.assign(row(id), { 'Human Decision': d, ...(n !== undefined && { 'User Notes': n }) });
  let cvItems = null; // multi-profile runs: one Crypto node item per CV file (default: the lone legacy hash of the demo CV)
  const hashNode = () => cvItems || J({ cvSha256: cv });
  const wf10 = (summary, hook) => {
    clock += 60e3;
    const snap = rows(), base = { 'Run Review Queue (Workflow 09)': J(summary), 'Hash CV (SHA-256)': hashNode() };
    const plan = run(code(w10, 'Build Sync Plan'), base, snap)[0].json;
    if (hook) hook();
    upsert(run(code(w10, 'Guard Resets'), { 'Build Sync Plan': J(plan) }, rows())[0].json.rows);
  };

  // WF11 run: ledger from the fixture worker dirs, files written as the n8n Write node would.
  const W = join(F, 'worker');
  const local = p => p.startsWith('/files/worker/') ? join(W, p.slice(14)) : p.startsWith('/files/queue/revoked/') ? join(LF, 'queue/revoked', p.slice(21)) : p.startsWith('/files/queue/policy/') ? join(LF, 'queue/policy', p.slice(20)) : assert.fail('path outside the worker/revoked dirs: ' + p);
  const filesIn = (dirs, re) => dirs.flatMap(d => (existsSync(join(W, d)) ? readdirSync(join(W, d)).filter(f => re.test(f)).map(f => join(W, d, f)) : []));
  const readNode = paths => paths.length ? paths.map(p => ({ json: {}, binary: { data: { fileName: p.split('/').pop() } } })) : [{ json: {} }];
  const parseNode = paths => paths.length ? paths.map(p => ({ json: { data: JSON.parse(readFileSync(p, 'utf8')) } })) : [{ json: { error: 'No binary data' } }];
  const wf11 = (summary, { dry = false, hook, crashBeforeMarkers, auto = false, limit = 20 } = {}) => {
    clock += 60e3;
    const cfg = { dry_run: dry, worker_dir: '/files/worker', revoked_dir: '/files/queue/revoked', max_batch: 5, max_age_days: 14, captured_at: iso(),
      auto_policy_enabled: auto, auto_policy_daily_limit: limit, policy_dir: '/files/queue/policy' };
    const claimed = filesIn(['processing', 'completed'], /\.json$/), inbox = filesIn(['inbox'], /\.json$/), markers = filesIn(['inbox'], /\.ready$/);
    const n = { Configuration: J(cfg), 'Run Review Queue (Workflow 09)': J(summary), 'Hash CV (SHA-256)': hashNode(), 'Read Review Queue': rows(),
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

  // Delivery channels end to end. EMAIL: verified address, documents with e-mail text. PORTAL: verified portal that wants CV and
  // certificates in one PDF (certificates human-approved). BOTH: the reviewer must select; PORTAL is selected although a verified
  // address exists, so no e-mail is ever prepared for it.
  const cert = (await renderPdf('<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"></head><body><p>Zeugnis (fiktiv)</p></body></html>')).pdf;
  mkdirSync(join(LF, 'documents'), { recursive: true }); writeFileSync(join(LF, 'documents/zeugnisse.pdf'), cert);
  writeFileSync(join(LF, 'documents/approved.json'), JSON.stringify({ schema: 'approved-documents/v1', documents: { certificates: { file: 'zeugnisse.pdf', sha256: sha(cert), status: 'approved' } } }));
  Object.assign(specs, { 'APP-CHE0001': {}, 'APP-CHP0001': { route: 'PORTAL', att: { documents: ['cover_letter', 'cv', 'certificates'], grouping: [{ rule: 'combined_supporting_pdf' }] } },
    'APP-CHB0001': { route: 'BOTH' } });
  summary = wf09(specs);
  wf10(summary);
  for (const id of ['APP-CHE0001', 'APP-CHP0001', 'APP-CHB0001']) human(id, 'Approve');
  wf10(summary);
  assert.match(row('APP-CHB0001')['Preparation Status'], /choose EMAIL or PORTAL in Selected Channel/, 'BOTH needs a human channel choice');
  assert.match(row('APP-CHP0001')['Attachment Requirements'], /certificates, cover_letter, cv \| combined_supporting_pdf/);
  row('APP-CHB0001')['Selected Channel'] = 'PORTAL';
  wf10(summary);
  s = wf11(summary);
  const exp = Object.fromEntries(s.batches.flatMap(b => b.application_ids).map(id => [id, true]));
  assert.ok(exp['APP-CHE0001'] && exp['APP-CHP0001'] && exp['APP-CHB0001'], JSON.stringify(s.rejected_approvals));
  await drain();
  const metaOf = id => JSON.parse(readFileSync(join(F, 'out', id, 'v1/metadata.json'), 'utf8'));
  assert.deepEqual([metaOf('APP-CHE0001').delivery_channel, metaOf('APP-CHE0001').attachments], ['EMAIL', ['cover-letter.pdf', 'cv.pdf']]);
  assert.deepEqual([metaOf('APP-CHP0001').delivery_channel, metaOf('APP-CHP0001').attachments], ['PORTAL', ['cover-letter.pdf', 'cv-and-documents.pdf']]);
  assert.deepEqual([metaOf('APP-CHB0001').delivery_channel, metaOf('APP-CHB0001').email_subject], ['PORTAL', null], 'selected PORTAL wins over the verified address');
  for (const id of ['APP-CHP0001', 'APP-CHB0001']) assert.ok(!existsSync(join(F, 'out', id, 'v1/email.txt')), `${id}: no e-mail files`);

  // WF12 routes the generated documents from the real worker output (files loaded as its Load nodes would).
  const loadDir = dir => (existsSync(dir) ? readdirSync(dir, { recursive: true }) : []).map(p => join(dir, p)).filter(p => !statSync(p).isDirectory()).map(p => {
    const b = readFileSync(p), f = { dir: dirname(p), name: p.split('/').pop(), bytes: b.length, sha256: sha(b) };
    if (/\.json$/.test(p)) f.json = JSON.parse(b.toString('utf8')); else if (/\.(txt|html)$/.test(p)) f.text = b.toString('utf8'); else f.b64 = b.toString('base64');
    return f; });
  const cfg12 = Object.fromEntries(w12.nodes.find(n => n.name === 'Configuration').parameters.assignments.assignments.map(a => [a.name, a.value]));
  const n12 = { Configuration: J({ ...cfg12, gmail_enabled: false, automatic_sending: false, applications_dir: join(F, 'out'), max_applications: 10 }),
    'Synthetic Delivery Fixtures': run(code(w12, 'Synthetic Delivery Fixtures'), {}),
    'Load Worker Files': J({ files: loadDir(join(W, 'completed')) }), 'Load Application Files': J({ files: loadDir(join(F, 'out')) }),
    'Load CV Files': J({ files: loadDir(join(LF, 'cvs')).map(f => ({ ...f, name: f.name })) }), 'Load Revocations': J({ files: [] }), 'Load Delivery Ledger': J({ files: [] }),
    'Read Review Queue': rows(), 'Read Applications': [], 'Read Blocklist': [], 'Read Document Review': [] };
  const routed = Object.fromEntries(run(code(w12, 'Evaluate & Route'), n12)[0].json.records.map(x => [x.application_id, x]));
  assert.equal(routed['APP-CHE0001'].route, 'EMAIL_APPLICATION', JSON.stringify(routed['APP-CHE0001'].reasons));
  assert.equal(routed['APP-CHP0001'].route, 'PORTAL_APPLICATION', JSON.stringify(routed['APP-CHP0001'].reasons));
  assert.equal(routed['APP-CHB0001'].route, 'PORTAL_APPLICATION', JSON.stringify(routed['APP-CHB0001'].reasons));
  assert.deepEqual(routed['APP-CHP0001'].warnings.filter(w => /add them manually/.test(w)), [], 'certificates delivered in the combined PDF');

  // Step 12 automatic policy: an undecided verified-EMAIL job (ELIGIBLE, score >= 75, no gaps, no warnings) is exported as
  // auto-policy/v1 without touching the human columns; score 74, mandatory gaps and portal-only stay for a human; a human Skip wins.
  human('APP-Z00001', 'Skip'); // keeps the next scenario's human approval separate
  const spell = join(T, 'spell.sh'); writeFileSync(spell, '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 }); process.env.SPELL_BIN = spell; // no German dictionary in tests
  mkdirSync(join(LF, 'queue/policy'), { recursive: true });
  Object.assign(specs, { 'APP-POL0001': { lang: ['German C1 required, profile has B1'] }, 'APP-POL0002': { score: 74 }, 'APP-POL0003': { route: 'PORTAL' }, 'APP-POL0004': { missing: ['Führerschein Klasse B'] }, 'APP-POL0005': {} });
  summary = wf09(specs);
  wf10(summary);
  const polIds = x => x.batches.flatMap(b => b.application_ids).filter(id => id.startsWith('APP-POL'));
  assert.deepEqual(polIds(wf11(summary)), [], 'policy disabled: nothing without a human');
  s = wf11(summary, { auto: true, limit: 1 });
  assert.deepEqual(polIds(s), ['APP-POL0001'], JSON.stringify(s.stats.auto_policy)); // a language gap is advisory: still automatic
  assert.match(row('APP-POL0001')['Review Reasons'], /Language warning \(advisory, profile levels unchanged\): German C1 required, profile has B1/, 'visible in the sheet');
  const nq = Object.fromEntries(s.stats.auto_policy.not_qualified.map(x => [x.application_id, x.reasons.join('; ')]));
  assert.match(nq['APP-POL0005'], /daily automatic limit/); assert.match(nq['APP-POL0002'], /score 74 is below 75/);
  // Every undecided job reports why, early gate failures together with the policy blockers.
  assert.match(nq['APP-POL0003'], /delivery channel: EMAIL is not available/); assert.match(nq['APP-POL0004'], /queue is .*; .*unresolved mandatory requirements/);
  const seen = new Set([...Object.keys(nq), ...polIds(s)]);
  for (const r of sheet.filter(r => /^APP-/.test(r['Application ID']) && ['', 'Pending'].includes(r['Human Decision'] || ''))) assert.ok(seen.has(r['Application ID']), r['Application ID'] + ' has reasons');
  for (const id of ['APP-POL0002', 'APP-POL0003', 'APP-POL0004']) assert.ok(!polIds(s).includes(id), id + ' stays in manual review');
  assert.ok(sheet.filter(r => /^APP-POL/.test(r['Application ID'])).every(r => r['Human Decision'] === 'Pending' && !r['Decision Date']), 'human columns untouched');
  const pf = readdirSync(join(LF, 'queue/policy')), pol = JSON.parse(readFileSync(join(LF, 'queue/policy', pf[0]), 'utf8'));
  assert.deepEqual([pf.length, pol.schema, pol.application_id, pol.rule.score, pol.rule.warnings], [1, 'auto-policy-decision/v1', 'APP-POL0001', 90, []], 'policy decision recorded separately');
  const polRec = JSON.parse(readFileSync(join(W, 'inbox', s.batches.find(b => b.application_ids.includes('APP-POL0001')).batch_id + '.json'), 'utf8')).queue.jobs[0];
  assert.deepEqual([polRec.approval.approved_via, polRec.manual_review, polRec.review.queue], ['auto-policy/v1', false, 'READY_FOR_APPROVAL']);
  assert.deepEqual(polIds(wf11(summary, { auto: true, limit: 1 })), [], 'same day: limit used, POL0001 not exported twice');
  await drain();
  assert.equal(last('APP-POL0001'), 'documents_ready', 'worker generates for a policy approval');
  // WF12: verified e-mail route; documents wait for Workflow 14's policy-approval.json, then AUTO_APPROVED (only while enabled, a human decision wins).
  const md0 = JSON.parse(readFileSync(join(F, 'out', 'APP-POL0001', 'v1/metadata.json'), 'utf8'));
  const route12 = (auto, docRows = []) => run(code(w12, 'Evaluate & Route'), { ...n12, Configuration: J({ ...n12.Configuration[0].json, auto_policy_enabled: auto }),
    'Load Worker Files': J({ files: loadDir(join(W, 'completed')) }), 'Load Application Files': J({ files: loadDir(join(F, 'out')) }), 'Read Review Queue': rows(), 'Read Document Review': docRows.map(json => ({ json })) })[0].json.records.find(x => x.application_id === 'APP-POL0001');
  let p12 = route12(true);
  assert.deepEqual([p12.route, p12.document_review_status, p12.delivery_ready], ['EMAIL_APPLICATION', 'PENDING_POLICY', false], JSON.stringify(p12.reasons));
  const afp = code(w14, 'Approval File Plan').split('// Approval File Plan (Workflow 14)')[0];
  const names = md0.attachments.concat(['email.txt', 'email.html']), hashes = Object.fromEntries(names.map(n => [n, sha(readFileSync(join(F, 'out', 'APP-POL0001', 'v1', n)))]));
  const dPol = { id: 'APP-POL0001', ver: 'v1', auto: 'auto-policy/v1', submitted: false, valid: true, route: 'EMAIL_APPLICATION', warnings: 0, approval_fp: md0.approval.fingerprint, names, hashes, fp: 'dfp1-syn', dir: join(F, 'out', 'APP-POL0001', 'v1') };
  const plan14 = (d, rows14, on = true) => JSON.parse(JSON.stringify(vm.runInNewContext(`${afp}; approvalPlan(d, rows, '2026-12-18T09:00:00Z', on)`, { d: [d], rows: rows14, on })));
  const docRow = dec => ({ 'Application ID': 'APP-POL0001', 'Document Version': 'v1', 'Review Decision': dec, 'Document Fingerprint': 'dfp1-syn' });
  assert.equal(plan14(dPol, [docRow('Pending')], false).writes.length, 0, 'WF14 writes nothing while the policy is disabled');
  assert.equal(plan14({ ...dPol, warnings: 1 }, [docRow('Pending')]).writes.length, 0, 'warnings need a human');
  assert.equal(plan14(dPol, [docRow('Skip')]).writes.length, 0, 'human decision wins');
  const w14p = plan14(dPol, [docRow('Pending')]).writes;
  assert.deepEqual(w14p.map(w => [w.kind, w.path.split('/').pop()]), [['POLICY', 'policy-approval.json']]);
  writeFileSync(w14p[0].path, JSON.stringify(w14p[0].json));
  assert.equal(plan14({ ...dPol, existing_policy: w14p[0].json }, [docRow('Pending')]).writes.length, 0, 'unchanged policy approval not rewritten');
  p12 = route12(true, [docRow('Pending')]);
  assert.equal(route12(true).document_review_status, 'PENDING_POLICY', 'not yet in the Document Review tab');
  assert.deepEqual([p12.document_review_status, p12.delivery_ready, p12.delivery.to], ['AUTO_APPROVED', true, 'jobs@example.org'], JSON.stringify(p12.reasons));
  assert.ok(!existsSync(join(F, 'out', 'APP-POL0001', 'v1/document-approval.json')), 'no human approval file was fabricated');
  assert.equal(route12(false, [docRow('Pending')]).delivery_ready, false, 'disabled policy: not deliverable');
  assert.equal(route12(true, [docRow('Skip')]).document_review_status, 'NOT_APPROVED_IN_SHEET', 'Document Review decision wins');
  const pres = plan14({ ...dPol, existing_policy: w14p[0].json }, [docRow('Skip')]).writes;
  assert.deepEqual([pres[0].kind, pres[0].json.decision], ['REVOKE', 'REVOKED'], 'policy approval revoked when a human decides otherwise');
  // Workflow 15 recorded the drafted job in Applications: "already known" neither revokes nor repeats its export, and never qualifies a job on its own.
  const known = JSON.parse(JSON.stringify(summary));
  for (const j of Object.values(known.queues).flat()) if (/^APP-POL000[15]$/.test(j.application_id)) j.duplicate_check = 'EXISTING_UNSENT';
  s = wf11(known, { auto: true, limit: 20 });
  assert.ok(!s.revocations.some(x => x.application_id === 'APP-POL0001')); assert.deepEqual(polIds(s), []);
  assert.match(s.stats.auto_policy.not_qualified.find(x => x.application_id === 'APP-POL0005').reasons.join(), /duplicate status is EXISTING_UNSENT/);
  human('APP-POL0001', 'Skip'); wf10(summary);
  p12 = route12(true, [docRow('Pending')]);
  assert.equal(p12.route, 'REJECTED'); assert.match(p12.reasons.join(), /overrides the automatic policy/);
  s = wf11(summary, { auto: true, limit: 20 });
  assert.ok(s.revocations.some(r => r.application_id === 'APP-POL0001'), 'policy export revoked after a human Skip');
  human('APP-Z00001', 'Pending'); delete process.env.SPELL_BIN;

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

  // Step 13: two CV profiles. An unapproved profile's run fails alone; records keep their own profile and CV.
  {
    profileOut = { id: 'demo-email', status: 'approved', cv_hash_verified: true, simulate: 'none' };
    const two = { 'APP-PE0001': {}, 'APP-PF0001': { profile: 'demo-fs' } };
    const only = (m, ids, profile) => { const o = { ...m, profile, totals: { input: ids.length } }; for (const k of ['ELIGIBLE', 'MANUAL_REVIEW', 'REJECT', 'DUPLICATE', 'ANALYSIS_ERROR']) o[k] = m[k].filter(r => ids.includes(r.application_id)); return o; };
    const pending = m => [{ json: only(m, ['APP-PE0001'], profileOut) }, { json: { error: { message: 'demo-fs.json: profile not approved: stopped' } }, pairedItem: { item: 1 } }];
    const s2 = wf09(two, pending), q = id => Object.entries(s2.queues).find(([, rs]) => rs.some(r => r.application_id === id));
    const rec = id => q(id)[1].find(r => r.application_id === id);
    assert.equal(q('APP-PE0001')[0], 'READY_FOR_APPROVAL'); assert.equal(rec('APP-PE0001').profile_id, 'demo-email');
    assert.equal(q('APP-PF0001')[0], 'ANALYSIS_ERROR'); assert.match(rec('APP-PF0001').review_reasons.join(), /not approved/);
    assert.deepEqual(s2.matching_runs.map(r => [r.profile, !!r.error]), [['demo-email', false], ['demo-fs', true]]);
    // Both approved: WF10 fingerprints each record with its own CV hash and profile.
    const fsP = { id: 'demo-fs', status: 'approved', cv_hash_verified: true, simulate: 'none' };
    const s3 = wf09(two, m => [{ json: only(m, ['APP-PE0001'], profileOut) }, { json: only(m, ['APP-PF0001'], fsP) }]);
    assert.equal(q.call(null, 'APP-PF0001') && Object.values(s3.queues).flat().find(r => r.application_id === 'APP-PF0001').queue, 'READY_FOR_APPROVAL');
    // Real Crypto node output (execution 227): the binary is dropped, the file name is in json.fileName.
    const item = (f, c) => ({ json: { mimeType: 'application/pdf', fileName: f + '.pdf', fileExtension: 'pdf', cvSha256: c.repeat(64) } });
    cvItems = [item('demo-fs', 'b'), item('demo-email', 'a')];
    const plan = run(code(w10, 'Build Sync Plan'), { 'Run Review Queue (Workflow 09)': J(s3), 'Hash CV (SHA-256)': cvItems }, [])[0].json;
    const prof = id => plan.rows.find(r => r['Application ID'] === id)['CV Profile'];
    assert.equal(prof('APP-PE0001'), 'demo-email'); assert.equal(prof('APP-PF0001'), 'demo-fs');
    const plan1 = run(code(w10, 'Build Sync Plan'), { 'Run Review Queue (Workflow 09)': J(s3), 'Hash CV (SHA-256)': cvItems.slice(1) }, [])[0].json;
    assert.deepEqual(plan1.rows.filter(r => !r['Application ID'].startsWith('AUDIT|')).map(r => r['Application ID']), ['APP-PE0001'], 'no CV hash: profile not synced');
    assert.equal(plan1.stats.unsyncedProfile, 1);
    // Approve -> WF10 -> WF11: every record is exported with its own profile and CV hash.
    wf10(s3); human('APP-PE0001', 'Approve'); human('APP-PF0001', 'Approve'); wf10(s3);
    const both = wf11(s3), jobs = both.batches.flatMap(b => JSON.parse(readFileSync(join(W, 'inbox', b.batch_id + '.json'), 'utf8')).queue.jobs);
    assert.deepEqual(jobs.map(j => [j.application_id, j.profile_id, j.approval.cv_sha256[0]]).sort(), [['APP-PE0001', 'demo-email', 'a'], ['APP-PF0001', 'demo-fs', 'b']]);
    // Never bypassed: a missing or unverified CV blocks its own profile only; no usable CV stops both workflows.
    const refused = (sum, re) => assert.match(wf11(sum, { dry: true }).rejected_approvals.find(r => r.application_id === 'APP-PF0001').reasons.join(), re);
    refused({ ...s3, profiles: { ...s3.profiles, 'demo-fs': { ...fsP, cv_hash_verified: false } } }, /not approved and verified/);
    refused({ ...s3, profiles: { ...s3.profiles, 'demo-fs': { ...fsP, status: 'draft' } } }, /not approved and verified/);
    cvItems = [item('demo-email', 'a')]; refused(s3, /CV hash is invalid/);
    cvItems = [item('other', 'a'), item('', 'b')];
    assert.throws(() => wf10(s3), /sync stopped/); assert.throws(() => wf11(s3), /nothing exported/);
  }

  // Every generated version exists once; nothing outside the fixture was written.
  const generated = readdirSync(join(F, 'out'));
  for (const id of generated) assert.equal(readdirSync(join(F, 'out', id)).filter(v => /^v\d+$/.test(v)).length, 1, `${id} generated once`);
  console.log(`wf11 tests ok (${generated.length} fictional applications generated, ${Object.keys(results).length} jobs through the worker)`);
} finally {
  rmSync(T, { recursive: true, force: true });
}
