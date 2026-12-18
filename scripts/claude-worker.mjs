#!/usr/bin/env node
// Local file-queue worker: runs /prepare-applications through the official Claude Code CLI (claude -p, subscription
// auth) for one batch at a time. No HTTP endpoint, no shell, fixed executable, minimal tool permissions.
//
//   node scripts/claude-worker.mjs once  [--fixture DIR]   process the oldest inbox batch, then exit
//   node scripts/claude-worker.mjs watch [--fixture DIR]   poll the inbox (systemd)
//   node scripts/claude-worker.mjs once --only-batch ID --only-app APP-ID --expect-sha256 HEX
//        one-shot real generation for exactly one human-authorized batch holding exactly that one application,
//        whose file and .ready marker both match HEX. Any mismatch leaves the inbox untouched. Every approval check
//        (application-docs check and render) still runs. REAL_GENERATION_ENABLED stays false for everything else.
//
// Batch request: <worker>/inbox/<batch_id>.json = { schema: "worker-batch/v1", batch_id, submitted_at,
//   queue: { schema: "approved-jobs/v1", jobs: [max 5] } }, then <worker>/inbox/<batch_id>.ready = sha256 hex of the
//   .json bytes, written last. Batches without a ready marker are not touched (still being written); a marker that does
//   not match fails the batch. Result: <worker>/{completed|failed}/<batch_id>.report.json.
// A batch found in processing/ at start (worker died mid-run) fails as "interrupted" (retryable); documents already
// generated stay and are skipped on resubmission. Revoked approvals are rejected by application-docs check and render.
// Real generation stays disabled (REAL_GENERATION_ENABLED): without --fixture every batch fails with
// real_generation_disabled. --fixture DIR uses DIR/lf (LOCAL_FILES), DIR/out and DIR/worker only.
// Env: WORKER_CLAUDE_BIN (~/.local/bin/claude), WORKER_MODEL (claude-opus-5-5), WORKER_TIMEOUT_MS (1200000),
//      WORKER_POLL_SECONDS (30)
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, readdirSync, lstatSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { spawn, execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const REAL_GENERATION_ENABLED = false; // default. Step 12: only $LOCAL_FILES/automation/config.json {"real_generation": true} enables it.
const realGeneration = lf => { try { return JSON.parse(readFileSync(join(lf, 'automation/config.json'), 'utf8')).real_generation === true; } catch { return REAL_GENERATION_ENABLED; } };
export const CFG = {
  bin: env.WORKER_CLAUDE_BIN || join(homedir(), '.local/bin/claude'), model: env.WORKER_MODEL || 'claude-opus-5-5',
  timeoutMs: Number(env.WORKER_TIMEOUT_MS ?? 20 * 60000), pollSeconds: Number(env.WORKER_POLL_SECONDS ?? 30),
  maxBytes: 512 * 1024, maxJobs: 5,
};
const BATCH_FILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.json$/;
const CREDENTIAL_LIKE = /sk-ant-|AIza[0-9A-Za-z_-]{20}|"(api_?key|password|secret|access_token|refresh_token)"\s*:/i;
const DIRS = ['inbox', 'processing', 'completed', 'failed'];

export function paths(fixture) {
  const base = fixture ? resolve(fixture) : null;
  const lf = base ? join(base, 'lf') : join(ROOT, 'local-files');
  return { lf, out: base ? join(base, 'out') : join(lf, 'applications'), worker: base ? join(base, 'worker') : join(lf, 'worker'), real: !base };
}
const writeJson = (p, d) => { writeFileSync(`${p}.tmp`, JSON.stringify(d, null, 2) + '\n', { mode: 0o600 }); renameSync(`${p}.tmp`, p); };

// One worker per worker dir. A lock left by a dead process is taken over.
function lock(dir) {
  const p = join(dir, 'worker.lock');
  for (let i = 0; i < 2; i++) {
    try { const fd = openSync(p, 'wx', 0o600); writeFileSync(fd, String(process.pid)); closeSync(fd); return () => unlinkSync(p); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(p, 'utf8'));
      try { process.kill(pid, 0); return null; } catch { unlinkSync(p); } // stale lock
    }
  }
  return null;
}

