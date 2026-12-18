#!/usr/bin/env node
// Writes a corrected offline copy of an exported Workflow 09: review records also carry the discovery fields that
// approval contract v2 binds (job_id, application_email, description, description_complete). Matching, filtering and
// queue rules are untouched. Never modifies the export.
//   node scripts/wf09-patch.mjs "<export.json>" [out.json]   default out: local-files/n8n/<name>.corrected.json (git-ignored)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [src, dst = join(ROOT, 'local-files/n8n', basename(src || '').replace(/\.json$/, '.corrected.json'))] = process.argv.slice(2);
if (!src || resolve(src) === resolve(dst)) { console.error('usage: wf09-patch.mjs <export.json> [out.json] (out must differ)'); process.exit(2); }
const wf = JSON.parse(readFileSync(src, 'utf8'));
const patchBuild = code => {
  const anchor = 'company: j.company || null, title: j.title || null, location: j.location || null, job_url: j.job_url || null, application_method: j.application_method || null,';
  if (code.split(anchor).length !== 2) throw new Error('Build Review Queues: record anchor not found exactly once');
  return code.replace(anchor, 'job_id: j.job_id || null, ' + anchor +
    '\n      application_email: j.application_email || null, description: j.description ?? null, description_complete: j.description_complete === true,');
};
const n = wf.nodes.find(x => x.name === 'Build Review Queues');
if (!n) throw new Error('node "Build Review Queues" not found');
n.parameters.jsCode = patchBuild(n.parameters.jsCode);
mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
writeFileSync(dst, JSON.stringify(wf, null, 2) + '\n', { mode: 0o600 });
console.log(dst);
