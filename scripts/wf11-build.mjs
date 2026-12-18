#!/usr/bin/env node
// Builds the importable Workflow 11 "11 - Approved Applications to Claude Worker" from n8n/workflow-11/*.js, reusing the
// Workflow 09 call, CV hash and Review Queue read nodes (ids, credentials) of the corrected Workflow 10.
//   node scripts/wf11-build.mjs [wf10-corrected.json] [out.json]
// Defaults: local-files/n8n/10 - Human Approval System.corrected.json -> local-files/n8n/11 - Approved Applications to Claude Worker.json
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const N = join(ROOT, 'local-files/n8n');
const [src = join(N, '10 - Human Approval System.corrected.json'), dst = join(N, '11 - Approved Applications to Claude Worker.json')] = process.argv.slice(2);
const w10 = JSON.parse(readFileSync(src, 'utf8'));
const code = f => readFileSync(join(ROOT, 'n8n/workflow-11', f), 'utf8');
const lib = code('contract-lib.js');
const from10 = (name, as, extra = {}) => { const n = w10.nodes.find(x => x.name === name); if (!n) throw new Error(`WF10 node "${name}" not found`);
  const { id, position, ...rest } = structuredClone(n); return { ...rest, ...extra, name: as || name }; };
const nodes = [];
const add = (n, x, y) => nodes.push({ id: randomUUID(), ...n, position: [x, y] });
const codeNode = (name, js, extra = {}) => ({ name, type: 'n8n-nodes-base.code', typeVersion: 2, parameters: { jsCode: js }, ...extra });
const ifNode = (name, expr) => ({ name, type: 'n8n-nodes-base.if', typeVersion: 2.2, parameters: { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
  conditions: [{ id: randomUUID(), leftValue: expr, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' }, options: {} } });
const toFiles = key => `// Turns Guard Export's ${key} into binary items for the Write node. Returns a marker item when there is nothing to write.
const g = $('Guard Export').first().json;
if (!g.${key}.length) return [{ json: { none: true } }];
return g.${key}.map(f => ({ json: { path: f.path }, binary: { data: { data: Buffer.from(f.content, 'utf8').toString('base64'),
  mimeType: f.path.endsWith('.json') ? 'application/json' : 'text/plain', fileName: f.path.split('/').pop() } } }));`;
const write = name => ({ name, type: 'n8n-nodes-base.readWriteFile', typeVersion: 1, parameters: { operation: 'write', fileName: '={{ $json.path }}', dataPropertyName: 'data', options: {} } });
const set = (name, type, value) => ({ id: randomUUID(), name, value, type });

const Y1 = 340, Y2 = 760, X = i => 240 * i;
add({ name: 'Manual Trigger', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, parameters: {} }, X(0), Y1);
add({ name: 'Configuration', type: 'n8n-nodes-base.set', typeVersion: 3.4, parameters: { assignments: { assignments: [
  set('dry_run', 'boolean', true), set('worker_dir', 'string', '/files/worker'), set('revoked_dir', 'string', '/files/queue/revoked'),
  set('max_batch', 'number', 5), set('max_age_days', 'number', 14),
  set('captured_at', 'string', '={{ $now.toUTC().toISO({ suppressMilliseconds: true }) }}')] }, options: {} } }, X(1), Y1);
add(from10('Run Review Queue (Workflow 09)'), X(2), Y1);
add(from10('Read Approved CV', null, { executeOnce: true }), X(3), Y1);
add(from10('Hash CV (SHA-256)'), X(4), Y1);
add(from10('Read Review Queue'), X(5), Y1);
const read = (name, glob) => ({ name, type: 'n8n-nodes-base.readWriteFile', typeVersion: 1, executeOnce: true, alwaysOutputData: true,
  parameters: { fileSelector: "={{ $('Configuration').first().json.worker_dir }}/" + glob, options: {} } });
const parse = name => ({ name, type: 'n8n-nodes-base.extractFromFile', typeVersion: 1, alwaysOutputData: true, onError: 'continueRegularOutput', parameters: { operation: 'fromJson', options: {} } });
add(read('Read Claimed Batches', '{processing,completed}/*.json'), X(6), Y1);
add(parse('Parse Claimed Batches'), X(7), Y1);
add(read('Read Inbox Batches', 'inbox/*.json'), X(8), Y1);
add(parse('Parse Inbox Batches'), X(9), Y1);
add(read('Read Ready Markers', 'inbox/*.ready'), X(10), Y1);
add(codeNode('Build Export Plan', lib + '\n' + code('build-export-plan.js')), X(11), Y1);
add(from10('Read Review Queue', 'Re-read Review Queue', { executeOnce: true, alwaysOutputData: true }), X(0), Y2);
add(codeNode('Guard Export', lib + '\n' + code('guard-export.js')), X(1), Y2);
add(ifNode('Dry Run?', "={{ $('Configuration').first().json.dry_run !== false }}"), X(2), Y2);
add(codeNode('Stage 1 Files', toFiles('files1')), X(3), Y2);
add(ifNode('Anything To Write?', '={{ $json.none !== true }}'), X(4), Y2);
add(write('Write Revocations & Batches'), X(5), Y2);
add(codeNode('Stage 2 Ready Markers', toFiles('files2'), { executeOnce: true }), X(6), Y2);
add(ifNode('Any Markers?', '={{ $json.none !== true }}'), X(7), Y2);
add(write('Write Ready Markers'), X(8), Y2);
add(codeNode('Final Summary', code('final-summary.js')), X(9), Y2);

const note = (title, content, x, y, width, height, color) => add({ name: title, type: 'n8n-nodes-base.stickyNote', typeVersion: 1, parameters: { content, width, height, color } }, x, y);
note('Note - Overview', `## 11 - Approved Applications to Claude Worker
Exports human-approved Review Queue rows to the local Claude Worker inbox (approval contract v2, docs/approval-contract.md).
- Manual trigger only. **dry_run = true** by default: nothing is written until it is set to false in Configuration.
- Never approves, never sends, no Gmail, no Sheets writes. Approve = prepare documents only.
- The worker still decides generation (REAL_GENERATION_ENABLED) and re-checks every record.`, -60, -40, 1100, 220, 5);
note('Note - Fresh Inputs', '### 1. Fresh inputs\nWorkflow 09 (matching), CV hash, Review Queue (read only), export ledger: claimed batches + inbox batches with a .ready marker. Time is captured before the sheet read.', -60, 200, 2580, 320, 4);
note('Note - Contract', '### 2. Contract checks\nRecompute review + approval fingerprints, ACK (not stale), 14-day expiry, job data, duplicates. Revocations for exported approvals that are no longer valid.', 2580, 200, 260, 320, 6);
note('Note - Recheck', '### 3. Recheck before export\nRe-read the sheet; drop approvals changed meanwhile; batches of max 5.', -60, 620, 460, 320, 6);
note('Note - Write', '### 4. Write (only when dry_run = false)\nStage 1: revocations + batch .json. Stage 2 (last): .ready = sha256 of each batch file.', 420, 620, 1720, 320, 3);
note('Note - Summary', '### 5. Final Summary\nWhat was (or would be) exported, revoked, skipped and why. No job text.', 2140, 620, 300, 320, 7);

const c = {}, link = (a, b, out = 0) => { (c[a] ??= { main: [] }).main[out] ??= []; c[a].main[out].push({ node: b, type: 'main', index: 0 }); };
['Manual Trigger', 'Configuration', 'Run Review Queue (Workflow 09)', 'Read Approved CV', 'Hash CV (SHA-256)', 'Read Review Queue', 'Read Claimed Batches',
  'Parse Claimed Batches', 'Read Inbox Batches', 'Parse Inbox Batches', 'Read Ready Markers', 'Build Export Plan', 'Re-read Review Queue', 'Guard Export', 'Dry Run?'].reduce((a, b) => (link(a, b), b));
link('Dry Run?', 'Final Summary', 0); link('Dry Run?', 'Stage 1 Files', 1);
link('Stage 1 Files', 'Anything To Write?'); link('Anything To Write?', 'Write Revocations & Batches', 0); link('Anything To Write?', 'Final Summary', 1);
link('Write Revocations & Batches', 'Stage 2 Ready Markers'); link('Stage 2 Ready Markers', 'Any Markers?');
link('Any Markers?', 'Write Ready Markers', 0); link('Any Markers?', 'Final Summary', 1); link('Write Ready Markers', 'Final Summary');

const wf = { name: '11 - Approved Applications to Claude Worker', nodes, connections: c, pinData: {}, active: false, settings: { executionOrder: 'v1' }, tags: [] };
mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
writeFileSync(dst, JSON.stringify(wf, null, 2) + '\n', { mode: 0o600 });
console.log(dst);