// Input validation: everything in a batch file is untrusted.
export function validateBatch(name, raw) {
  const r = [];
  if (raw.length > CFG.maxBytes) return ['batch file too large'];
  if (CREDENTIAL_LIKE.test(raw)) return ['credential-like content in batch file'];
  let b;
  try { b = JSON.parse(raw); } catch { return ['malformed JSON']; }
  if (b?.schema !== 'worker-batch/v1') r.push('schema must be worker-batch/v1');
  if (b?.batch_id !== name.replace(/\.json$/, '')) r.push('batch_id must equal the file name');
  const jobs = b?.queue?.jobs;
  if (b?.queue?.schema !== 'approved-jobs/v1' || !Array.isArray(jobs)) r.push('queue must be approved-jobs/v1 with a jobs array');
  else {
    if (!jobs.length || jobs.length > CFG.maxJobs) r.push(`1-${CFG.maxJobs} jobs per batch`);
    for (const j of jobs) if (!/^APP-[A-Z0-9]{4,}$/.test(j?.application_id || '') || !/^[a-z0-9-]+$/.test(j?.profile_id || '')) r.push(`invalid application_id/profile_id: ${String(j?.application_id).slice(0, 40)}`);
  }
  return r.length ? r : b;
}

const docs = (p, args) => JSON.parse(execFileSync('node', [join(ROOT, 'scripts/application-docs.mjs'), ...args], {
  encoding: 'utf8', env: { ...env, LOCAL_FILES: p.lf, APPLICATIONS_DIR: p.out }, maxBuffer: 16 << 20 }));

// Fixed executable, argument array, no shell. Only the gate script and the drafts directory are permitted.
export function claudeArgs(queuePath, draftsDir, model = CFG.model) {
  return ['-p', `/prepare-applications --queue ${queuePath}`,
    '--model', model, '--output-format', 'json', '--permission-mode', 'dontAsk', '--no-session-persistence',
    '--strict-mcp-config', '--setting-sources', 'project',
    '--tools', 'Read,Write,Edit,Bash',
    '--allowedTools', 'Bash(node scripts/application-docs.mjs check *)', 'Bash(node scripts/application-docs.mjs render *)',
    `Read(/${draftsDir}/**)`, `Edit(/${draftsDir}/**)`, `Read(/${join(ROOT, 'local-files/previews/ai-cover-letters/v7-claude')}/**)`];
}
// Subscription auth only: never pass API-key or alternative-provider variables to the CLI.
const childEnv = p => Object.fromEntries(Object.entries({ ...env, LOCAL_FILES: p.lf, APPLICATIONS_DIR: p.out })
  .filter(([k]) => !/^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY))$/.test(k)));

