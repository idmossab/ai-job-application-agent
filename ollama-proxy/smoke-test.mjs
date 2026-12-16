// Ollama connectivity + inference test, run from inside the n8n container (fictional data only):
//   docker exec -i -e OLLAMA_MODEL=qwen3.5:4b-q4_K_M ai-job-agent-n8n node - < ollama-proxy/smoke-test.mjs
const BASE = process.env.OLLAMA_BASE_URL || 'http://ollama-proxy:11435';
const MODEL = process.env.OLLAMA_MODEL || 'qwen3.5:4b-q4_K_M';
const check = (ok, msg) => { if (!ok) { console.error('FAIL', msg); process.exit(1); } console.log('ok  ', msg); };
const get = async (p, init) => { const r = await fetch(BASE + p, init); return [r.status, await r.json()]; };

let [s, b] = await get('/api/version');
check(s === 200 && b.version, `GET /api/version -> ${b.version}`);
[s, b] = await get('/api/tags');
check(s === 200 && b.models.some((m) => m.name === MODEL), `GET /api/tags lists ${MODEL}`);

const job = 'FICTIONAL posting: "CRM Manager" at Sample Commerce AG (fictional), Hamburg. Requires: Braze, SQL, German C1.';
const t0 = Date.now();
[s, b] = await get('/api/chat', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: MODEL, think: false, stream: false, format: 'json',
    options: { temperature: 0.2, num_ctx: 4096, num_predict: 500 },
    messages: [{ role: 'user', content: `Extract {"company","title","city","skills":[]} as JSON from: ${job}` }],
  }),
});
const ms = Date.now() - t0;
check(s === 200 && b.done, `POST /api/chat (${ms} ms wall)`);
const parsed = JSON.parse(b.message.content);
check(typeof parsed === 'object', `valid JSON reply: ${JSON.stringify(parsed)}`);
console.log(`     load ${(b.load_duration / 1e6) | 0} ms, prompt ${b.prompt_eval_count} tok, output ${b.eval_count} tok @ ${(b.eval_count / (b.eval_duration / 1e9)).toFixed(1)} tok/s`);

[s] = await get('/api/pull', { method: 'POST', body: '{}' });
check(s === 403, 'POST /api/pull blocked (403)');
[s] = await get('/api/ps');
check(s === 403, 'GET /api/ps blocked (403)');
