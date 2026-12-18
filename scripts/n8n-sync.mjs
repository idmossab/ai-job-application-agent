#!/usr/bin/env node
// Workflows 09-14: live n8n exports <-> repository sources. Never talks to n8n; never edits an export.
//
//   node scripts/n8n-sync.mjs extract [LIVE_DIR]          live exports -> n8n/workflow-NN/<code-node>.js + sanitized workflow.json
//   node scripts/n8n-sync.mjs build   [LIVE_DIR] [OUT]    live export + repo code -> importable JSON (private, 0600)
//   node scripts/n8n-sync.mjs build --skeleton OUT        sanitized skeleton + repo code -> JSON without credentials (tests)
//
// LIVE_DIR: raw exports named 09.json ... 14.json (default: newest local-files/n8n/live-*). Export them with
//   docker exec ai-job-agent-n8n n8n export:workflow --all --separate --pretty --output=/files/n8n/live-<date>/
// OUT default: local-files/n8n/import/. Sanitized = no credential ids, no spreadsheet id, no instance/version metadata.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const WORKFLOWS = ['09', '10', '11', '12', '13', '14'];
export const slug = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const src = nn => join(ROOT, 'n8n', `workflow-${nn}`);
const KEEP = ['name', 'nodes', 'connections', 'settings', 'active'];
const SHEET_ID = /\b1[A-Za-z0-9_-]{40,}\b/g; // Google spreadsheet ids
const NAMES = { JVslwzNCIkWy9XWj: '09', SujOTptDHCnZFSPr: '07', TlqpqrYAau3iZRZe: '08' }; // sub-workflow ids -> workflow number

export function latestLive() {
  const base = join(ROOT, 'local-files/n8n');
  const dirs = existsSync(base) ? readdirSync(base).filter(d => /^live-/.test(d) && statSync(join(base, d)).isDirectory()).sort() : [];
  return dirs.length ? join(base, dirs.at(-1)) : null;
}
const readJson = p => JSON.parse(readFileSync(p, 'utf8'));

export function sanitize(wf) {
  const out = Object.fromEntries(KEEP.map(k => [k, structuredClone(wf[k])]));
  out.active = false;
  for (const n of out.nodes) {
    delete n.webhookId;
    if (n.credentials) n.credentials = Object.fromEntries(Object.entries(n.credentials).map(([t, c]) => [t, { name: c.name }]));
    if (n.parameters.jsCode !== undefined) n.parameters.jsCode = `@file:${slug(n.name)}.js`;
  }
  return JSON.parse(JSON.stringify(out).replace(SHEET_ID, 'SPREADSHEET_ID')
    .replace(/"value":"([A-Za-z0-9]{16})","mode":"id"/g, (m, id) => (NAMES[id] ? `"value":"WORKFLOW_${NAMES[id]}","mode":"id"` : m)));
}

export function extract(live = latestLive()) {
  if (!live) throw new Error('no live export directory');
  for (const nn of WORKFLOWS) {
    const wf = readJson(join(live, `${nn}.json`)), dir = src(nn);
    mkdirSync(dir, { recursive: true });
    const names = new Set();
    for (const n of wf.nodes.filter(n => n.parameters.jsCode !== undefined)) {
      const f = `${slug(n.name)}.js`;
      if (names.has(f)) throw new Error(`${nn}: two Code nodes map to ${f}`);
      names.add(f);
      writeFileSync(join(dir, f), n.parameters.jsCode);
    }
    const stale = readdirSync(dir).filter(f => f.endsWith('.js') && !names.has(f));
    if (stale.length) console.log(`workflow-${nn}: not a Code node any more, delete by hand: ${stale.join(', ')}`);
    writeFileSync(join(dir, 'workflow.json'), JSON.stringify(sanitize(wf), null, 2) + '\n');
  }
}

// Code-node source from the repo replaces jsCode; everything else comes from the base workflow.
export function withCode(nn, base) {
  const wf = structuredClone(base);
  for (const n of wf.nodes.filter(n => n.parameters.jsCode !== undefined)) {
    const p = join(src(nn), `${slug(n.name)}.js`);
    if (!existsSync(p)) throw new Error(`${nn}: no source for Code node "${n.name}" (${p})`);
    n.parameters.jsCode = readFileSync(p, 'utf8');
  }
  return wf;
}
export const skeleton = nn => withCode(nn, readJson(join(src(nn), 'workflow.json')));

export function build(live = latestLive(), out = join(ROOT, 'local-files/n8n/import'), { useSkeleton = false } = {}) {
  if (!useSkeleton && !live) throw new Error('no live export directory');
  mkdirSync(out, { recursive: true, mode: 0o700 });
  return WORKFLOWS.map(nn => {
    const wf = useSkeleton ? skeleton(nn) : withCode(nn, readJson(join(live, `${nn}.json`)));
    const sk = readJson(join(src(nn), 'workflow.json'));
    // Structure must match the sanitized skeleton in git: only code changes are carried.
    if (!useSkeleton && JSON.stringify(wf.nodes.map(n => n.name)) !== JSON.stringify(readJson(join(src(nn), 'workflow.json')).nodes.map(n => n.name)))
      throw new Error(`${nn}: live nodes differ from n8n/workflow-${nn}/workflow.json; run extract first`);
    const p = join(out, `${nn}.json`);
    writeFileSync(p, JSON.stringify(wf, null, 2) + '\n', { mode: 0o600 });
    return p;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, ...a] = process.argv.slice(2);
  try {
    if (cmd === 'extract') extract(a[0] ? resolve(a[0]) : undefined);
    else if (cmd === 'build' && a[0] === '--skeleton' && a[1]) console.log(build(null, resolve(a[1]), { useSkeleton: true }).join('\n'));
    else if (cmd === 'build') console.log(build(a[0] ? resolve(a[0]) : undefined, a[1] ? resolve(a[1]) : undefined).join('\n'));
    else { console.error('usage: n8n-sync.mjs extract [LIVE_DIR] | build [LIVE_DIR] [OUT] | build --skeleton OUT'); process.exitCode = 2; }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
