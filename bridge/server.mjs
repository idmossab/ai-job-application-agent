// career-ops bridge: a small read-only HTTP API for n8n. No dependencies, no shell, GET only.
import { createServer } from 'node:http';
import { readFile, access, constants } from 'node:fs/promises';
import { join } from 'node:path';

const PORT = Number(process.env.PORT || 3000);
const CAREER_OPS_DIR = process.env.CAREER_OPS_DIR || '/career-ops';
const TEST_JOBS_FILE = process.env.TEST_JOBS_FILE || new URL('./fixtures/test-jobs.json', import.meta.url).pathname;
// Files the bridge may read, relative to CAREER_OPS_DIR. Each must also be mounted in compose.yaml.
const EXPOSED_FILES = (process.env.EXPOSED_FILES || 'VERSION').split(',').map((s) => s.trim()).filter(Boolean);
const ENDPOINTS = ['/health', '/capabilities', '/test-jobs'];

async function readable(rel) {
  try { await access(join(CAREER_OPS_DIR, rel), constants.R_OK); return true; } catch { return false; }
}

const routes = {
  '/health': async () => ({ status: 'ok', service: 'career-ops-bridge', time: new Date().toISOString() }),
  '/capabilities': async () => {
    const version = (await readFile(join(CAREER_OPS_DIR, 'VERSION'), 'utf8').catch(() => '')).split('#')[0].trim();
    return {
      service: 'career-ops-bridge',
      readOnly: true,
      endpoints: ENDPOINTS,
      careerOps: {
        version: version || null,
        files: Object.fromEntries(await Promise.all(EXPOSED_FILES.map(async (f) => [f, await readable(f)]))),
      },
      features: { realJobSearch: false, writes: false, shellExecution: false },
    };
  },
  '/test-jobs': async () => {
    const jobs = JSON.parse(await readFile(TEST_JOBS_FILE, 'utf8'));
    return { fictional: true, count: jobs.length, jobs };
  },
};

function send(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://bridge').pathname;
  const handler = routes[path];
  if (!handler) return send(res, 404, { error: 'not found' });
  if (req.method !== 'GET') { res.setHeader('allow', 'GET'); return send(res, 405, { error: 'method not allowed' }); }
  try {
    send(res, 200, await handler());
  } catch (err) {
    console.error(path, err);
    send(res, 500, { error: 'internal error' }); // never leak paths or stack traces
  }
});

server.listen(PORT, () => console.log(`career-ops-bridge listening on ${PORT}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
