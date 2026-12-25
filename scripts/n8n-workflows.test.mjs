#!/usr/bin/env node
// Offline checks of Workflows 09-14 built from the repository sources (n8n/workflow-NN: sanitized skeleton + Code nodes).
// Static safety checks, shared-helper copies, and the in-workflow synthetic self-tests of WF12-WF14 run in a VM.
// Fictional data only; no n8n, Gmail or Sheets. WF09 -> WF10 -> WF11 -> worker end to end: scripts/wf11.test.mjs.
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { skeleton, WORKFLOWS, fromLive, sanitize, setSwitches, SWITCHES } from './n8n-sync.mjs';
import { approvalFingerprint as nodeApproval } from './approval-contract.mjs';

const wf = Object.fromEntries(WORKFLOWS.map(n => [n, skeleton(n)]));
const code = (n, name) => wf[n].nodes.find(x => x.name === name).parameters.jsCode;
const cfg = n => Object.fromEntries(wf[n].nodes.find(x => x.name === 'Configuration').parameters.assignments.assignments
  .map(a => [a.name, a.type === 'boolean' ? a.value === true || a.value === 'true' : a.type === 'number' ? Number(a.value) : a.value]));
const run = (src, nodes = {}, input = []) => JSON.parse(JSON.stringify(vm.runInNewContext(`(() => {\n${src}\n})()`, { Buffer, unescape, encodeURIComponent,
  $input: { all: () => input, first: () => input[0] }, $: n => ({ first: () => (nodes[n] || [{ json: { files: [] } }])[0], all: () => nodes[n] || [] }) })));
const J = o => [{ json: o }];
const fn = (src, name) => { const i = src.indexOf(`function ${name}(`); assert.ok(i >= 0, name); return src.slice(i, src.indexOf('\n}\n', i) + 2); };

