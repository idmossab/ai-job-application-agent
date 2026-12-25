#!/usr/bin/env node
// Daily automation (Step 12): discovery -> verification -> matching/review queue -> policy export -> Claude worker ->
// document checks -> delivery records -> Gmail DRAFTS -> tracking. Never sends: the human clicks Send in Gmail.
//
//   node scripts/daily-run.mjs run      started by the systemd user timer (hourly); does nothing when disabled or already done today
//   node scripts/daily-run.mjs rerun    one more full cycle today; ledgers, counters and duplicate guards stay, so limits still apply
//   node scripts/daily-run.mjs status   today's state
//
// Safety: runs only when $LOCAL_FILES/automation/config.json has "enabled": true. One run at a time (lock with pid; a stale lock
// of a dead process is taken over). Per-day state: finished steps are skipped, so a shutdown, reboot or crash resumes at the
// failed step on the next timer tick (Persistent=true catches missed ticks). At most MAX_ATTEMPTS failing runs per day.
// Every step is idempotent on its own (ledgers, fingerprints, pending markers). Logs: $LOCAL_FILES/logs/daily-<date>.log.
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync, unlinkSync, appendFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONTAINER = 'ai-job-agent-n8n', MAX_ATTEMPTS = 3, BROKER_PORT = '5681'; // own task-broker port: the n8n server holds 5679
// Container-side timeout (Step 12D): killing the local docker client alone would leave the n8n execution running.
const n8n = (id, name, timeoutMin = 30) => ({ name, n8n: id, cmd: ['docker', 'exec', '-e', `N8N_RUNNERS_BROKER_PORT=${BROKER_PORT}`, CONTAINER, 'timeout', String(timeoutMin * 60 - 30), 'n8n', 'execute', `--id=${id}`, '--rawOutput'], timeoutMin });
const MANUAL = 'wf16-email-verification', FROM = 'wf10-review-queue'; // a new human confirmation restarts a finished day at matching (cached)
export const STEPS = [
  { name: 'services', cmd: ['bash', 'start.sh', '--no-open'], timeoutMin: 10 },
  n8n('EmailVerify16Wf0', MANUAL, 5),                   // human-confirmed e-mails in, before discovery decides which jobs to keep
  { name: 'discovery', cmd: [process.execPath, 'scripts/job-pilot.mjs'], timeoutMin: 30 },
  { name: 'verification', cmd: [process.execPath, 'scripts/employer-verification.mjs', 'verify'], timeoutMin: 60 }, // own crawl budget 45 min
  n8n('z3QbqM94nYcK2lG1', 'wf10-review-queue', 60),     // runs WF09 (WF08 duplicates/blocklist, WF07 Ollama matching: ~1-2 min per job; published sub-workflows)
  n8n('pQ9mY6IwhcJ7NHhk', 'wf11-export', 60),             // human approvals + automatic policy -> worker inbox
  { name: 'worker', cmd: [process.execPath, 'scripts/claude-worker.mjs', 'once'], timeoutMin: 25, repeat: 4 }, // one batch (max 5 jobs) per call: 4 x 5 = daily max 20
  n8n('X3KUqP2LfFTC4m0v', 'wf14-document-review'),      // Document Review tab + policy-approval.json
  n8n('AmDk7JMOHp6nAktX', 'wf12-delivery'),             // delivery records
  { ...n8n('AvAbNesSHeRJ1QNa', 'wf13-gmail-drafts'), noRetry: true },       // drafts only, max 20 per day (a ceiling, not a quota), live sheet re-check first
  { ...n8n('7WAUaS6PPtzGGh4R', 'wf15-tracking'), always: true }, // Gmail Sent detection, follow-ups, Dashboard
  n8n('EmailVerify16Wf0', 'wf16-email-update', 5),      // new jobs without a verified address, current status per row
];

const day = (tz = 'Africa/Casablanca') => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return d; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function defaultExec(step, { root, logDir }) {
  const r = spawnSync(step.cmd[0], step.cmd.slice(1), { cwd: root, encoding: 'utf8', timeout: step.timeoutMin * 60000, killSignal: 'SIGTERM', maxBuffer: 512 << 20 });
  const out = (r.stdout || '') + (r.stderr ? '\n[stderr]\n' + r.stderr : '');
  const ok = r.status === 0 && !r.error;
  writeFileSync(join(logDir, `${step.name}${ok ? '' : '.failed'}.out`), out, { mode: 0o600 }); // a later success must not overwrite the evidence
  const error = ok ? null : r.error?.message || (r.signal ? `killed by ${r.signal}` : r.status === 124 ? 'timed out' : lastError(out)); // 124: container-side timeout
  return { ok, code: r.status, error, stdout: r.stdout || '' };
}

