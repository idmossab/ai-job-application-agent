#!/usr/bin/env node
// Production switch for the daily automation (Step 12). The only way the repo flips n8n settings; everything else stays as deployed.
//
//   node scripts/automation.mjs status                  local config + the switches in live n8n (read-only export)
//   node scripts/automation.mjs enable --confirm        preflight, backup export, WF11-WF15 to production values, local config on
//   node scripts/automation.mjs disable                 WF11-WF15 back to safe values, local config off (no confirmation needed)
//
// Production values (scripts/n8n-sync.mjs SWITCHES): WF11/WF12 dry_run=false + auto_policy_enabled; WF13 mode=REAL, dry_run=false,
// max_drafts=20 (daily_draft_limit=20, WF11 auto_policy_daily_limit=20, WF12 max_applications=20; ceilings, never quotas) + auto_policy_enabled; WF14 approval_files_enabled + auto_policy_enabled; WF15 dry_run=false +
// gmail_sent_detection. automatic_sending stays false everywhere (the workflows stop otherwise). Workflows stay inactive/unpublished:
// the systemd timer runs them through the n8n CLI. Exception: the internal sub-workflows WF07/08/09 (manual + sub-workflow
// triggers only) must be published, or the CLI refuses to call them (n8n 3.x); preflight checks it.
import { readFileSync, writeFileSync, readdirSync, renameSync, unlinkSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { build, setSwitches, SWITCHES } from './n8n-sync.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LF = process.env.LOCAL_FILES || join(ROOT, 'local-files'), CONTAINER = 'ai-job-agent-n8n';
const CONFIG = join(LF, 'automation', 'config.json');
export const SUBWORKFLOWS = ['07', '08', '09']; // called by id (WF09 <- WF10/WF11; WF07, WF08 <- WF09): the only published workflows
const readJson = p => JSON.parse(readFileSync(p, 'utf8'));
const dockerN8n = (...a) => execFileSync('docker', ['exec', CONTAINER, 'sh', '-c', `umask 077; n8n ${a.join(' ')}`], { encoding: 'utf8' });
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);

// Raw export of WF07-WF16 (also the backup before any change), files renamed to NN.json.
function exportLive(tag) {
  const name = `live-${stamp()}-${tag}`, dir = join(LF, 'n8n', name);
  dockerN8n('export:workflow', '--all', '--separate', '--pretty', `--output=/files/n8n/${name}/`);
  for (const f of readdirSync(dir)) {
    const m = /^(0[7-9]|1[0-6]) - /.exec(readJson(join(dir, f)).name || '');
    if (m) renameSync(join(dir, f), join(dir, `${m[1]}.json`)); else unlinkSync(join(dir, f));
  }
  return dir;
}
const switchesOf = wf => Object.fromEntries(((wf.nodes.find(n => n.name === 'Configuration') || {}).parameters.assignments.assignments)
  .filter(a => /dry_run|auto_policy|mode|max_drafts|approval_files|gmail_sent|automatic_sending/.test(a.name)).map(a => [a.name, a.value]));

export function preflight(dir) {
  const why = [], wf15 = readJson(join(dir, '15.json')), gm = wf15.nodes.find(n => n.name === 'Get Gmail Thread');
  if (!gm || !gm.credentials?.googleOAuth2Api?.id) why.push('WF15 "Get Gmail Thread" has no credential: create "Gmail metadata (read-only)" (scope gmail.metadata) and select it');
  if (spawnSync('hunspell', ['-d', 'de_DE', '-l'], { input: 'Bewerbung', encoding: 'utf8' }).status !== 0) why.push('German spelling dictionary missing: sudo pacman -S hunspell-de');
  if (!existsSync(join(process.env.HOME, '.local/bin/claude'))) why.push('Claude Code CLI not found at ~/.local/bin/claude');
  for (const nn of ['11', '12', '13', '14', '15']) if (!existsSync(join(dir, `${nn}.json`))) why.push(`WF${nn} not in the export`);
  // Step 12D: the CLI only runs sub-workflows that are published, and runs their PUBLISHED version: after an import, publish again.
  for (const nn of SUBWORKFLOWS) {
    const p = join(dir, `${nn}.json`), w = existsSync(p) ? readJson(p) : null;
    if (!w) why.push(`WF${nn} not in the export`);
    else if (!w.activeVersionId || w.activeVersionId !== w.versionId) why.push(`WF${nn} sub-workflow not published at its current version: docker exec ${CONTAINER} n8n publish:workflow --id=${w.id}`);
    else if (w.nodes.some(n => /Trigger$/i.test(n.type) && !/manualTrigger|executeWorkflowTrigger/.test(n.type))) why.push(`WF${nn} has a non-manual trigger: must not be published`);
  }
  return why;
}

function apply(on) {
  const live = exportLive(on ? 'pre-enable' : 'pre-disable');
  if (on) { const why = preflight(live); if (why.length) throw new Error('not enabled:\n- ' + why.join('\n- ')); }
  const out = join(LF, 'n8n', 'import');
  build(live, out);
  for (const nn of Object.keys(SWITCHES)) {
    const p = join(out, `${nn}.json`), wf = setSwitches(nn, readJson(p), (k, [safe, prod]) => (on ? prod : safe));
    writeFileSync(p, JSON.stringify(wf, null, 2) + '\n', { mode: 0o600 });
    dockerN8n('import:workflow', `--input=/files/n8n/import/${nn}.json`);
  }
  const after = exportLive(on ? 'enabled' : 'disabled');
  for (const nn of Object.keys(SWITCHES)) {
    const s = switchesOf(readJson(join(after, `${nn}.json`)));
    for (const [k, [safe, prod]] of Object.entries(SWITCHES[nn])) if (s[k] !== (on ? prod : safe)) throw new Error(`WF${nn}.${k} is ${s[k]} after import`);
    if (s.automatic_sending !== undefined && s.automatic_sending !== false) throw new Error(`WF${nn}.automatic_sending is not false`);
  }
  mkdirSync(dirname(CONFIG), { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG, JSON.stringify({ enabled: on, real_generation: on, changed_at: new Date().toISOString(), backup: live }, null, 2) + '\n', { mode: 0o600 });
  return { enabled: on, backup: live, verified: after };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, flag] = process.argv.slice(2);
  try {
    if (cmd === 'status') {
      const dir = exportLive('status'), s = Object.fromEntries(['11', '12', '13', '14', '15'].map(nn => [nn, switchesOf(readJson(join(dir, `${nn}.json`)))]));
      console.log(JSON.stringify({ local: existsSync(CONFIG) ? readJson(CONFIG) : { enabled: false }, n8n: s, preflight: preflight(dir) }, null, 2));
    } else if (cmd === 'enable' && flag === '--confirm') console.log(JSON.stringify(apply(true), null, 2));
    else if (cmd === 'disable') console.log(JSON.stringify(apply(false), null, 2));
    else { console.error('usage: automation.mjs status | enable --confirm | disable'); process.exitCode = 2; }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