// 1. Static safety: inactive, manual (or sub-workflow) triggers only, no send endpoint, no credential ids or sheet id in git.
for (const n of WORKFLOWS) {
  const w = wf[n], raw = readFileSync(new URL(`../n8n/workflow-${n}/workflow.json`, import.meta.url), 'utf8');
  assert.equal(w.active, false, n);
  assert.ok(w.nodes.filter(x => /Trigger$/i.test(x.type)).every(x => /manualTrigger|executeWorkflowTrigger/.test(x.type)), `${n}: manual triggers only`);
  assert.ok(!w.nodes.some(x => /gmail|schedule|cron|webhook/i.test(x.type)), `${n}: no Gmail/schedule/webhook nodes`);
  assert.ok(!/\/(messages|drafts)\/send|\/send"/.test(raw), `${n}: nothing sends`);
  assert.ok(!/"credentials":\s*\{[^}]*"id"/.test(raw) && !/1_Ote3ax07/.test(raw), `${n}: sanitized`);
}
assert.equal(cfg('12').automatic_sending, false); assert.equal(cfg('13').automatic_sending, false);

// 2. Copies of shared helpers stay identical (n8n Code nodes cannot import).
const files = WORKFLOWS.flatMap(n => wf[n].nodes.filter(x => x.parameters.jsCode).map(x => [`${n}/${x.name}`, x.parameters.jsCode]));
for (const name of ['sha256', 'clean', 'reviewFingerprint', 'approvalFingerprint', 'uncovered', 'channelMethod', 'resolveDelivery', 'policyBlockers']) {
  const copies = files.filter(([, s]) => s.includes(`function ${name}(`));
  assert.ok(copies.length, name);
  for (const [where, s] of copies) assert.equal(fn(s, name), fn(copies[0][1], name), `${name} differs in ${where}`);
}
// WF14 validates with WF12's decide() (incl. the Document Review row check in its cross-check): the copies must not drift.
const seg = s => s.slice(s.indexOf('const REQUIRED = '), s.indexOf('\nfunction run('));
assert.equal(seg(code('14', 'Evaluate & Plan')), seg(code('12', 'Evaluate & Route')), 'WF14 decide() copy differs from WF12');
const contract = readFileSync(new URL('./approval-contract.mjs', import.meta.url), 'utf8');
for (const name of ['clean', 'reviewFingerprint', 'approvalFingerprint', 'policyBlockers']) assert.equal(fn(files.find(([, s]) => s.includes(`function ${name}(`))[1], name), fn(contract, name).replace(/^export /, ''), name);

// 3. WF12: fixtures -> Evaluate & Route -> Test Oracle (legacy, EMAIL, PORTAL, combined and separate documents).
const fx = run(code('12', 'Synthetic Delivery Fixtures'));
const er = run(code('12', 'Evaluate & Route'), { Configuration: J(cfg('12')), 'Synthetic Delivery Fixtures': fx });
const o12 = run(code('12', 'Test Oracle'), { 'Evaluate & Route': er })[0].json;
assert.deepEqual(o12.failed, [], 'WF12 oracle'); assert.ok(o12.total >= 30);
const syn = id => er[0].json.synthetic_records.find(r => r.application_id === id);
assert.ok(syn('APP-SYNS02').delivery.documents.message_text, 'legacy portal versions keep their message text');

// 4. WF13: Build Drafts self-tests -> Test Oracle.
const bd = run(code('13', 'Build Drafts'), { Configuration: J({ ...cfg('13'), mode: 'REAL' }), 'Get Gmail Profile': J({ emailAddress: 'me@fictional.example' }) });
const o13 = run(code('13', 'Test Oracle'), { 'Build Drafts': bd })[0].json;
assert.deepEqual(o13.failed, [], 'WF13 oracle'); assert.ok(o13.total >= 24, String(o13.total));

// 5. WF14: self-tests (throws on failure) and approval files over the version's own document set.
const ep = run(code('14', 'Evaluate & Plan'), { Configuration: J(cfg('14')) });
assert.equal(run(code('14', 'Test Oracle'), { 'Evaluate & Plan': ep })[0].json.failed.length, 0);
const [afLib] = code('14', 'Approval File Plan').split('// Approval File Plan (Workflow 14)');
const plan = vm.runInNewContext(`${afLib}\napprovalPlan`, {});
const doc = (id, names) => ({ id, ver: 'v1', valid: true, fp: 'dfp1-x', dir: '/d/' + id, existing_approval: null, names,
  hashes: Object.fromEntries((names || ['cover-letter.pdf', 'cv.pdf', 'email.txt', 'email.html']).map(n => [n, 'h-' + n])) });
const rows = ['APP-NEW1', 'APP-OLD1'].map(id => ({ 'Application ID': id, 'Review Decision': 'Approve', 'Document Fingerprint': 'dfp1-x', 'Decision Date': '2026-12-18T10:00:00Z' }));
const w = plan([doc('APP-NEW1', ['cover-letter.pdf', 'cv-and-documents.pdf']), doc('APP-OLD1')], rows, '2026-12-18T11:00:00Z').writes;
assert.deepEqual(Object.keys(w[0].json.documents_sha256), ['cover-letter.pdf', 'cv-and-documents.pdf'], 'portal/combined: no e-mail files required');
assert.deepEqual(Object.keys(w[1].json.documents_sha256), ['cover-letter.pdf', 'cv.pdf', 'email.txt', 'email.html'], 'legacy versions unchanged');

// 6. WF13: live Applications check right before Gmail (independent of approval files and draft ledger; fails closed).
const c13 = wf['13'].connections, next = n => (c13[n]?.main || []).map(o => (o || []).map(x => x.node));
assert.deepEqual(next('Anything To Create?'), [['Read Applications Status'], ['Final Summary']]);
assert.deepEqual(next('Read Applications Status'), [['Guard Submitted']]);
assert.deepEqual(next('Still Anything To Create?'), [['Pending Markers'], ['Final Summary']]);
assert.match(code('13', 'Restore Draft Items'), /\$\('Guard Submitted'\)/, 'Gmail gets only guarded drafts');
const upstream = (n, seen = new Set()) => { for (const [a, c] of Object.entries(c13)) if (c.main.flat().some(x => x && x.node === n) && !seen.has(a)) { seen.add(a); upstream(a, seen); } return seen; };
assert.ok(upstream('Create Gmail Draft').has('Guard Submitted'), 'no path to Gmail around the guard');
const rd = wf['13'].nodes.find(n => n.name === 'Read Applications Status');
assert.equal(rd.parameters.method, 'GET'); assert.ok(rd.executeOnce && !rd.continueOnFail && !rd.onError, 'read failure stops the run');
const H = ['Application ID', 'Company', 'Job Title', 'Job URL', 'Application Status', 'Applied Date', 'Submission Confirmation', 'Tracking Status'];
const plannedDrafts = ['APP-SENT0001', 'APP-DATE0001', 'APP-CONF0001', 'APP-TRACK001', 'APP-OPEN0001', 'APP-DEMO0001', 'APP-BLOCK001', 'APP-DUPURL01', 'APP-DUPCT001']
  .map(id => ({ json: { key: id + '-v1', application_id: id, raw: 'x', job: { company: { 'APP-BLOCK001': 'Gesperrt GmbH', 'APP-DUPCT001': 'Alt AG' }[id] || 'Fiktiv ' + id,
    title: id === 'APP-DUPCT001' ? 'Rolle Alt' : 'Rolle', job_url: id === 'APP-DUPURL01' ? 'https://syn.example/old/' : 'https://syn.example/' + id } } }));
const guard = (values, blk = [['Company'], ['gesperrt gmbh ']]) => run(code('13', 'Guard Submitted'), { 'Drafts To Create': plannedDrafts, 'Read Applications Status': J(values === undefined ? {} :
  { valueRanges: [{ range: 'Applications!A1:Z1000', values }, ...(blk ? [{ range: 'Blocklist!A1:Z1000', ...(blk.length ? { values: blk } : {}) }] : [])] }) });
const OLD = ['APP-HIST0001', 'Alt AG', 'Rolle Alt', 'https://syn.example/old', 'Applied'];
const g = guard([H, ['APP-SENT0001', 'A', 'Rolle', '', 'Applied'], ['APP-DATE0001', 'B', 'Rolle', '', 'Ready - awaiting approval', 46000],
  ['APP-CONF0001', 'C', 'Rolle', '', 'Ready - awaiting approval', '', 'Submitted via Portal'], ['APP-TRACK001', 'D', 'Rolle', '', '', '', '', 'Interview'],
  ['APP-OPEN0001', 'E', 'Rolle', '', 'Ready - awaiting approval'], OLD]);
assert.deepEqual(g.map(i => i.json.application_id), ['APP-OPEN0001', 'APP-DEMO0001'], 'submitted, blocklisted and already-applied vacancies blocked; unsent and fictional TEST drafts pass');
assert.deepEqual(Object.fromEntries(g[0].json._guard.blocked.map(b => [b.application_id, b.reason.split(':')[0]])), { 'APP-SENT0001': 'already submitted', 'APP-DATE0001': 'already submitted',
  'APP-CONF0001': 'already submitted', 'APP-TRACK001': 'already submitted', 'APP-BLOCK001': 'company is on the Blocklist', 'APP-DUPURL01': 'same vacancy already submitted as APP-HIST0001',
  'APP-DUPCT001': 'same vacancy already submitted as APP-HIST0001' });
assert.equal(guard([H, ['APP-OPEN0001', 'E', 'Rolle', '', 'Closed']]).filter(i => i.json.application_id === 'APP-OPEN0001').length, 0, 'closed blocked');
// Tracking Status Applied or later alone blocks a draft, also for a newer letter version than the one that was sent.
for (const st of ['Applied', 'Response Received', 'Interview', 'Rejected', 'Offer Received', 'Follow-up Required'])
  assert.deepEqual(run(code('13', 'Guard Submitted'), { 'Drafts To Create': [{ json: { key: 'APP-SENT0001-v9', application_id: 'APP-SENT0001', version: 'v9' } }],
    'Read Applications Status': J({ valueRanges: [{ range: 'Applications!A1:Z1000', values: [H, ['APP-SENT0001', 'A', 'Rolle', '', '', '', '', st]] }, { range: 'Blocklist!A1:Z1000' }] }) })
    .map(i => [i.json.none, (i.json.blocked || []).map(b => b.key)]), [[true, ['APP-SENT0001-v9']]], st + ': no draft');
assert.ok(guard([H], []).some(i => i.json.application_id === 'APP-BLOCK001'), 'empty Blocklist tab blocks nothing');
for (const bad of [undefined, [], [['Application ID', 'Company']]]) assert.throws(() => guard(bad), /could not be verified/, 'fails closed: ' + JSON.stringify(bad));
assert.throws(() => guard([H], null), /Blocklist sheet could not be verified/, 'fails closed without the Blocklist');
const restored = run(code('13', 'Restore Draft Items'), { 'Guard Submitted': g });
assert.ok(restored.every(i => !('_guard' in i.json)) && restored.length === 2);
assert.match(wf['13'].nodes.find(n => n.name === 'Read Applications Status').parameters.url, /values:batchGet\?.*ranges=Applications&ranges=Blocklist$/);
// WF13 daily limit: drafts created or attempted today (REAL ledger entries) count against daily_draft_limit; max_drafts caps one run.
{ const src = code('13', 'Build Drafts'), snip = src.slice(src.indexOf('const dayOf = '), src.indexOf('plan = [], records = [];')) + 'plan = [];';
  const lim = (ledger, c) => ({ ...vm.runInNewContext(`(() => { ${snip}; return { usedToday, max }; })()`, { ledger, cfg: { timezone: "UTC", daily_draft_limit: 20, max_drafts: 20, mode: "REAL", ...c }, Intl, Date }) });
  const now = new Date().toISOString(), old = '2020-01-01T10:00:00Z', e = (k, o) => ({ json: { schema: 'gmail-draft/v1', source: 'REAL', key: k, created_at: now, ...o } });
  assert.deepEqual(lim([], {}), { usedToday: 0, max: 20 });
  assert.deepEqual(lim([e('a'), e('b'), e('c', { created_at: old }), e('t', { source: 'TEST' }), { json: { schema: 'gmail-draft-pending/v1', source: 'REAL', key: 'd', attempted_at: now } },
    { json: { schema: 'gmail-draft-pending/v1', source: 'REAL', key: 'a', attempted_at: now } }], {}), { usedToday: 3, max: 17 }, 'today: a, b, pending d; old and TEST drafts not counted');
  assert.equal(lim(Array.from({ length: 21 }, (_, k) => e('k' + k)), {}).max, 0, 'never negative');
  assert.equal(lim(Array.from({ length: 20 }, (_, k) => e('k' + k)), {}).max, 0, '20 is the daily ceiling');
  assert.equal(lim([e('a')], { max_drafts: 1 }).max, 1); assert.equal(lim([1, 2, 3, 4, 5].map(k => e('k' + k)), { mode: 'TEST', max_drafts: 1 }).max, 1, 'TEST drafts are not limited by real ones');
  assert.equal(cfg('13').daily_draft_limit, 20); assert.equal(cfg('11').auto_policy_daily_limit, 20); assert.equal(cfg('12').max_applications, 20); assert.equal(cfg('13').max_drafts, 1, 'repo keeps the safe TEST value'); }

// 7. WF15 tracking: in-workflow self-tests plus the real-data path (submission, follow-up dates, duplicates, Dashboard statistics).
const tz = cfg('15').timezone, TODAY = Math.round(Date.parse(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()) + 'T00:00:00Z') / 864e5) + 25569;
const AH = ['Application ID', 'Company', 'Job Title', 'Location', 'Job URL', 'Application Status', 'Applied Date', 'Follow-up Date', 'Response Status', 'Interview Date', 'Notes',
  'Tracking Status', 'Delivery Channel', 'Submission Confirmation', 'Last Response Date', 'Tracking Alert', 'Tracking Key'];
const DH = ['Application ID', 'Company', 'Job Title', 'Document Version', 'Delivery Method', 'Recipient Email', 'Application URL', 'Cover Letter Path', 'Validation Status', 'Review Decision', 'Delivery Status'];
const A = (id, o = {}) => AH.map(h => o[h] ?? ({ 'Application ID': id, Company: 'Fiktiv ' + id, 'Job Title': 'Rolle', Location: 'Berlin', 'Job URL': 'https://syn.example/' + id, 'Application Status': 'Ready - awaiting approval' })[h] ?? '');
const track = (apps, docs = [], ledger = []) => run(code('15', 'Build Tracking Plan'), { Configuration: J(cfg('15')),
  'Read Sheets': J({ valueRanges: [{ range: 'Applications!A1:Z9', values: [AH, ...apps] }, { range: "'Document Review'!A1:K9", values: [DH, ...docs] }, { range: "'Review Queue'!A1:A1", values: [['Application ID']] },
    { range: 'Settings!A1:B2', values: [['Setting', 'Value'], ['Follow-up After Days', 7]] }] }),
  'Read Draft Ledger': ledger.map(() => ({ json: {}, binary: { data: {} } })), 'Parse Draft Ledger': ledger.map(d => ({ json: { data: d } })) })[0].json;
