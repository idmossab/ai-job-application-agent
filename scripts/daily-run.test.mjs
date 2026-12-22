#!/usr/bin/env node
// Offline tests of scripts/daily-run.mjs with fake steps (no n8n, Docker, Claude, Gmail or Sheets).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDay, n8nSummary, STEPS } from './daily-run.mjs';

const T = mkdtempSync(join(tmpdir(), 'daily-')), lf = join(T, 'lf'), notes = [];
const steps = ['services', 'discovery', 'wf13-gmail-drafts'].map(name => ({ name, cmd: ['x'], timeoutMin: 1 })).concat([{ name: 'wf15-tracking', cmd: ['x'], timeoutMin: 1, always: true }]);
const exec = plan => { const calls = []; return { calls, fn: s => { calls.push(s.name); const r = plan[s.name] || { ok: true };
  return { ok: r.ok, code: r.ok ? 0 : 1, error: null, stdout: s.name === 'wf13-gmail-drafts' ? 'x {"data":{"resultData":{"runData":{"Final Summary":[{"data":{"main":[[{"json":{"counts":{"drafts_created":2}}}]]}}]}}}}' : '' }; } }; };
const go = (plan = {}, day = '2026-12-18') => { const e = exec(plan); return { r: runDay({ lf, steps, exec: e.fn, note: (t, b) => notes.push(t + ' | ' + b), today: day, root: T }), calls: e.calls }; };
try {
  // Disabled by default: nothing runs.
  let x = go();
  assert.deepEqual([x.r.status, x.calls], ['disabled', []]);
  mkdirSync(join(lf, 'automation'), { recursive: true }); writeFileSync(join(lf, 'automation/config.json'), '{"enabled": true}');
  // Failure: later steps skipped, tracking still runs, notification sent.
  x = go({ discovery: { ok: false } });
  assert.deepEqual([x.r.status, x.r.step, x.calls], ['failed', 'discovery', ['services', 'discovery', 'wf15-tracking']]);
  assert.match(notes.at(-1), /run failed.*discovery/);
  // Resume after the failure / interruption: finished steps are not repeated.
  x = go();
  assert.deepEqual([x.r.status, x.r.drafts, x.calls], ['ok', 2, ['discovery', 'wf13-gmail-drafts', 'wf15-tracking']]);
  assert.match(notes.at(-1), /2 new Gmail draft\(s\).*Nothing was sent/);
  // Done for the day: later timer ticks do nothing.
  assert.deepEqual([go().r.status, go().calls], ['done', []]);
  // Concurrent run: a live lock holder blocks, a stale lock (dead pid) is taken over.
  writeFileSync(join(lf, 'automation/run.lock'), String(process.pid));
  assert.equal(go({}, '2026-12-19').r.status, 'locked');
  writeFileSync(join(lf, 'automation/run.lock'), '999999');
  assert.equal(go({}, '2026-12-19').r.status, 'ok'); assert.ok(!existsSync(join(lf, 'automation/run.lock')));
  // At most 3 failing attempts per day.
  for (let i = 0; i < 3; i++) assert.equal(go({ services: { ok: false } }, '2026-12-20').r.status, 'failed');
  assert.deepEqual([go({}, '2026-12-20').r.status, go({}, '2026-12-20').calls], ['gave_up', []]);
  assert.match(readFileSync(join(lf, 'logs/daily-2026-12-20.log'), 'utf8'), /gave up after 3/);
  // Rerun: a finished day runs once more in full and keeps the earlier run; an unfinished day resumes at its failed step.
  const again = (plan, day) => { const e = exec(plan); return { r: runDay({ lf, steps, exec: e.fn, note() {}, today: day, root: T, rerun: true }), calls: e.calls }; };
  x = again({}, '2026-12-18'); assert.deepEqual([x.r.status, x.calls.length], ['ok', 4]);
  const st = JSON.parse(readFileSync(join(lf, 'automation/state/2026-12-18.json'), 'utf8')); assert.ok(st.done && st.previous.length === 1 && st.previous[0].steps.discovery.status === 'ok');
  go({ discovery: { ok: false } }, '2026-12-21'); assert.deepEqual(again({}, '2026-12-21').calls, ['discovery', 'wf13-gmail-drafts', 'wf15-tracking']);
  // Jobs that could not be analyzed never pass silently as a clean run.
  x = runDay({ lf, steps: [{ name: 'wf10-review-queue', n8n: 'x', cmd: ['x'], timeoutMin: 1 }], exec: () => ({ ok: true, code: 0, stdout: '{"r":["Technical failure: boom"]}' }), note: (t, b) => notes.push(b), today: '2026-12-22', root: T });
  assert.equal(x.status, 'ok'); assert.match(notes.at(-1), /could not be analyzed/);
  // A finished day checks for e-mail confirmations: a new one restarts at matching, an unchanged one or a failed check does nothing.
  let key = 'none', down = false; const did = [], names16 = ['discovery', 'wf10-review-queue', 'wf13-gmail-drafts'];
  const day16 = () => { did.length = 0; return runDay({ lf, steps: [{ name: 'wf16-email-verification', cmd: ['x'] }, ...names16.map(name => ({ name, cmd: ['x'] }))], note() {}, today: '2026-12-23', root: T,
    exec: s => { did.push(s.name); return { ok: !(down && s.name.startsWith('wf16')), code: 0, stdout: s.name.startsWith('wf16') ? `{"confirmed_key": "${key}"}` : '' }; } }).status; };
  assert.equal(day16(), 'ok'); assert.equal(did.length, 4);
  assert.equal(day16(), 'done'); assert.deepEqual(did, ['wf16-email-verification']);
  key = 'APP-1@t'; assert.equal(day16(), 'ok'); assert.deepEqual(did, ['wf16-email-verification', 'wf10-review-queue', 'wf13-gmail-drafts'], 'no new discovery');
  assert.equal(day16(), 'done'); assert.equal(did.length, 1); key = 'APP-2@t'; down = true; assert.equal(day16(), 'done'); down = false; assert.equal(day16(), 'ok');
  // Production step list: drafts after the document checks, tracking always, n8n through the CLI on its own broker port, no send step.
  const names = STEPS.map(s => s.name);
  assert.ok(names.indexOf('wf14-document-review') < names.indexOf('wf12-delivery') && names.indexOf('wf12-delivery') < names.indexOf('wf13-gmail-drafts'));
  assert.ok(STEPS.find(s => s.name === 'wf15-tracking').always && !names.some(n => /send/i.test(n)));
  assert.ok(STEPS.filter(s => s.n8n).every(s => s.cmd.includes('execute') && s.cmd.includes('N8N_RUNNERS_BROKER_PORT=5681')));
  assert.ok(STEPS.filter(s => s.n8n).every(s => s.cmd[s.cmd.indexOf('timeout') + 1] === String(s.timeoutMin * 60 - 30)), 'container-side timeout below the local one');
  assert.equal(STEPS.find(s => s.name === 'worker').repeat, 4, 'max 4 batches x 5 = 20 per day');
  assert.equal(n8nSummary('noise'), ''); assert.equal(n8nSummary('{"status":"error"}'), 'error');
  console.log('daily-run tests ok');
} finally { rmSync(T, { recursive: true, force: true }); }

// Step 12D: enable refuses unpublished or stale sub-workflows and any sub-workflow with a real trigger.
{
  const { preflight } = await import('./automation.mjs');
  const { mkdtempSync, writeFileSync: w, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const d = mkdtempSync(join(tmpdir(), 'pf-'));
  const wf = (nn, o = {}) => w(join(d, `${nn}.json`), JSON.stringify({ id: 'W' + nn, versionId: 'v1', activeVersionId: 'v1', nodes: [{ type: 'n8n-nodes-base.manualTrigger' }, { type: 'n8n-nodes-base.executeWorkflowTrigger' }], ...o }));
  for (const nn of ['11', '12', '13', '14', '15']) wf(nn, { activeVersionId: null });
  wf('07'); wf('08', { activeVersionId: 'v0' }); wf('09', { nodes: [{ type: 'n8n-nodes-base.scheduleTrigger' }] });
  const why = preflight(d).join('\n');
  assert.doesNotMatch(why, /WF07/); assert.match(why, /WF08 sub-workflow not published at its current version/); assert.match(why, /WF09 has a non-manual trigger/);
  rmSync(d, { recursive: true, force: true });
  console.log('automation preflight sub-workflow tests ok');
}
