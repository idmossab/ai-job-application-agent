// Endpoint smoke test. Run from inside the n8n container to prove n8n can reach the bridge:
//   docker exec -i ai-job-agent-n8n node - < bridge/smoke-test.mjs
const BASE = process.env.BRIDGE_URL || 'http://career-ops-bridge:3000';
const get = async (p, init) => { const r = await fetch(BASE + p, init); return [r.status, await r.json()]; };
const check = (ok, msg) => { if (!ok) { console.error('FAIL', msg); process.exit(1); } console.log('ok  ', msg); };

let [s, b] = await get('/health');
check(s === 200 && b.status === 'ok', 'GET /health');
[s, b] = await get('/capabilities');
check(s === 200 && b.readOnly && b.endpoints.length === 3 && b.careerOps.version, `GET /capabilities (career-ops ${b.careerOps?.version})`);
[s, b] = await get('/test-jobs');
check(s === 200 && b.fictional && b.count === 3 && new Set(b.jobs.map((j) => j.id)).size === 3, 'GET /test-jobs returns 3 fictional jobs');
[s] = await get('/nope');
check(s === 404, 'unknown path -> 404');
[s] = await get('/health', { method: 'POST' });
check(s === 405, 'POST -> 405');