const t15 = track([A('APP-TRK00001')]);
assert.deepEqual(t15.self_tests.failed, [], 'WF15 self-tests'); assert.ok(t15.self_tests.total >= 20);
const set = (p, id) => (p.patches.find(x => x.id === id) || { set: {} }).set;
const p15 = track([
  A('APP-TRK00001', { 'Submission Confirmation': 'Submitted via Portal' }),                                    // confirmed today -> Applied, follow-up +7
  A('APP-TRK00002', { 'Application Status': 'Applied', 'Applied Date': TODAY - 10, 'Submission Confirmation': 'Submitted by Email' }), // overdue follow-up
  A('APP-TRK00003', { 'Application Status': 'Applied', 'Applied Date': TODAY - 4, 'Submission Confirmation': 'Submitted by Email', 'Response Status': 'Interview', 'Interview Date': TODAY + 3 }),
  A('APP-TRK00004', { 'Application Status': 'Applied', 'Applied Date': TODAY - 9, 'Submission Confirmation': 'Submitted via Portal', 'Response Status': 'Rejected' }),
  A('APP-TRK00005', { 'Applied Date': TODAY - 1 }),                                                              // date without confirmation: not submitted
  A('APP-TRK00006')],
  [DH.map(h => ({ 'Application ID': 'APP-NEWVAC01', Company: 'Fiktiv APP-TRK00006', 'Job Title': 'Rolle', 'Document Version': 'v1', 'Delivery Method': 'PORTAL_APPLICATION',
    'Application URL': 'https://syn.example/APP-TRK00006/', 'Validation Status': 'VALID', 'Review Decision': 'Approve' })[h] ?? '')]);
assert.deepEqual([set(p15, 'APP-TRK00001')['Application Status'], set(p15, 'APP-TRK00001')['Applied Date'], set(p15, 'APP-TRK00001')['Follow-up Date'], set(p15, 'APP-TRK00001')['Delivery Channel']], ['Applied', TODAY, TODAY + 7, 'PORTAL']);
assert.equal(set(p15, 'APP-TRK00002')['Tracking Status'], 'Follow-up Required'); assert.match(set(p15, 'APP-TRK00002')['Tracking Alert'], /^OVERDUE/);
assert.equal(set(p15, 'APP-TRK00003')['Application Status'], 'Interview'); assert.equal(set(p15, 'APP-TRK00004')['Application Status'], 'Rejected');
assert.match(set(p15, 'APP-TRK00005')['Tracking Alert'], /without Submission Confirmation/); assert.ok(!('Application Status' in set(p15, 'APP-TRK00005')));
assert.deepEqual(p15.conflicts.map(c => c.application_id), ['APP-NEWVAC01'], 'same vacancy (URL) never added twice'); assert.ok(!p15.patches.some(x => x.create));
assert.deepEqual(p15.stats, { 'Total submitted': 4, 'Waiting for response': 2, Interviews: 1, Rejections: 1, Offers: 0, 'Follow-ups due': 1, 'Response rate': 0.5, 'Interview rate': 0.25 }, 'Dashboard statistics');
assert.throws(() => track([A('APP-TRK00001'), A('APP-TRK00001')]), /Duplicate Application IDs/);
assert.throws(() => track([A('APP-TRK00001')], [], [{ schema: 'gmail-draft/v1' }, null]), /unreadable/);
{ // Real drafts of policy-approved jobs are recorded once; queue scores and verified addresses reach unsent records only.
  const XH = [...AH, 'Match Score', 'CV Profile', 'Recruiter Email'], X = (id, o = {}) => XH.map((h, i) => o[h] ?? A(id, o)[i] ?? '');
  const QH = ['Application ID', 'Company', 'Job Title', 'Location', 'Job URL', 'Match Score', 'CV Profile', 'Verified Application Email'];
  const Q = [['APP-TRK00001', 'F', 'R', 'B', 'u', 83, 'email-marketing', 'jobs@fiktiv.example'], ['APP-TRK00002', 'F', 'R', 'B', 'u', 50, 'fullstack', 'x@fiktiv.example'], ['APP-TRK00003', 'F', 'R', 'B', 'u', 40, '', 'new@fiktiv.example'], ['APP-DRAFT001', 'Neu GmbH', 'Dev', 'Köln', 'https://syn.example/n', 91, 'fullstack', 'hr@neu.example']];
  const draft = { schema: 'gmail-draft/v1', source: 'REAL', verified: true, application_id: 'APP-DRAFT001', version: 'v1', to: 'hr@neu.example' };
  const go = (apps, drafts = [draft], docs = [], threads) => run(code('15', 'Build Tracking Plan'), { Configuration: J(cfg('15')), 'Sent Check Items': threads ? drafts.map(json => ({ json })) : J({ none: true }), ...(threads && { 'Get Gmail Thread': threads }),
    'Read Sheets': J({ valueRanges: [{ range: 'Applications!A1:Z9', values: [XH, ...apps] }, { range: "'Document Review'!A1:K9", values: [DH, ...docs] }, { range: "'Review Queue'!A1:H9", values: [QH, ...Q] }, { range: 'Settings!A1:B2', values: [['Setting', 'Value'], ['Follow-up After Days', 7]] }] }),
    'Read Draft Ledger': drafts.map(() => ({ json: {}, binary: { data: {} } })), 'Parse Draft Ledger': drafts.map(d => ({ json: { data: d } })) })[0].json;
  const apps = [X('APP-TRK00001', { 'Match Score': 4.3 }), X('APP-TRK00002', { 'Application Status': 'Applied', 'Applied Date': TODAY - 2, 'Match Score': 3, 'Tracking Status': 'Applied' }), X('APP-TRK00003', { 'Recruiter Email': 'old@fiktiv.example', Notes: 'mine' })];
  const p = go(apps), s1 = set(p, 'APP-TRK00001'), s3 = set(p, 'APP-TRK00003'), n = set(p, 'APP-DRAFT001');
  assert.deepEqual([s1['Match Score'], s1['CV Profile'], s1['Recruiter Email']], [83, 'email-marketing', 'jobs@fiktiv.example']);
  assert.ok(!['Match Score', 'CV Profile', 'Recruiter Email'].some(c => c in set(p, 'APP-TRK00002')), 'submitted record untouched');
  assert.ok(!('Recruiter Email' in s3) && !('Notes' in s3)); assert.match(s3['Tracking Alert'], /differs: new@fiktiv/);
  assert.deepEqual([n.Company, n['Match Score'], n['Recruiter Email'], n['Tracking Status'], n['Delivery Channel'], n['Application Status'], n['Applied Date'] || ''], ['Neu GmbH', 91, 'hr@neu.example', 'Draft Created', 'EMAIL', 'Ready - awaiting approval', '']);
  // v1 drafted, documents regenerated as v2 (still undecided): the draft counts; sent in Gmail -> one Applied row with the sent date.
  const e1 = { ...draft, thread_id: 't1', subject: 'Bewerbung', created_at: new Date(Date.now() - 2 * 864e5).toISOString() }, v2 = DH.map(h => ({ 'Application ID': 'APP-DRAFT001', Company: 'Neu GmbH', 'Job Title': 'Dev', 'Document Version': 'v2',
    'Delivery Method': 'EMAIL_APPLICATION', 'Recipient Email': 'hr@neu.example', 'Validation Status': 'VALID', 'Review Decision': 'Pending' })[h] ?? '');
  const thread = labelIds => [{ json: { id: 't1', messages: [{ labelIds, internalDate: String(Date.now() - 864e5), payload: { headers: [{ name: 'To', value: 'hr@neu.example' }, { name: 'Subject', value: 'Bewerbung' }] } }] } }];
  const sentRun = go(apps, [e1], [v2], thread(['SENT'])), sentNew = sentRun.patches.filter(x => x.create), unsent = set(go(apps, [e1], [v2], thread(['DRAFT'])), 'APP-DRAFT001');
  assert.equal(sentNew.length, 1);
  assert.deepEqual(['Tracking Status', 'Application Status', 'Submission Confirmation', 'Applied Date', 'Delivery Channel'].map(c => sentNew[0].set[c]), ['Applied', 'Applied', 'Submitted by Email', TODAY - 1, 'EMAIL'], 'sent v1 with regenerated v2');
  assert.deepEqual([unsent['Tracking Status'], unsent['Applied Date'] || ''], ['Draft Created', ''], 'unsent draft is never Applied');
  assert.equal(go([...apps.map((a, i) => XH.map((h, k) => set(sentRun, a[0])[h] ?? a[k])), XH.map(h => sentNew[0].set[h] ?? '')], [e1], [v2], thread(['SENT'])).patches.length, 0, 'second run changes nothing');
  // Written once: the next run plans nothing, also when its documents were rejected later; a human Skip or a TEST draft adds nothing.
  const stored = XH.map(h => n[h] ?? ''), rest = apps.map((a, i) => XH.map((h, k) => set(p, a[0])[h] ?? a[k])), rejectedDoc = DH.map(h => ({ 'Application ID': 'APP-DRAFT001', 'Validation Status': 'REJECTED: x', 'Review Decision': 'Pending' })[h] ?? '');
  assert.equal(go([...rest, stored], [draft], [rejectedDoc]).patches.length, 0, 'idempotent');
  assert.ok(!go(apps, [{ ...draft, source: 'TEST' }]).patches.some(x => x.create)); assert.ok(!go(apps, [draft], [rejectedDoc.map(v => v === 'Pending' ? 'Skip' : v)]).patches.some(x => x.create));
}
for (const k of Object.keys(p15.stats)) assert.ok(code('15', 'Layout Plan').includes(`'${k}'`), `Dashboard formula for ${k}`);