// The first name lookups after boot often fail. The steps are idempotent, so they are repeated; not after a timeout, and not the Gmail
// draft step: its pending markers are written before the Gmail call, so a repeat would only find blocked applications and look clean.
const DNS = /EAI_AGAIN|The DNS server returned an error/, DNS_WAITS = [20, 60]; // seconds
const pause = s => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s * 1000);
// Last unindented line with text (n8n, Node, Python and bash end with the error; stack frames and error properties are indented).
export const lastError = out => (out.split('\n').filter(l => /^\S.*[a-z]{3}/i.test(l) && !/^Node\.js v|^\[stderr\]/.test(l)).pop() || '').replace(/\s*\{?\s*$/, '').replace(/\S+@\S+/g, '[e-mail]').slice(0, 200);

// Short summary of an n8n execution: the Final Summary node's counts (no message bodies).
export function n8nSummary(stdout) {
  const i = stdout.indexOf('{');
  let ex; try { ex = JSON.parse(stdout.slice(i)); } catch { return ''; }
  const fs = ex?.data?.resultData?.runData?.['Final Summary']?.[0]?.data?.main?.[0]?.[0]?.json;
  if (!fs) return ex.status || '';
  if (Array.isArray(fs.stats?.auto_policy?.not_qualified)) fs.stats.auto_policy.not_qualified = fs.stats.auto_policy.not_qualified.length; // reasons: runs/<date>/wf11-export.out
  const pick = ['confirmed_key', 'mode', 'counts', 'stats', 'planned', 'written', 'gmail', 'dashboard', 'self_tests'].filter(k => fs[k] !== undefined);
  return JSON.stringify(Object.fromEntries(pick.map(k => [k, fs[k]]))).slice(0, 600);
}

export function notify(title, body) {
  spawnSync('notify-send', ['--app-name=Job Agent', title, body], { timeout: 5000 });
}

export function runDay({ lf = process.env.LOCAL_FILES || join(ROOT, 'local-files'), steps = STEPS, exec = defaultExec, note = notify, wait = pause, today = day(), root = ROOT, rerun = false } = {}) {
  const auto = join(lf, 'automation'), cfg = readJson(join(auto, 'config.json'), {});
  mkdirSync(join(lf, 'logs', 'runs', today), { recursive: true, mode: 0o700 }); mkdirSync(join(auto, 'state'), { recursive: true, mode: 0o700 });
  const logFile = join(lf, 'logs', `daily-${today}.log`), log = m => { const l = `${new Date().toISOString()} ${m}`; appendFileSync(logFile, l + '\n', { mode: 0o600 }); console.log(l); };
  if (cfg.enabled !== true) { log('automation disabled (automation/config.json "enabled" is not true): nothing done'); return { status: 'disabled' }; }
  const lock = join(auto, 'run.lock');
  let fd;
  try { fd = openSync(lock, 'wx', 0o600); } catch {
    const pid = Number(readFileSync(lock, 'utf8'));
    if (alive(pid)) { log(`another run is active (pid ${pid}): skipped`); return { status: 'locked' }; }
    log(`stale lock of pid ${pid} removed (interrupted run)`); unlinkSync(lock); fd = openSync(lock, 'wx', 0o600);
  }
  writeFileSync(fd, String(process.pid)); closeSync(fd);
  const stateFile = join(auto, 'state', `${today}.json`), state = readJson(stateFile, { day: today, attempts: 0, steps: {} });
  const run = s => {
    const ctx = { root, logDir: join(lf, 'logs', 'runs', today) };
    let r = exec(s, ctx);
    for (const w of s.n8n && !s.noRetry ? DNS_WAITS : []) {
      if (r.ok || !DNS.test(r.error || '')) break;
      log(`RETRY ${s.name}: name lookup failed, again in ${w}s`); wait(w); r = exec(s, ctx);
    }
    return r;
  };
  const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  try {
    if (rerun) {
      (state.previous ||= []).push({ attempts: state.attempts, done: !!state.done, steps: state.steps });
      if (state.done) state.steps = {}; // an unfinished day resumes at its failed step
      state.done = false; state.attempts = 0; save(); log('rerun requested: earlier run kept under "previous"');
    }
    const manual = steps.find(s => s.name === MANUAL), keyOf = r => (/"confirmed_key":\s*"([^"]*)"/.exec(r.stdout || '') || [])[1];
    if (state.done && manual) {
      const r = run(manual), key = r.ok ? keyOf(r) : undefined;
      if (!r.ok) log(`WARN ${MANUAL}: check failed, next try at the next timer tick${r.error ? ': ' + r.error : ''}`);
      if (key !== undefined && key !== (state.manual_key ?? 'none')) {
        log('e-mail confirmations changed: processing them with the cached matching results');
        (state.previous ||= []).push({ attempts: state.attempts, done: true, steps: { ...state.steps } });
        for (const s of steps.slice(steps.findIndex(x => x.name === FROM))) delete state.steps[s.name];
        Object.assign(state, { done: false, attempts: 0, manual_key: key }); save();
      }
    }
    if (state.done) { log('today already completed'); return { status: 'done' }; }
    if (state.attempts >= MAX_ATTEMPTS) { log(`gave up after ${MAX_ATTEMPTS} failed attempts today; fix the cause and delete ${stateFile} to retry`); return { status: 'gave_up' }; }
    state.attempts++; save();
    log(`run ${state.attempts}/${MAX_ATTEMPTS} started`);
    let failed = null;
    for (const s of steps) {
      if (state.steps[s.name]?.status === 'ok' && !s.always) continue; // tracking runs on every attempt
      if (failed && !s.always) continue;
      const t0 = Date.now();
      let r;
      for (let i = 0; i < (s.repeat || 1); i++) { // worker: one batch per call, stop when nothing is left
        r = run(s);
        if (!r.ok || /"status":\s*"(idle|busy)"/.test(r.stdout || '')) break;
      }
      const summary = s.n8n ? n8nSummary(r.stdout || '') : String(r.stdout || '').trim().split('\n').pop().slice(0, 300);
      state.steps[s.name] = { status: r.ok ? 'ok' : 'failed', at: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), summary, ...(r.ok ? {} : { code: r.code, error: r.error }) };
      if (s.name === MANUAL && r.ok) state.manual_key = keyOf(r) ?? state.manual_key;
      if (s.n8n && /Technical failure: /.test(r.stdout || '')) state.steps[s.name].warning = 'some jobs could not be analyzed (Technical failure): they stay undecided, see runs/<date>/' + s.name + (r.ok ? '' : '.failed') + '.out';
      save();
      if (state.steps[s.name].warning) log(`WARN ${s.name}: ${state.steps[s.name].warning}`);
      log(`${r.ok ? 'OK  ' : 'FAIL'} ${s.name} (${state.steps[s.name].seconds}s) ${r.ok ? summary : r.error || summary}`);
      if (!r.ok && !failed) failed = s.name;
    }
    if (failed) {
      note('Job Agent: run failed', `Step "${failed}" failed (attempt ${state.attempts}/${MAX_ATTEMPTS}): ${state.steps[failed].error || 'no error text'}. Log: logs/daily-${today}.log`);
      return { status: 'failed', step: failed };
    }
    state.done = true; save();
    const drafts = (/"drafts_created":(\d+)/.exec(state.steps['wf13-gmail-drafts']?.summary || '') || [, '0'])[1];
    const blocked = Number((/"blocked":(\d+)/.exec(state.steps['wf13-gmail-drafts']?.summary || '') || [])[1] || 0);
    if (blocked) log(`WARN wf13-gmail-drafts: ${blocked} application(s) blocked by an interrupted draft run; check Gmail Drafts, reasons in runs/${today}/wf13-gmail-drafts.out`);
    note('Job Agent: daily run complete', `${drafts} new Gmail draft(s) ready for your review. Nothing was sent.${blocked ? ` ${blocked} application(s) blocked by an interrupted draft run: check Gmail Drafts, see the log.` : ''}${Object.values(state.steps).some(x => x.warning) ? ' Warning: some jobs could not be analyzed, see the log.' : ''}`);
    log(`run complete: ${drafts} new draft(s)`);
    return { status: 'ok', drafts: Number(drafts) };
  } finally { try { unlinkSync(lock); } catch {} }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd] = process.argv.slice(2);
  if (cmd === 'run' || cmd === 'rerun') process.exitCode = ['ok', 'disabled', 'locked', 'done'].includes(runDay({ rerun: cmd === 'rerun' }).status) ? 0 : 1;
  else if (cmd === 'status') console.log(JSON.stringify(readJson(join(process.env.LOCAL_FILES || join(ROOT, 'local-files'), 'automation', 'state', `${day()}.json`), { day: day(), not_started: true }), null, 2));
  else { console.error('usage: daily-run.mjs run | rerun | status'); process.exitCode = 2; }
}