function runClaude(args, p) {
  return new Promise(res => {
    const t0 = Date.now(), child = spawn(CFG.bin, args, { cwd: ROOT, env: childEnv(p), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '', err = '', timedOut = false;
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGTERM'); } catch {} }, CFG.timeoutMs);
    child.on('error', e => { clearTimeout(timer); res({ code: -1, out, err: e.message, timedOut, ms: Date.now() - t0 }); });
    child.on('close', code => { clearTimeout(timer); res({ code, out, err, timedOut, ms: Date.now() - t0 }); });
  });
}

export function classify(run) {
  let j = null;
  try { j = JSON.parse(run.out); } catch {}
  const text = `${j?.result || ''} ${run.err}`;
  const status = run.timedOut ? 'timeout'
    : /usage limit|rate limit|limit reached|quota|too many requests|429/i.test(text) && (j?.is_error || run.code) ? 'subscription_limit'
    : run.code === 0 && j && !j.is_error ? 'ok' : 'cli_error';
  return { status, retryable: ['timeout', 'subscription_limit'].includes(status), exit_code: run.code, duration_ms: run.ms,
    model: j?.modelUsage ? Object.keys(j.modelUsage) : null, num_turns: j?.num_turns ?? null,
    permission_denials: (j?.permission_denials || []).map(d => `${d.tool_name}: ${String(d.tool_input?.command || d.tool_input?.file_path || d.tool_input?.pattern || '').slice(0, 120)}`), usage: j?.usage ? { input: j.usage.input_tokens, output: j.usage.output_tokens,
      cache_read: j.usage.cache_read_input_tokens, cache_write: j.usage.cache_creation_input_tokens } : null,
    result_tail: String(j?.result || run.err || '').slice(-1500) };
}

// Runs under the worker lock, so anything in processing/ belongs to a run that died.
function recover(p) {
  const dir = join(p.worker, 'processing'), done = [];
  for (const f of readdirSync(dir)) {
    if (f.endsWith('.queue.json')) { unlinkSync(join(dir, f)); continue; }
    if (!BATCH_FILE.test(f)) continue;
    const id = f.replace(/\.json$/, ''), target = join(p.worker, 'failed', existsSync(join(p.worker, 'failed', f)) ? `${id}.dup-${Date.now()}.json` : f);
    renameSync(join(dir, f), target);
    writeJson(target.replace(/\.json$/, '.report.json'), { batch_id: id, finished_at: new Date().toISOString(), status: 'interrupted', retryable: true,
      reasons: ['worker stopped during processing; generated versions are kept and skipped when the batch is resubmitted'] });
    done.push(id);
  }
  return done;
}

// One-shot authorization: all three values required and well-formed.
export function parseOneShot(a) {
  const given = [a['only-batch'], a['only-app'], a['expect-sha256']].filter(v => v !== undefined).length;
  if (!given) return null;
  if (given !== 3 || !BATCH_FILE.test(`${a['only-batch']}.json`) || !/^APP-[A-Z0-9]{4,}$/.test(a['only-app']) || !/^[0-9a-f]{64}$/.test(a['expect-sha256']))
    throw new Error('one-shot needs --only-batch ID --only-app APP-ID --expect-sha256 <64 hex>');
  return { batch: a['only-batch'], app: a['only-app'], sha256: a['expect-sha256'] };
}

export async function once({ fixture, simulateReal = false, oneShot = null } = {}) { // simulateReal: tests only
  const p = { ...paths(fixture), ...(simulateReal ? { real: true } : {}) };
  for (const d of DIRS) mkdirSync(join(p.worker, d), { recursive: true, mode: 0o700 });
  const unlock = lock(p.worker);
  if (!unlock) return { status: 'busy' };
  try {
    const recovered = recover(p);
    const inboxDir = join(p.worker, 'inbox'), marker = f => join(inboxDir, f.replace(/\.json$/, '.ready'));
    const candidates = readdirSync(inboxDir).filter(f => BATCH_FILE.test(f) && existsSync(marker(f))).sort();
    const name = oneShot ? candidates.find(f => f === `${oneShot.batch}.json`) : candidates[0];
    if (!name) return { status: oneShot ? 'one_shot_refused' : 'idle', ...(oneShot && { reasons: ['batch not in the inbox with a ready marker'] }), ...(recovered.length && { recovered }) };
    if (oneShot) { // verified before the batch is claimed: a mismatch leaves it untouched
      const raw0 = readFileSync(join(inboxDir, name)), r = [];
      if (readFileSync(marker(name), 'utf8').trim() !== oneShot.sha256 || createHash('sha256').update(raw0).digest('hex') !== oneShot.sha256) r.push('checksum differs from --expect-sha256');
      let jobs = null; try { jobs = JSON.parse(raw0).queue.jobs; } catch {}
      if (!Array.isArray(jobs) || jobs.length !== 1 || jobs[0]?.application_id !== oneShot.app) r.push('batch must hold exactly the one authorized application');
      if (r.length) return { status: 'one_shot_refused', batch_id: oneShot.batch, reasons: r };
    }
    const id = name.replace(/\.json$/, ''), inbox = join(inboxDir, name), proc = join(p.worker, 'processing', name);
    const started = new Date().toISOString(), ready = readFileSync(marker(name), 'utf8').trim();
    const finish = (where, report) => {
      const target = join(p.worker, where, existsSync(join(p.worker, where, name)) ? `${id}.dup-${Date.now()}.json` : name);
      renameSync(existsSync(proc) ? proc : inbox, target);
      if (existsSync(marker(name))) unlinkSync(marker(name));
      writeJson(target.replace(/\.json$/, '.report.json'), { batch_id: id, started_at: started, finished_at: new Date().toISOString(), ...report });
      return { status: report.status, batch_id: id, report: target.replace(/\.json$/, '.report.json') };
    };
    const st = lstatSync(inbox);
    if (!st.isFile()) return finish('failed', { status: 'rejected', reasons: ['not a regular file'] });
    if (DIRS.slice(1).some(d => existsSync(join(p.worker, d, name)))) return finish('failed', { status: 'rejected', reasons: ['duplicate batch_id'] });
    renameSync(inbox, proc); // claim: a second worker can no longer pick it up
    unlinkSync(marker(name));
    try {
    const raw = readFileSync(proc);
    if (ready !== createHash('sha256').update(raw).digest('hex')) return finish('failed', { status: 'rejected', reasons: ['ready marker does not match the batch file (incomplete or changed)'] });
    const batch = validateBatch(name, raw.toString('utf8'));
    if (Array.isArray(batch)) return finish('failed', { status: 'rejected', reasons: batch });
    const oneShotOk = oneShot && batch.queue.jobs.length === 1 && batch.queue.jobs[0].application_id === oneShot.app && ready === oneShot.sha256;
    if (p.real && !realGeneration(p.lf) && !oneShotOk) return finish('failed', { status: 'rejected', reasons: ['real_generation_disabled: Workflow 11 export not yet verified against the approval contract'] });

    const queuePath = join(p.worker, 'processing', `${id}.queue.json`);
    writeJson(queuePath, batch.queue);
    const before = docs(p, ['check', '--queue', queuePath]);
    const todo = before.authorized.filter(a => !a.already_generated);
    let cli = null;
    if (todo.length) {
      mkdirSync(before.drafts_dir, { recursive: true, mode: 0o700 });
      cli = classify(await runClaude(claudeArgs(queuePath, before.drafts_dir), p));
    }
    // Verify on disk; never trust the model's own report.
    const after = docs(p, ['check', '--queue', queuePath]);
    const jobs = [
      ...before.rejected.map(r => ({ application_id: r.application_id, result: 'rejected', reasons: r.reasons })),
      ...after.authorized.map(a => {
        const was = before.authorized.find(b => b.application_id === a.application_id)?.already_generated;
        if (was) return { application_id: a.application_id, result: 'already_generated', version: was };
        if (!a.already_generated) return { application_id: a.application_id, result: 'not_generated' };
        const dir = join(p.out, a.application_id, a.already_generated), meta = JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8'));
        return { application_id: a.application_id, result: 'documents_ready', version: a.already_generated, dir, status: meta.status, review_items: meta.review_items,
          delivery_channel: meta.delivery_channel ?? null, attachments: meta.attachments ?? null };
      }),
    ];
    unlinkSync(queuePath);
    const made = jobs.filter(j => j.result === 'documents_ready').length;
    const status = !todo.length ? 'nothing_to_do' : made === todo.length ? 'completed' : made ? 'partial' : 'failed';
    return finish(['completed', 'nothing_to_do'].includes(status) ? 'completed' : 'failed', { status, retryable: cli?.retryable ?? false, jobs, claude: cli,
      ...(oneShotOk && { one_shot: { application_id: oneShot.app, sha256: oneShot.sha256 } }) });
    } catch (e) { return finish('failed', { status: 'error', reasons: [String(e.message).slice(0, 500)] }); }
  } finally { unlock(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd] = process.argv.slice(2);
  const { values: a } = parseArgs({ args: process.argv.slice(3), options: { fixture: { type: 'string' },
    'only-batch': { type: 'string' }, 'only-app': { type: 'string' }, 'expect-sha256': { type: 'string' } } });
  let oneShot = null;
  try { oneShot = parseOneShot(a); } catch (e) { console.error(e.message); process.exit(2); }
  if (oneShot && cmd !== 'once') { console.error('one-shot flags are only allowed with "once"'); process.exit(2); }
  if (!isAbsolute(CFG.bin) || !existsSync(CFG.bin)) { console.error(`claude CLI not found at ${CFG.bin}`); process.exit(2); }
  if (cmd === 'once') console.log(JSON.stringify(await once({ fixture: a.fixture, oneShot })));
  else if (cmd === 'watch') for (;;) { const r = await once({ fixture: a.fixture }); if (r.status !== 'idle') console.log(JSON.stringify(r)); if (r.status === 'idle' || r.status === 'busy') await new Promise(s => setTimeout(s, CFG.pollSeconds * 1000)); }
  else { console.error('usage: claude-worker.mjs once|watch [--fixture DIR]'); process.exit(2); }
}
