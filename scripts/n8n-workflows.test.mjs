#!/usr/bin/env node
// Offline checks of Workflows 09-14 built from the repository sources (n8n/workflow-NN: sanitized skeleton + Code nodes).
// Static safety checks, shared-helper copies, and the in-workflow synthetic self-tests of WF12-WF14 run in a VM.
// Fictional data only; no n8n, Gmail or Sheets. WF09 -> WF10 -> WF11 -> worker end to end: scripts/wf11.test.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { skeleton, WORKFLOWS } from './n8n-sync.mjs';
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
for (const name of ['sha256', 'clean', 'reviewFingerprint', 'approvalFingerprint', 'uncovered', 'channelMethod', 'resolveDelivery']) {
  const copies = files.filter(([, s]) => s.includes(`function ${name}(`));
  assert.ok(copies.length, name);
  for (const [where, s] of copies) assert.equal(fn(s, name), fn(copies[0][1], name), `${name} differs in ${where}`);
}
// WF14 validates with WF12's decide() (incl. the Document Review row check in its cross-check): the copies must not drift.
const seg = s => s.slice(s.indexOf('const REQUIRED = '), s.indexOf('\nfunction run('));
assert.equal(seg(code('14', 'Evaluate & Plan')), seg(code('12', 'Evaluate & Route')), 'WF14 decide() copy differs from WF12');
const contract = readFileSync(new URL('./approval-contract.mjs', import.meta.url), 'utf8');
for (const name of ['clean', 'reviewFingerprint', 'approvalFingerprint']) assert.equal(fn(files.find(([, s]) => s.includes(`function ${name}(`))[1], name), fn(contract, name).replace(/^export /, ''), name);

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

// 6. Records exported by WF11 carry fingerprints the Node gate reproduces.
const lib11 = vm.runInNewContext(code('11', 'Build Export Plan').split('// Build Export Plan (Workflow 11)')[0] + '\napprovalFingerprint', { unescape, encodeURIComponent });
const rec = JSON.parse(readFileSync(new URL('../examples/applications/approval-vectors.json', import.meta.url), 'utf8')).approval_fingerprint[0].record;
assert.equal(lib11(rec), nodeApproval(rec));
console.log(`n8n-workflows tests ok (WF12 ${o12.passed}/${o12.total}, WF13 ${o13.passed}/${o13.total}, WF14 self-tests passed)`);
