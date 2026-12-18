#!/usr/bin/env node
// Writes a corrected offline copy of an exported Workflow 10 (approval contract v2). Never modifies the export.
//   node scripts/wf10-patch.mjs "<export.json>" [out.json]   default out: local-files/n8n/<name>.corrected.json (git-ignored)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [src, dst = join(ROOT, 'local-files/n8n', basename(src || '').replace(/\.json$/, '.corrected.json'))] = process.argv.slice(2);
if (!src || resolve(src) === resolve(dst)) { console.error('usage: wf10-patch.mjs <export.json> [out.json] (out must differ)'); process.exit(2); }
const wf = JSON.parse(readFileSync(src, 'utf8'));
const code = f => readFileSync(join(ROOT, 'n8n/workflow-10', f), 'utf8');
const node = name => wf.nodes.find(n => n.name === name) || (() => { throw new Error(`node "${name}" not found`); })();
node('Build Sync Plan').parameters.jsCode = code('build-sync-plan.js');
node('Validate Sync').parameters.jsCode = code('validate-sync.js');
// Build Sync Plan -> Re-read Before Write (same sheet read) -> Guard Resets -> Split Rows
if (wf.nodes.some(n => n.name === 'Guard Resets')) throw new Error('already patched: start from the original export');
const read = node('Read Review Queue'), [x, y] = node('Build Sync Plan').position;
wf.nodes.push({ ...structuredClone(read), id: randomUUID(), name: 'Re-read Before Write', position: [x, y + 220], executeOnce: true, alwaysOutputData: true },
  { id: randomUUID(), name: 'Guard Resets', type: 'n8n-nodes-base.code', typeVersion: 2, position: [x + 220, y + 220], parameters: { jsCode: code('guard-resets.js') } });
const to = name => ({ main: [[{ node: name, type: 'main', index: 0 }]] });
Object.assign(wf.connections, { 'Build Sync Plan': to('Re-read Before Write'), 'Re-read Before Write': to('Guard Resets'), 'Guard Resets': to('Split Rows') });
node('Sticky Note').parameters.content = `## 10 - Human Approval System (approval contract v2)
Syncs reviewable jobs from workflow 09 into the Review Queue sheet.
- Key: Application ID (upsert, no duplicates). Existing rows never get Human Decision or User Notes rewritten,
  except an Approve reset to Pending after a material change; Guard Resets drops the reset if the decision changed meanwhile.
- New rows start as Pending. Nothing is ever auto-approved.
- Approve = prepare documents only. Never sends.
- Manual-review approvals need User Notes starting with "ACKNOWLEDGED: <reason>".
- Decision Date (UTC ISO) = first sync that saw the complete approval; cleared otherwise. Expires after 14 days.
- Material change (review fingerprint fp2) resets Approve to Pending, clears Decision Date and keeps an AUDIT| row.
  Skip and Block Company are kept. An ACKNOWLEDGED note from before the change must be rewritten.
- Stale/Unavailable/AUDIT| rows are never exportable.
- Block Company needs separate confirmation; no Blocklist writes here.
- Job text is untrusted: written RAW into plain-text columns (no formulas).`;
mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
writeFileSync(dst, JSON.stringify(wf, null, 2) + '\n', { mode: 0o600 });
console.log(dst);
