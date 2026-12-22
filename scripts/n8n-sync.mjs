#!/usr/bin/env node
// Workflows 07, 09-16: live n8n exports <-> repository sources. Never talks to n8n; never edits an export.
//
//   node scripts/n8n-sync.mjs extract [LIVE_DIR]          live exports -> n8n/workflow-NN/<code-node>.js + sanitized workflow.json
//   node scripts/n8n-sync.mjs build   [LIVE_DIR] [OUT]    live export + repo code -> importable JSON (private, 0600)
//   node scripts/n8n-sync.mjs build --skeleton OUT        sanitized skeleton + repo code -> JSON without credentials (tests)
//
// LIVE_DIR: raw exports named 07.json, 09.json ... 16.json (default: newest local-files/n8n/live-*). Export them with
//   docker exec ai-job-agent-n8n n8n export:workflow --all --separate --pretty --output=/files/n8n/live-<date>/
// OUT default: local-files/n8n/import/. Sanitized = no credential ids, no spreadsheet id, no instance/version metadata.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const WORKFLOWS = ['07', '09', '10', '11', '12', '13', '14', '15', '16'];
export const slug = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const src = nn => join(ROOT, 'n8n', `workflow-${nn}`);
const KEEP = ['name', 'nodes', 'connections', 'settings', 'active'];
const SHEET_ID = /\b1[A-Za-z0-9_-]{40,}\b/g; // Google spreadsheet ids
const NAMES = { JVslwzNCIkWy9XWj: '09', SujOTptDHCnZFSPr: '07', TlqpqrYAau3iZRZe: '08' }; // sub-workflow ids -> workflow number

// Production switches (Step 12). Owned by live n8n: git always holds SAFE, build keeps the live value, scripts/automation.mjs flips them.
export const SWITCHES = {
  '11': { dry_run: [true, false], auto_policy_enabled: [false, true] },
  '12': { dry_run: [true, false], auto_policy_enabled: [false, true] },
  '13': { mode: ['TEST', 'REAL'], dry_run: [true, false], max_drafts: [1, 20], auto_policy_enabled: [false, true] },
  '14': { approval_files_enabled: [false, true], auto_policy_enabled: [false, true] },
  '15': { dry_run: [true, false], gmail_sent_detection: [false, true] },
};
const settings = wf => ((wf.nodes.find(n => n.name === 'Configuration') || {}).parameters?.assignments?.assignments) || [];
export function setSwitches(nn, wf, pick) { // pick(key, [safe, prod], current) -> value
  for (const a of settings(wf)) if (SWITCHES[nn]?.[a.name]) a.value = pick(a.name, SWITCHES[nn][a.name], a.value);
  return wf;
}

export function latestLive() {
  const base = join(ROOT, 'local-files/n8n');
  const dirs = existsSync(base) ? readdirSync(base).filter(d => /^live-/.test(d) && statSync(join(base, d)).isDirectory()).sort() : [];
  return dirs.length ? join(base, dirs.at(-1)) : null;
}
const readJson = p => JSON.parse(readFileSync(p, 'utf8'));

export function sanitize(wf, nn) {
  const out = Object.fromEntries(KEEP.map(k => [k, structuredClone(wf[k])]));
  if (nn) setSwitches(nn, out, (k, [safe]) => safe);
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
    writeFileSync(join(dir, 'workflow.json'), JSON.stringify(sanitize(wf, nn), null, 2) + '\n');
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

// Import file = live export (ids, settings, metadata) + the skeleton in git for nodes, connections and code. Values removed by
// sanitize() come back from the live export: credential ids (by type + name), the spreadsheet id, sub-workflow ids, webhook ids.
// So a node added in the repo (e.g. a new Sheets read) is deployable, and a live node the repo does not know stops the build.
export function fromLive(nn, live) {
  const base = readJson(join(live, `${nn}.json`)), sk = skeleton(nn);
  const unknown = base.nodes.filter(n => !sk.nodes.some(s => s.name === n.name)).map(n => n.name);
  if (unknown.length) throw new Error(`${nn}: live nodes not in n8n/workflow-${nn}/workflow.json (${unknown.join(', ')}); run extract first`);
  const raw = readdirSync(live).filter(f => f.endsWith('.json')).map(f => readFileSync(join(live, f), 'utf8')).join('\n');
  const sheetIds = [...new Set(raw.match(SHEET_ID) || [])], creds = new Map(), ids = Object.fromEntries(Object.entries(NAMES).map(([id, n]) => [n, id]));
  for (const f of readdirSync(live).filter(f => f.endsWith('.json'))) for (const n of readJson(join(live, f)).nodes)
    for (const [t, c] of Object.entries(n.credentials || {})) creds.set(`${t}|${c.name}`, c.id);
  const liveBy = new Map(base.nodes.map(n => [n.name, n]));
  const nodes = sk.nodes.map(s => {
    let txt = JSON.stringify(s);
    if (txt.includes('SPREADSHEET_ID')) { if (sheetIds.length !== 1) throw new Error(`${nn}: expected one spreadsheet id in the live export`); txt = txt.replaceAll('SPREADSHEET_ID', sheetIds[0]); }
    txt = txt.replace(/"WORKFLOW_(\d\d)"/g, (m, w) => { if (!ids[w]) throw new Error(`${nn}: unknown sub-workflow ${w}`); return `"${ids[w]}"`; });
    const n = JSON.parse(txt), l = liveBy.get(s.name);
    if (n.credentials) n.credentials = Object.fromEntries(Object.entries(n.credentials).map(([t, c]) => {
      const id = creds.get(`${t}|${c.name}`);
      if (!id && l) throw new Error(`${nn}: no live credential ${t} "${c.name}"`);
      return id ? [t, { id, name: c.name }] : null; }).filter(Boolean)); // a new node whose credential does not exist yet: select it in n8n
    if (n.credentials && !Object.keys(n.credentials).length) delete n.credentials;
    if (l && l.webhookId) n.webhookId = l.webhookId;
    return n;
  });
  const was = Object.fromEntries(settings(base).map(a => [a.name, a.value]));
  return setSwitches(nn, { ...base, nodes, connections: sk.connections }, (k, sw, cur) => (k in was ? was[k] : cur));
}

export function build(live = latestLive(), out = join(ROOT, 'local-files/n8n/import'), { useSkeleton = false } = {}) {
  if (!useSkeleton && !live) throw new Error('no live export directory');
  mkdirSync(out, { recursive: true, mode: 0o700 });
  return WORKFLOWS.map(nn => {
    const p = join(out, `${nn}.json`);
    writeFileSync(p, JSON.stringify(useSkeleton ? skeleton(nn) : fromLive(nn, live), null, 2) + '\n', { mode: 0o600 });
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