// 8. Records exported by WF11 carry fingerprints the Node gate reproduces.
const lib11 = vm.runInNewContext(code('11', 'Build Export Plan').split('// Build Export Plan (Workflow 11)')[0] + '\napprovalFingerprint', { unescape, encodeURIComponent });
const rec = JSON.parse(readFileSync(new URL('../examples/applications/approval-vectors.json', import.meta.url), 'utf8')).approval_fingerprint[0].record;
assert.equal(lib11(rec), nodeApproval(rec));
// 9. n8n-sync (Step 12): production switches belong to live n8n (git keeps safe values, build keeps live values); a node added in
// the repo whose credential does not exist yet is deployed without it; a live node unknown to the repo stops the build.
{
  const dir = mkdtempSync(join(tmpdir(), 'sync-')), SID = '1' + 'A'.repeat(43);
  try {
    const fake = nn => { const w = JSON.parse(JSON.stringify(wf[nn]).replaceAll('SPREADSHEET_ID', SID).replace(/"WORKFLOW_(\d\d)"/g, '"Wf$1xxxxxxxxxxxx"'));
      w.id = 'live' + nn; for (const n of w.nodes) for (const c of Object.values(n.credentials || {})) c.id = 'cred' + c.name.length; return w; };
    for (const nn of WORKFLOWS) {
      const w = fake(nn);
      if (nn === '13') setSwitches('13', w, (k, [, prod]) => prod);
      if (nn === '15') w.nodes = w.nodes.filter(n => n.name !== 'Get Gmail Thread' && n.name !== 'Any Sent Checks?' && n.name !== 'Sent Check Items');
      writeFileSync(join(dir, nn + '.json'), JSON.stringify(w));
    }
    const b13 = fromLive('13', dir), sw = w => Object.fromEntries(w.nodes.find(n => n.name === 'Configuration').parameters.assignments.assignments.map(a => [a.name, a.value]));
    assert.deepEqual([sw(b13).mode, sw(b13).dry_run, sw(b13).max_drafts, sw(b13).automatic_sending], ['REAL', false, 20, false], 'build keeps the live production switches');
    assert.deepEqual([sw(sanitize(b13, '13')).mode, sw(sanitize(b13, '13')).dry_run], ['TEST', true], 'git always gets the safe values');
    assert.ok(JSON.stringify(b13).includes(SID) && b13.id === 'live13');
    const b15 = fromLive('15', dir), gm = b15.nodes.find(n => n.name === 'Get Gmail Thread');
    assert.ok(gm && !gm.credentials, 'new Gmail node without a credential until it is created in n8n');
    assert.equal(b15.nodes.find(n => n.name === 'Read Sheets').credentials.googleSheetsOAuth2Api.id, 'cred21');
    const w11 = fake('11'); w11.nodes.push({ name: 'Live Only', type: 'n8n-nodes-base.noOp', parameters: {}, position: [0, 0] }); writeFileSync(join(dir, '11.json'), JSON.stringify(w11));
    assert.throws(() => fromLive('11', dir), /live nodes not in/);
    for (const [nn, keys] of Object.entries(SWITCHES)) for (const [k, [safe]] of Object.entries(keys)) assert.equal(cfg(nn)[k], safe, `repo WF${nn}.${k} is safe`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// WF07 (Step 12C): Manager titles judged by duties; seniority, leadership, >24 months and language checks unchanged.
{
  const config = cfg('07'), cv = { candidate_facts: { languages: [{ language: 'German', cefr_level: 'C1' }, { language: 'English', cefr_level: 'C1' }] }, review_flags: [] };
  const decide = (title, description, aiLead = false, an = {}) => {
    const nodes = { Configuration: J(config), 'Verify CV & Build Profile': J(cv), 'Detect Duplicates': J({ id: 'J', title, description, potentialDuplicates: [] }) };
    const [rb] = run(code('07', 'Rule-Based Text Analysis'), nodes, J({ jobId: 'J' }));
    const ai = { minimum_experience_years: rb.json.ruleBased.experience.mandatoryMin ?? null, leadership_requirements: aiLead ? [{ mandatory: true }] : [], required_languages: [], seniority_level: null };
    return run(code('07', 'Decision Engine'), nodes, J({ ...rb.json, extracted: ai, analysis: { category: 'Email Marketing', emailMonthsCredited: 24, mandatory: [], ...an } }))[0].json.decision;
  };
  const D = 'Ihre Aufgaben: Versand von E-Mail-Kampagnen und Newslettern. Ihr Profil: mindestens 1 Jahr Berufserfahrung im E-Mail-Marketing.', T = 'E-Mail Marketing Manager (m/w/d)';
  assert.equal(decide(T, D).decision, 'ELIGIBLE'); assert.match(decide(T, D).flags.join(), /individual contributor/);
  assert.equal(decide(T, D + ' Idealerweise erste Führungserfahrung.').decision, 'MANUAL REVIEW');
  assert.equal(decide(T, D + ' Sie haben Personalverantwortung für 3 Mitarbeiter.').decision, 'REJECT');
  assert.equal(decide(T, D, true).decision, 'MANUAL REVIEW');
  assert.equal(decide(T, D.replace('1 Jahr', '3 Jahre')).decision, 'REJECT');
  assert.equal(decide(T, D.replace('mindestens 1 Jahr', 'mehrjährige')).decision, 'MANUAL REVIEW');
  for (const t of ['Teamleitung E-Mail Marketing', 'Team Lead CRM', 'Head of CRM', 'Senior Email Marketing Manager']) assert.equal(decide(t, D).decision, 'REJECT', t);
  assert.equal(decide('Newsletter Specialist', D + ' Englischkenntnisse auf C2-Niveau.').decision, 'ELIGIBLE'); // languages advisory
  assert.equal(decide(T, D + ' Wir blicken auf über 70 Jahre Erfahrung zurück.').decision, 'ELIGIBLE'); // company age is no requirement
  // Step 12D calibration: no stated experience is no gap; mapped language levels vs the profile; only requirement-level AI gaps block.
  const N = 'Ihre Aufgaben: Versand von E-Mail-Kampagnen und Newslettern.';
  assert.equal(decide(T, N).decision, 'ELIGIBLE');
  assert.equal(decide(T, N + ' Sehr gute Deutschkenntnisse.').decision, 'ELIGIBLE'); // C1 vs profile C1
  // Languages are advisory: never a blocker, always a visible warning; the profile level is reported as it is.
  const c2 = decide(T, N + ' Deutsch auf Muttersprachniveau.');
  assert.equal(c2.decision, 'ELIGIBLE'); assert.match(c2.languageWarnings.join(), /^German/); assert.match(c2.flags.join(), /Language \(advisory\)/);
  const gap = decide(T, N + ' Deutschkenntnisse auf C2-Niveau.');
  assert.equal(gap.decision, 'ELIGIBLE'); assert.match(gap.languageWarnings.join(), /German C2 required, profile has C1/);
  const ns = decide(T, N + ' Deutschkenntnisse erforderlich.');
  assert.equal(ns.decision, 'ELIGIBLE'); assert.match(ns.languageWarnings.join(), /German required, level not stated/);
  assert.equal(decide(T, N + ' Sehr gute Deutschkenntnisse.').languageWarnings.length, 0);
  // Other blockers are unchanged next to a language gap.
  assert.equal(decide(T, D.replace('1 Jahr', '3 Jahre') + ' Deutsch auf Muttersprachniveau.').decision, 'REJECT');
  assert.equal(decide('Senior Email Marketing Manager', N + ' Deutsch C2.').decision, 'REJECT');
  assert.equal(decide(T, N + ' Deutsch C2.', false, { mandatory: [{ text: 'Studium Marketing', status: 'education', credit: 0 }] }).decision, 'MANUAL REVIEW');
  assert.equal(decide(T, N, false, { unsupportedFacts: [{ field: 'responsibilities' }], classificationFlags: ['Marked optional by AI but not optional in the posting: X'] }).decision, 'ELIGIBLE');
  assert.equal(decide(T, N, false, { unsupportedFacts: [{ field: 'mandatory_qualifications' }] }).decision, 'MANUAL REVIEW');
  assert.equal(decide(T, N, false, { mandatory: [{ text: 'Studium Marketing', status: 'education', credit: 0 }] }).decision, 'MANUAL REVIEW'); // never invented
  { const n = { Configuration: J(config), 'Verify CV & Build Profile': J(cv), 'Detect Duplicates': J({ id: 'J', title: T, description: N, potentialDuplicates: [] }) };
    const [rb] = run(code('07', 'Rule-Based Text Analysis'), n, J({ jobId: 'J' }));
    assert.equal(run(code('07', 'Decision Engine'), n, J({ ...rb.json, extracted: { minimum_experience_years: 3, leadership_requirements: [], required_languages: [] }, analysis: { mandatory: [] } }))[0].json.decision.decision, 'MANUAL REVIEW', 'AI-only years need a human'); }
}

// WF07 policy: a language gap never lowers the score (advisory); with the switch off the old scoring returns.
{
  const config = cfg('07'), facts = { skills: { tools: [{ name: 'Brevo' }] }, professional_experience: [{ responsibilities: ['Versand von E-Mail-Kampagnen'] }],
    experience: { jobs: [] }, languages: [{ language: 'German', cefr_level: 'B1' }, { language: 'English', cefr_level: 'B1' }] };
  const score = (cfgOver) => run(code('07', 'Job Scoring'), { Configuration: J(cfgOver), 'Verify CV & Build Profile': J({ candidate_facts: facts }),
    'Detect Duplicates': J({ id: 'J', title: 'E-Mail Marketing Manager', description: 'Deutsch C2' }) },
    J({ jobId: 'J', ruleBased: { languages: [{ language: 'German', cefr: 'C2', preferred: false }], experience: { status: 'not_stated' } }, extracted: {}, decision: { decision: 'ELIGIBLE', relevantExperience: { confirmedMonths: 0 } },
      analysis: { mandatory: [], preferred: [], responsibilities: [], relevanceParts: {} } }))[0].json.score;
  assert.equal(score(config).breakdown.languages, 'n/a');
  const off = { ...config, scoring: JSON.stringify({ ...JSON.parse(config.scoring), languages_advisory: false }) };
  assert.equal(score(off).breakdown.languages, '0/10');
}

// WF07 (Step 13): CV profile chosen per call; software role and education judged on verified facts only.
{
  const config = cfg('07');
  const sub = p => ({ Configuration: J(config), 'Sub-workflow Trigger': J({ profile: p, data: { jobs: [] } }) });
  assert.deepEqual(run(code('07', 'Profile File Paths'), sub('fullstack')).map(i => i.json.expectedId), ['personal', 'fullstack']);
  assert.deepEqual(run(code('07', 'Profile File Paths'), { Configuration: J(config) }).map(i => i.json.expectedId), ['personal', 'email-marketing']);
  assert.throws(() => run(code('07', 'Profile File Paths'), sub('../x')), /Invalid active_profile/);
  const prof = (id, status) => ({ meta: { schema: 'cv-profile/v1', profile_id: id, status, source_cv: 'cvs/' + id + '.pdf', cv_sha256: 'a'.repeat(64) } });
  const per = { meta: { schema: 'personal/v1', status: 'approved' } };
  const lv = (p) => run(code('07', 'Load & Validate Profiles'), { ...sub('fullstack'), 'Profile File Paths': [{ json: { expectedId: 'personal' } }, { json: { expectedId: 'fullstack' } }] }, [{ json: { data: per } }, { json: { data: p } }]);
  assert.throws(() => lv(prof('fullstack', 'pending_review')), /not approved: stopped/, 'an unreviewed profile never matches');
  assert.equal(lv(prof('fullstack', 'approved'))[0].json.profileId, 'fullstack');

  const edu = [{ program: 'Vertiefungsstudium in Informatik (Bac+3)', completed: true, fields: ['computer science'] }, { program: 'Fachtechniker für Softwareentwicklung', completed: true, fields: ['software development'] },
    { program: 'Hochschulabschluss in Physik', completed: true, fields: ['physics', 'natural sciences'], zab_evaluation: true }, { program: 'Zone01', completed: false, fields: ['software development'] }];
  const facts = { skills: { backend: ['Go', 'Java', 'Spring Boot', 'REST APIs'].map(name => ({ name })), frontend: ['TypeScript', 'React'].map(name => ({ name })), devops: ['CI/CD', 'C#', 'C++'].map(name => ({ name })) },
    professional_experience: [{ responsibilities: ['Versand von E-Mail-Kampagnen'] }], experience: { jobs: [{ label: 'E-Mail-Marketing', months: 24, domains: ['Email Marketing'], pendingReview: false }] }, languages: [], education: edu };
  const desc = 'Ihre Aufgaben: Entwicklung von REST APIs in Java und Spring Boot. Ihr Profil: Abgeschlossenes Studium der Informatik oder vergleichbare Qualifikation. Erste Erfahrung mit React.';
  const analyze = (pid, mand, d = desc) => run(code('07', 'Analyze Requirements'), { Configuration: J(config), 'Verify CV & Build Profile': J({ profileId: pid, candidate_facts: facts }),
    'Detect Duplicates': J({ id: 'J', title: 'Junior Backend Developer (m/w/d)', description: d }) },
    J({ jobId: 'J', jsonValid: true, ruleBased: { languages: [] }, extracted: { responsibilities: [{ text: 'Entwicklung von REST APIs in Java und Spring Boot', evidence: 'Entwicklung von REST APIs in Java und Spring Boot' }],
      mandatory_qualifications: mand.map(x => ({ text: x, evidence: x })), preferred_qualifications: [], leadership_requirements: [], required_languages: [] } }))[0].json.analysis;
  // A model answer is data, never a pattern: "C++" listed as a language once stopped the whole batch.
  assert.ok(run(code('07', 'Analyze Requirements'), { Configuration: J(config), 'Verify CV & Build Profile': J({ profileId: 'fullstack', candidate_facts: facts }), 'Detect Duplicates': J({ id: 'J', title: 'Dev', description: desc + ' C++ (Grundlagen' }) },
    J({ jobId: 'J', jsonValid: true, ruleBased: { languages: [] }, extracted: { required_languages: ['C++', '(Deutsch', 'C#'], leadership_requirements: [], mandatory_qualifications: [], preferred_qualifications: [], responsibilities: [] } }))[0].json.analysis);
  const a1 = analyze('fullstack', ['Abgeschlossenes Studium der Informatik oder vergleichbare Qualifikation', 'Erste Erfahrung mit React']);
  assert.equal(a1.category, 'Software Development'); assert.equal(a1.emailMonthsCredited, 0, 'two years of e-mail marketing are never software experience');
  assert.deepEqual(a1.mandatory.map(q => [q.status, q.credit]), [['education_met', 1], ['met', 1]]);
  assert.match(a1.mandatory[0].matched, /Informatik/);
  const st = (pid, text) => analyze(pid, [text], desc + ' ' + text).mandatory[0];
  assert.equal(st('fullstack', 'Abgeschlossene Ausbildung zum Fachinformatiker Anwendungsentwicklung').credit, 0.5, 'German credential without "vergleichbar": partial only');
  assert.equal(st('fullstack', 'Abgeschlossenes Masterstudium Informatik').credit, 0, 'Bachelor never meets a Master requirement');
  assert.equal(st('fullstack', 'Abgeschlossene Ausbildung oder Studium').credit, 1, 'generic requirement: a completed qualification exists');
  assert.equal(st('email-marketing', 'Abgeschlossenes Studium im Bereich Marketing').credit, 0, 'no marketing degree is invented');
  assert.equal(st('fullstack', 'Sehr guter Studienabschluss in Informatik').credit, 0.5, 'grades are never assumed');
  const ex = d => run(code('07', 'Rule-Based Text Analysis'), { Configuration: J(config), 'Detect Duplicates': J({ id: 'J', title: 'Junior Go Developer', description: d }) }, J({ jobId: 'J' }))[0].json.ruleBased.experience;
  assert.deepEqual([ex('Erste Berufserfahrung (maximal 2 Jahre) in Go.').status, ex('Erste Berufserfahrung (maximal 2 Jahre) in Go.').mandatoryMin], ['entry_level', 0], 'an upper bound is no minimum');
  assert.equal(ex('Mindestens 2 Jahre Berufserfahrung in Go.').mandatoryMin, 2);
  assert.equal(analyze('email-marketing', ['Erste Erfahrung mit React']).category === 'Software Development', false);
  // Employer self-descriptions and depth of knowledge are no experience requirement; real ones still are, also when unnumbered.
  for (const [d, want] of [['Mit unseren Methoden und fundierter Technologieexpertise unterstützen wir Kunden.', 'not_stated'], ['Module unterstreichen unsere langjährige Erfahrung.', 'not_stated'],
    ['Fundierte Kenntnisse in Docker.', 'not_stated'], ['Gehalt je nach Berufserfahrung.', 'not_stated'], ['Auch ohne Berufserfahrung.', 'not_stated'], ['Mehrjährige Erfahrung mit React.', 'ambiguous'],
    ['Du hast mehrere Jahre Erfahrung in Go.', 'ambiguous'], ['Berufserfahrung in der Entwicklung.', 'ambiguous'], ['Idealerweise mehrjährige Erfahrung.', 'preferred_only'],
    ['Fundierte Erfahrung in der Entwicklung, idealerweise als Full Stack Developer.', 'ambiguous'], ['Mehrjährige Berufserfahrung in der Webentwicklung, sicher im Backend Docker von Vorteil', 'ambiguous'],
    ['Wünschenswert, kein Muss - Fundierte Webdesign-Kenntnisse - Docker', 'not_stated']]) assert.equal(ex(d).status, want, d);
  // No credit for skills the CV does not have, hidden behind another word of the same item.
  assert.ok(st('fullstack', 'REST APIs und Kubernetes sind dir vertraut').credit < 1);
  assert.ok(st('fullstack', 'Gute Kenntnisse in C# und .NET').credit < 1, '.NET is not on the CV');
  for (const t of ['REST APIs und einfache CI/CD-Pipelines sind dir vertraut', 'Kenntnisse in C++', 'Kenntnisse in C#']) assert.equal(st('fullstack', t).credit, 1, t);
  assert.equal(st('email-marketing', 'Kenntnisse in C#').credit, 0, 'fullstack terms stay out of the email-marketing profile');
  assert.equal(st('fullstack', 'Mehrere Projekte mit React in produktiven Webanwendungen').credit, 0.5, 'production use is never assumed from projects');
  assert.equal(st('fullstack', 'Erfahrung mit CI/CD-Pipelines, REST APIs oder Microservices').credit, 1, 'alternatives');
  assert.equal(st('fullstack', 'Interesse an REST APIs und CI/CD').credit, 1, 'interest is no skill requirement');
  assert.equal(st('fullstack', 'Kenntnisse in GitHub Copilot').credit, 0, 'Copilot is not Git');
  assert.equal(st('fullstack', 'Anthropic-API oder MCP-Server produktiv eingesetzt').credit, 0.5, 'an AI API is not just any API');
  // Same minimum scores in every copy; junior titles first inside a score band, fullstack only.
  const mins = [['11', 'Build Export Plan'], ['12', 'Evaluate & Route'], ['14', 'Evaluate & Plan']].map(([w, n]) => code(w, n).match(/POLICY_MIN_SCORE = .*/)[0]);
  assert.deepEqual(new Set(mins), new Set([readFileSync(new URL('./approval-contract.mjs', import.meta.url), 'utf8').match(/POLICY_MIN_SCORE = .*/)[0]]));
  const order = vm.runInNewContext(`const C = { similar_score_band: 5, queue_order: ['Q'], entry_level_titles: { fullstack: '\\\\bjunior' } };\n${fn(code('09', 'Build Review Queues'), 'rank')}\nrank`, {});
  const rk = (company, title, cv_match_score, profile_id = 'fullstack') => ({ company, title, cv_match_score, profile_id, queue: 'Q', discovery_relevance: {} });
  assert.equal(order([rk('A', 'Dev', 79), rk('B', 'Junior Dev', 76), rk('C', 'Dev', 80), rk('D', 'Junior CRM', 75, 'email-marketing')]).Q.map(r => r.company).join(''), 'CBAD');
  // Nothing checkable extracted: low score and a human, never a normalized 100.
  const nodes = { Configuration: J(config), 'Verify CV & Build Profile': J({ profileId: 'fullstack', candidate_facts: facts, review_flags: [] }), 'Detect Duplicates': J({ id: 'J', title: 'Full Stack Developer', description: desc }) };
  const judge = (mand, unsupportedFacts = []) => { const analysis = { ...analyze('fullstack', mand), unsupportedFacts };
    const d = run(code('07', 'Decision Engine'), nodes, J({ jobId: 'J', ruleBased: { languages: [], leadership: [], workAuthorizationOrRelocation: [], experience: ex(desc) }, extracted: { minimum_experience_years: null, leadership_requirements: [], required_languages: [], contract_type: 'Vollzeit' }, analysis }));
    const j = run(code('07', 'Job Scoring'), nodes, d)[0].json; return [j.score.total, j.decision.decision, j.decision.reason]; };
  const none = judge([]); assert.ok(none[0] < 85, String(none)); assert.equal(none[1], 'MANUAL REVIEW'); assert.match(none[2], /No checkable mandatory requirement/);
  const ok = judge(['Erste Erfahrung mit React'], [{ field: 'leadership_requirements', evidence: '' }, { field: 'required_languages', text: 'Deutsch', evidence: '' }]);
  assert.deepEqual(ok.slice(0, 2), [100, 'ELIGIBLE'], ok[2]);
  assert.equal(judge(['Erste Erfahrung mit React'], [{ field: 'leadership_requirements', text: 'Teamleitung', evidence: 'x' }])[1], 'MANUAL REVIEW', 'a stated fact without evidence still blocks');
  // Employer size limit, measured on the attached PDFs (same helper in WF12, WF13, WF14).
  const un = vm.runInNewContext(`const ATT = ['cover-letter.pdf', 'cv.pdf'];\n${code('13', 'Build Drafts').match(/const attachmentsOf = .*/)[0]}\n${fn(code('13', 'Build Drafts'), 'uncovered')}\nuncovered`, {});
  const size = (rule, bytes) => un({ documents: ['cover_letter', 'cv'], rules: [rule] }, null, { 'cover-letter.pdf': { bytes }, 'cv.pdf': { bytes } }).length;
  assert.deepEqual([size('max_size_35000kb', 17.5e6), size('max_size_35000kb', 17.6e6), size('max_size_35000kb', undefined), size('pdf_only', undefined)], [0, 1, 1, 0]);
}

// WF16 Email Verification: every live job with score >= 75, human cells never written, explicit confirmation only.
{
  const H = ['Application ID', 'Company', 'Job Title', 'Score', 'Job URL', 'Manual Email', 'Evidence URL', 'Application Instructions', 'Verification Decision', 'Status', 'Added Date', 'Sent Date'];
  const QH = ['Application ID', 'Company', 'Job Title', 'Job URL', 'CV Profile', 'Match Score', 'Matching Decision', 'Missing Requirements', 'Review Reasons', 'Historical Status', 'Human Decision', 'Preparation Status', 'Verified Application Email', 'Available Channels', 'Verification Status', 'User Notes', 'Official Vacancy URL'];
  const YES = 'Confirmed - email application allowed', U = 'https://syn.example/job', ID = n => 'APP-MAIL000' + n;
  const q = (n, o = {}) => QH.map(h => o[h] ?? ({ 'Application ID': ID(n), Company: 'Fiktiv ' + n, 'Job Title': 'Dev', 'Job URL': U + n, 'CV Profile': 'fullstack', 'Match Score': 80, 'Matching Decision': 'ELIGIBLE', 'Review Reasons': 'ELIGIBLE with score 80\nLanguage warning (advisory, profile levels unchanged): x', 'Human Decision': 'Pending', 'Preparation Status': 'Awaiting human decision' })[h] ?? '');
  const row = (n, mail = '', ev = '', dec = 'Pending', status = '', note = '') => [ID(n), 'Fiktiv ' + n, 'Dev', 80, U + n, mail, ev, note, dec, status, '2026-12-20', ''];
  const go = (tab, queue, { apps = [], prev } = {}) => run(code('16', 'Build Plan'), { 'Read Sheets': J({ valueRanges: [{ range: "'Email Verification'!A1:J9", values: [H, ...tab] }, { range: "'Review Queue'!A1:Z9", values: [QH, ...queue] }, { range: 'Applications!A1:Z9', values: [['Application ID', 'Tracking Status', 'Applied Date'], ...apps] }] }),
    'Parse Previous Confirmations': J(prev ? { data: prev } : { error: 'none' }) })[0].json;
  const status = (p, n) => p.patches.find(x => x.id === ID(n))?.set.Status;
  let p = go([], [q(1), q(2, { 'Match Score': 74 }), q(3, { 'CV Profile': 'email-marketing', 'Match Score': 74 }), q(4, { 'Missing Requirements': 'x' }), q(5, { 'Verified Application Email': 'a@b.de', 'Verification Status': 'VERIFIED (2026-12-19)' }), q(6, { 'Matching Decision': 'MANUAL REVIEW' }), q(7, { 'Preparation Status': 'Stale - x' }), q(8, { 'Historical Status': 'Ready' }),
    q(9, { 'Matching Decision': 'MANUAL REVIEW', 'Match Score': 60, 'Human Decision': 'Approve' })]);
  const want = [1, 4, 5, 6, 8, 9].map(ID); assert.deepEqual(p.patches.map(x => x.id), want, 'score, or approved by the human; never stale'); assert.equal(p.confirmed_key, 'none'); assert.deepEqual(p.open, want);
  assert.match(status(p, 5), /nothing to do/); assert.match(status(p, 4), /^Waiting/);
  assert.equal(go([], [q(1, { 'Human Decision': 'Skip' }), q(2, { 'Human Decision': 'Block Company' }), q(3)], { apps: [[ID(3), 'Applied']] }).patches.length, 0, 'skipped, blocked and applied jobs stay out');
  // A manual-review job whose address was found: prefilled, the human only confirms.
  p = go([], [q(1, { 'Matching Decision': 'MANUAL REVIEW', 'Verified Application Email': 'a@b.de', 'Verification Status': 'VERIFIED (2026-12-19)', 'Official Vacancy URL': U })]);
  assert.deepEqual([p.patches[0].set['Manual Email'], p.patches[0].set['Evidence URL'], p.patches[0].set['Verification Decision'], p.records.length], ['a@b.de', U, 'Pending', 0]); assert.match(status(p, 1), /^E-mail entered/);
  p = go([], [q(1, { 'Human Decision': 'Approve', 'Verified Application Email': 'typed@f.example', 'Verification Status': 'NOT_FOUND' })]); // typed into the queue by hand: kept, not trusted
  assert.deepEqual([p.patches[0].set['Manual Email'], p.patches[0].set['Verification Decision'], p.records.length], ['typed@f.example', 'Pending', 0]);
  // Nothing counts without the explicit decision and complete evidence.
  p = go([row(1, 'jobs@f.example', U), row(2, '', U, YES), row(3, 'jobs@f.example', '', YES), row(4, 'a@f.example, b@f.example', U, YES), row(5, 'noreply@f.example', U, YES), row(6, 'jobs@f.example', U, 'Skip')], [1, 2, 3, 4, 5, 6].map(n => q(n)));
  assert.equal(p.records.length, 0); assert.match(status(p, 1), /choose the Verification Decision/); for (const n of [2, 3, 4, 5]) assert.match(status(p, n), /^Incomplete: /); assert.equal(status(p, 6), 'Skipped by you'); assert.deepEqual(p.skipped, [ID(6)]);
  p = go([row(1, ' jobs@f.example ', U, YES, '', 'max. 5 MB')], [q(1)]);
  const rec = p.records[0]; assert.deepEqual([rec.email, rec.evidence_url, rec.instructions, status(p, 1)], ['jobs@f.example', U, 'max. 5 MB', 'Confirmed - being processed']);
  // Confirmation time stays while the entry is unchanged, a changed address is a new confirmation; old ones expire.
  const prev = { schema: 'manual-verification/v1', records: [{ ...rec, confirmed_at: new Date(Date.now() - 3 * 864e5).toISOString() }] };
  assert.equal(go([row(1, 'jobs@f.example', U, YES, '', 'max. 5 MB')], [q(1)], { prev }).records[0].confirmed_at, prev.records[0].confirmed_at);
  assert.notEqual(go([row(1, 'hr@f.example', U, YES, '', 'max. 5 MB')], [q(1)], { prev }).confirmed_key, go([row(1, 'jobs@f.example', U, YES, '', 'max. 5 MB')], [q(1)], { prev }).confirmed_key);
  p = go([row(1, 'jobs@f.example', U, YES), row(1, 'x@f.example', U, YES), row(2, 'a@f.example', U, YES), row(3)], [q(1), q(2, { 'Matching Decision': 'MANUAL REVIEW' })], { apps: [[ID(3), 'Draft Created']] });
  assert.deepEqual(p.records.map(r => r.application_id), [ID(2)], 'duplicate rows are never confirmed'); assert.equal(status(p, 2), 'Confirmed - being processed'); assert.equal(status(p, 3), 'Draft Created'); assert.ok(!p.open.includes(ID(3)));
  // Workflow 10 reset the approval because the job changed: the same confirmation does not count again.
  p = go([row(1, 'jobs@f.example', U, YES, '', 'max. 5 MB')], [q(1, { 'User Notes': 'ACKNOWLEDGED: x, ' + prev.records[0].confirmed_at })], { prev }); assert.match(status(p, 1), /^Confirm again \(the job changed\)/);
  // Guard: system cells only; a row edited meanwhile is left alone; the second run plans nothing.
  const tab = [H, row(1, 'me@f.example', U)], plan = go(tab.slice(1), [q(1), q(2)]), guard = vals => run(code('16', 'Guard Changes'), { 'Build Plan': J(plan) }, J({ values: vals }))[0].json;
  const g = guard(tab); assert.deepEqual(g.body.data.filter(d => /!J2|!A3|!I3/.test(d.range)).map(d => d.range), ["'Email Verification'!J2", "'Email Verification'!A3", "'Email Verification'!I3"]); assert.ok(!g.body.data.some(d => /![FGH]/.test(d.range)));
  assert.deepEqual(guard([H, row(1, 'other@f.example', U)]).skipped, [ID(1)]);
  const after = structuredClone(tab); for (const d of g.body.data) { const [, c, r] = /!([A-Z])(\d+)$/.exec(d.range); (after[r - 1] ||= Array(12).fill(''))[c.charCodeAt(0) - 65] = d.values[0][0]; }
  const check = v => run(code('16', 'Validate Sync'), { 'Guard Changes': J(g), 'Re-read Before Write': J({ values: tab }) }, J({ values: v }))[0].json.result;
  assert.equal(check(after), 'PASSED'); const bad = structuredClone(after); bad[1][5] = 'changed'; assert.equal(check(bad), 'FAILED'); assert.equal(go(after.slice(1), [q(1), q(2)]).patches.length, 0, 'idempotent');
  const file = run(code('16', 'Confirmation File'), { Configuration: J(cfg('16')), 'Build Plan': J(go([row(1, 'jobs@f.example', U, YES)], [q(1)])) })[0];
  assert.equal(file.json.path, '/files/jobs/manual-verification.json'); assert.equal(JSON.parse(Buffer.from(file.binary.data.data, 'base64')).records.length, 1);
  const setup = sheets => run(code('16', 'Setup Plan'), { Configuration: J(cfg('16')) }, J({ sheets }))[0].json;
  const ev12 = { properties: { title: 'Email Verification', sheetId: 5, gridProperties: { columnCount: 12 } }, conditionalFormats: [{ x: '^(Waiting|Confirm again)' }, { x: '=$L2<>""' }] };
  assert.equal(setup([ev12, { properties: { title: 'Review Queue', sheetId: 3 }, conditionalFormats: [{ x: 'INDIRECT("Applications!A:A")' }] }]).create, false, 'colours and columns are set up once');
  { const old = [{}, {}], t = (title, sheetId) => ({ properties: { title, sheetId }, conditionalFormats: old });
    const { requests } = setup([t('Email Verification', 5), t('Applications', 6), t('Dashboard', 7), t('Review Queue BACKUP 2026-12-18', 8), { properties: { title: 'Settings', sheetId: 9 } }]).body;
    assert.deepEqual(requests.filter(r => r.deleteConditionalFormatRule).map(r => r.deleteConditionalFormatRule.sheetId), [5, 5, 6, 6, 7, 7], 'backup tabs untouched');
    const add = requests.filter(r => r.addConditionalFormatRule).map(r => r.addConditionalFormatRule.rule); assert.deepEqual(add.map(r => r.ranges[0].sheetId), [6, 5, 5]); assert.equal(requests.length, 9);
    const f = r => r.booleanRule.condition.values[0].userEnteredValue, yellow = new RegExp(/"(\^.*)"/.exec(f(add[1]))[1]), sent = new RegExp(/"(\^.*)"/.exec(f(add[0]))[1]);
    for (const s of ['Waiting for your check', 'E-mail entered: x', 'Incomplete: x', 'Confirm again (x)']) assert.ok(yellow.test(s));
    for (const s of ['Confirmed - being processed', 'Draft Created', 'Applied', 'E-mail verified automatically: nothing to do', 'Skipped by you']) assert.ok(!yellow.test(s));
    assert.ok(sent.test('Applied') && sent.test('Interview') && !sent.test('Draft Created')); assert.equal(f(add[2]), '=$L2<>""', 'Email Verification: green once the Sent Date is filled'); }
  { // Existing 10-column tab: two new header cells, its colour rules replaced, Review Queue gets the green "sent" rule; nothing else is deleted.
    const ev = { properties: { title: 'Email Verification', sheetId: 5, gridProperties: { columnCount: 10 } }, conditionalFormats: [{ x: 'Confirm again' }, {}] };
    const { requests } = setup([ev, { properties: { title: 'Review Queue', sheetId: 3 }, conditionalFormats: [{}] }, { properties: { title: 'Applications', sheetId: 6 }, conditionalFormats: [{}] }]).body;
    assert.deepEqual(requests.find(r => r.appendDimension).appendDimension, { sheetId: 5, dimension: 'COLUMNS', length: 2 });
    const hc = requests.find(r => r.updateCells).updateCells; assert.deepEqual([hc.start.columnIndex, hc.rows[0].values.map(v => v.userEnteredValue.stringValue)], [10, ['Added Date', 'Sent Date']]);
    assert.deepEqual(requests.filter(r => r.deleteConditionalFormatRule).map(r => r.deleteConditionalFormatRule.sheetId), [5, 5]);
    const add = requests.filter(r => r.addConditionalFormatRule).map(r => r.addConditionalFormatRule.rule); assert.deepEqual(add.map(r => r.ranges[0].sheetId), [5, 5, 3]);
    assert.match(add[2].booleanRule.condition.values[0].userEnteredValue, /MATCH\("Tracking Status",INDIRECT\("Applications!1:1"\),0\)/); }
  // Added Date on new rows and on old rows without one; Sent Date = Applied Date of a sent application (date serial -> YYYY-MM-DD).
  p = go([[...row(1).slice(0, 10), '', ''], row(2), row(3)], [q(1), q(2), q(3), q(4)], { apps: [[ID(2), 'Applied', 46381], [ID(3), 'Draft Created', '']] });
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date()), set = n => p.patches.find(x => x.id === ID(n))?.set || {};
  assert.deepEqual([set(1)['Added Date'], set(2)['Added Date'], set(4)['Added Date']], [today, undefined, today]); assert.deepEqual([set(2)['Sent Date'], set(3)['Sent Date']], ['2026-12-25', undefined]);
  const made = run(code('16', 'Setup Plan'), { Configuration: J(cfg('16')) }, J({ sheets: [] }))[0].json.body.requests; assert.deepEqual(made.find(r => r.updateCells).updateCells.rows[0].values.map(v => v.userEnteredValue.stringValue), H);
  assert.ok(code('16', 'Build Plan').includes('MIN_SCORE = 75,') && contract.includes("{ default: 75, fullstack: 75 }"), 'same thresholds as the approval contract');

  // WF12/WF14: an approval taken from an Email Verification confirmation (Workflow 10 note) gets its documents approved like a policy job.
  for (const nn of ['12', '14']) {
    const src = code(nn, nn === '12' ? 'Evaluate & Route' : 'Evaluate & Plan'), ok = new Function(/const CONFIRM_VIA.*\n/.exec(src)[0] + fn(src, 'confirmedApproval') + '; return confirmedApproval;')();
    const r = (o = {}) => ({ manual_review: true, manual_review_ack: 'ACKNOWLEDGED: posting and e-mail confirmed by the reviewer in Email Verification, 2026-12-25T15:27:35.218Z', approval: { approved_via: 'review-queue-sheet' }, ...o });
    assert.deepEqual([ok(r()), ok(r({ manual_review_ack: 'ACKNOWLEDGED: read it, fine' })), ok(r({ approval: { approved_via: 'auto-policy/v1' } })), ok(r({ manual_review: false })), ok(null)], [true, false, false, false, false], 'WF' + nn);
  }
  // WF09: the confirmation becomes the verified e-mail route of exactly that vacancy.
  const man = new Function('C', fn(code('09', 'Build Review Queues'), 'manualDelivery') + '; return manualDelivery;')({ verification_max_age_days: 14 }), j = { company: 'Fiktiv 1', title: 'Dev' };
  assert.ok(!/addConditionalFormatRule/.test(code('14', 'Setup Plan') + code('15', 'Layout Plan')));
  const none = { status: 'NOT_FOUND', detail: 'x', channels: [], fact_channels: [], email: null, fact_email: null, attachments: null }, m = { ...rec, confirmed_at: new Date().toISOString() }, d = (a = none, mm = m, jj = j) => man(jj, [ID(1)], [mm], a, Date.now());
  assert.deepEqual([d().status, d().email, d().channels, d().vacancy_url], ['VERIFIED', 'jobs@f.example', ['EMAIL'], U]);
  assert.equal(d().confirmed_at, m.confirmed_at);
  const auto = { ...none, status: 'VERIFIED', detail: '', channels: ['EMAIL'], fact_channels: ['EMAIL'], email: 'x@f.example', fact_email: 'x@f.example' }, sk = man(j, [ID(1)], [{ application_id: ID(1), skip: true }], auto, Date.now());
  assert.deepEqual([sk.channels, sk.email, sk.fact_email, sk.detail], [[], null, null, 'skipped in Email Verification'], 'Skip also stops an automatically verified address');
  assert.equal(d(none, m, { ...j, title: 'Other' }).email, null); assert.equal(man(j, ['APP-OTHER001'], [m], none, Date.now()), none);
  assert.equal(d({ ...none, detail: 'e-mail refused by the employer' }).email, null); assert.equal(d({ ...none, status: 'ALREADY APPLIED' }).email, null);
  assert.deepEqual([d({ ...none, status: 'VERIFIED', fact_email: 'x@f.example', email: 'x@f.example', channels: ['EMAIL'] }).email], [null], 'conflict blocks');
  assert.deepEqual(d(none, { ...m, confirmed_at: new Date(Date.now() - 15 * 864e5).toISOString() }).channels, [], 'expired');
}
console.log(`n8n-workflows tests ok (WF12 ${o12.passed}/${o12.total}, WF13 ${o13.passed}/${o13.total}, WF13 guard, WF14 self-tests, WF15 ${t15.self_tests.passed}/${t15.self_tests.total} + tracking/Dashboard + Gmail sent detection, n8n-sync switches)`);
