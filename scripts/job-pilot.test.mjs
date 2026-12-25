// Offline check of scripts/job-pilot.mjs with a fake career-ops directory (fictional employers, no network).
// Usage: node scripts/job-pilot.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const T = mkdtempSync(join(tmpdir(), 'pilot-')), CO = join(T, 'co');
const put = (f, t) => { mkdirSync(dirname(join(CO, f)), { recursive: true }); writeFileSync(join(CO, f), t); };
const DESC = 'Entwicklung von REST APIs mit Java, Spring Boot, TypeScript, React und PostgreSQL im Backend.';
put('providers/arbeitsagentur.mjs', `export default { fetch: async () => { throw new Error('HTTP 503'); } };`);
put('providers/arbeitnow.mjs', `export default { fetch: async () => [1, 2].map((n) => ({ externalId: n, title: n === 1 ? 'Full Stack Developer' : 'Junior Backend Developer', company: 'Feed ' + n + ' GmbH', location: 'Berlin', url: 'https://feed.example/' + n, description: ${JSON.stringify(DESC)} + ' Thema ' + n })) };`);
// One job per board; the company on board 1 also posts the job of "Feed 1 GmbH" with an employer address.
put('providers/join.mjs', `import { appendFileSync } from 'node:fs';
export default { fetch: async (e) => { appendFileSync(process.env.READS, e.name + '\\n'); if (e.name.includes('Kaputt')) throw new Error('HTTP 500'); return [{ title: 'Full Stack Developer', company: e.name, location: 'Berlin', url: 'https://ats.example/' + e.name.split(' ')[1] }]; } };`);
put('providers/_http.mjs', `export const sleep = async () => {};
export const makeHttpCtx = () => ({ normalizePostingUrl: (u) => u, fetchJson: async () => null, fetchResponse: async () => null, fetchText: async (u) => {
  const n = u.split('/').pop(), feed1 = n === '1', ld = { '@type': 'JobPosting', title: 'Full Stack Developer', datePosted: new Date().toISOString(),
    description: ${JSON.stringify(DESC)} + (feed1 ? ' Thema 1' : ' Ganz eigene Aufgaben Nummer ' + n + ' rund um Logistik' + n + ' Planung' + n + ' Lager' + n + ' Versand' + n) , hiringOrganization: { name: feed1 ? 'Feed 1 GmbH' : 'Board ' + n + ' GmbH', sameAs: 'https://firma' + n + '.example' }, jobLocation: { address: { addressCountry: 'DE', addressLocality: 'Berlin' } } };
  if (process.env.DOWN === n) throw new Error('getaddrinfo EAI_AGAIN');
  if (process.env.GONE === n) throw Object.assign(new Error('HTTP 410'), { status: 410 });
  if (process.env.CLOSED === n) ld.validThrough = '2020-01-01';
  return u.startsWith('https://ats.example/') ? '<script type="application/ld+json">' + JSON.stringify(ld) + '</script>' : ''; } });`);
put('providers/_html-to-text.mjs', 'export const htmlToText = (s) => String(s);');
put('providers/_json-ld.mjs', `export const flattenJsonLd = (x) => [x]; export const isJobPosting = (x) => x['@type'] === 'JobPosting';`);
put('robots-check.mjs', `export const robotsAllows = async (u) => ({ allowed: !u.endsWith('/4'), code: 'robots_disallowed' });`);
put('employers/boards/join/a.ndjson', [1, 2, 3, 4].map((n) => ({ name: `Board ${n} GmbH` })).concat({ name: 'Board 9 GmbH', retired: true }, { name: 'Board 8 Inc' }, { name: 'Kaputt GmbH' })
  .map((b) => JSON.stringify({ ...b, careers_url: 'https://join.com/companies/' + b.name.replace(/ /g, '-') })).join('\n'));
writeFileSync(join(T, 'history.json'), '[]');
const READS = join(T, 'reads'), OUT = join(T, 'jobs.json'), CACHE = join(T, 'cache.json');
const pilot = (env = {}) => { writeFileSync(READS, ''); const r = spawnSync(process.execPath, [new URL('./job-pilot.mjs', import.meta.url).pathname], { encoding: 'utf8', timeout: 60_000,
  env: { ...process.env, CAREER_OPS_DIR: CO, LOCAL_FILES: join(T, 'lf'), PILOT_HISTORY: join(T, 'history.json'), PILOT_MANUAL: join(T, 'none.json'), PILOT_OUT: OUT, PILOT_CACHE: CACHE, PILOT_PROFILE: 'fullstack', PILOT_SOURCES: 'arbeitsagentur,arbeitnow,join', READS, ...env } });
  return { code: r.status, err: r.stderr, reads: readFileSync(READS, 'utf8').trim().split('\n').filter(Boolean), ...(r.status === 0 ? JSON.parse(readFileSync(OUT, 'utf8')) : {}) }; };
try {
  // A failing source or board costs only itself; retired and non-German boards are never read; robots.txt refusals are respected.
  const a = pilot();
  assert.equal(a.code, 0, a.err);
  assert.match(a.sources.arbeitsagentur.error, /503/); assert.equal(a.sources.join.boards_failed, 1); assert.equal(a.sources.join.unverified, 1);
  assert.deepEqual(a.reads.sort(), ['Board 1 GmbH', 'Board 2 GmbH', 'Board 3 GmbH', 'Board 4 GmbH', 'Kaputt GmbH']);
  // Same vacancy on the feed and on the employer's board: one job, which keeps the employer links.
  const dup = a.jobs.find((j) => j.company === 'Feed 1 GmbH');
  assert.equal(a.jobs.filter((j) => j.company === 'Feed 1 GmbH').length, 1); assert.equal(dup.source, 'arbeitnow');
  assert.deepEqual(dup.employer_links.sort(), ['https://ats.example/1', 'https://firma1.example']);
  assert.equal(a.jobs[0].title, 'Junior Backend Developer', 'junior titles first');
  assert.deepEqual(a.jobs.map((j) => j.company).sort(), ['Board 2 GmbH', 'Board 3 GmbH', 'Feed 1 GmbH', 'Feed 2 GmbH']);

  // Rotation: the cursor decides where the next run starts; known jobs of unread boards stay until their page closes.
  const c = JSON.parse(readFileSync(CACHE, 'utf8')); assert.equal(c.cursor.join, 0); // all 5 boards read: back at the start
  for (const e of Object.values(c.pool)) e.board = 'https://join.com/companies/not-read-today';
  for (const p of Object.values(c.pages)) p.at -= 2 * 864e5;
  writeFileSync(CACHE, JSON.stringify(c));
  put('providers/join.mjs', 'export default { fetch: async () => [] };');
  // An unreachable page is not a closed one: left out today, back when it can be read again.
  const down = pilot({ DOWN: '2' }); assert.deepEqual(down.jobs.map((j) => j.company).filter((x) => /Board/.test(x)), ['Board 3 GmbH']);
  const aged = JSON.parse(readFileSync(CACHE, 'utf8')); for (const p of Object.values(aged.pages)) p.at -= 2 * 864e5; writeFileSync(CACHE, JSON.stringify(aged));
  // Also when its board was read and still lists it; a page that is gone (HTTP 410) or a job no longer listed leaves the pool.
  const state = readFileSync(CACHE, 'utf8'), pooled = () => Object.keys(JSON.parse(readFileSync(CACHE, 'utf8')).pool).map((u) => u.split('/').pop()).sort();
  const withBoard = (n) => { const x = JSON.parse(state); x.pages = {}; x.pool['https://ats.example/' + n].board = 'https://join.com/companies/Board-2-GmbH'; writeFileSync(CACHE, JSON.stringify(x)); };
  assert.ok(pooled().includes('2') && pooled().includes('3'));
  pilot({ GONE: '3' }); assert.ok(!pooled().includes('3')); assert.ok(pooled().includes('2'));
  withBoard(2); pilot(); assert.ok(!pooled().includes('2'), 'read today, not listed');
  put('providers/join.mjs', `export default { fetch: async (e) => (e.name === 'Board 2 GmbH' ? [{ title: 'Full Stack Developer', company: e.name, location: 'Berlin', url: 'https://ats.example/2' }] : []) };`);
  withBoard(2); pilot({ DOWN: '2' }); assert.ok(pooled().includes('2'), 'read today and listed, page unreachable');
  put('providers/join.mjs', 'export default { fetch: async () => [] };'); writeFileSync(CACHE, state);
  const b = pilot({ CLOSED: '3' });
  assert.equal(b.sources.join.carried_over, 2); assert.deepEqual(b.jobs.map((j) => j.company).filter((x) => /Board/.test(x)), ['Board 2 GmbH'], 'closed posting dropped');

  // Jobs waiting for a manual e-mail check stay in the dataset although today's lists miss them, until the posting is closed.
  const keep = join(T, 'manual.json'), kept = b.jobs.find((j) => /Board 2/.test(j.company)).application_id; writeFileSync(keep, JSON.stringify({ open: [kept] }));
  const drop = JSON.parse(readFileSync(CACHE, 'utf8')); drop.pool = {}; writeFileSync(CACHE, JSON.stringify(drop));
  const m = pilot({ PILOT_MANUAL: keep }); assert.ok(m.jobs.find((j) => j.application_id === kept)?.carried_since, m.err);
  // The same for an application with documents, until its Gmail draft exists.
  const lf = (p, t) => { mkdirSync(dirname(join(T, 'lf', p)), { recursive: true }); writeFileSync(join(T, 'lf', p), t); }, has = (r) => r.jobs.some((j) => j.application_id === kept);
  lf(`applications/${kept}/v1/cover-letter.json`, '{"job":{"company":"Board 2 GmbH"}}'); assert.ok(has(pilot()));
  lf(`delivery/drafts/${kept}-v1.json`, '{}'); assert.ok(has(pilot({ PILOT_MANUAL: keep }))); assert.ok(!has(pilot()));
  // An unreadable cover letter does not make the application undrafted; an applied one and one missing for 30 days are not carried.
  writeFileSync(OUT, JSON.stringify(m)); rmSync(join(T, 'lf/applications', kept, 'v1'), { recursive: true }); assert.ok(!has(pilot()));
  const old = structuredClone(m), url = m.jobs.find((j) => j.application_id === kept).job_url; old.jobs.find((j) => j.application_id === kept).carried_since = '2020-01-01T00:00:00Z';
  writeFileSync(OUT, JSON.stringify(old)); assert.ok(!has(pilot({ PILOT_MANUAL: keep })));
  writeFileSync(join(T, 'applied.json'), JSON.stringify([{ 'Job URL': url, 'Application ID': kept, 'Application Status': 'Applied', Company: 'Board 2 GmbH', 'Job Title': 'x', Location: 'Berlin' }]));
  writeFileSync(OUT, JSON.stringify(m)); assert.ok(!has(pilot({ PILOT_MANUAL: keep, PILOT_HISTORY: join(T, 'applied.json') })));
  rmSync(join(T, 'lf'), { recursive: true }); writeFileSync(OUT, JSON.stringify(m));
  assert.ok(!pilot({ PILOT_MANUAL: keep, CLOSED: '2' }).jobs.some((j) => j.application_id === kept));

  // Nothing reachable: the previous job file survives.
  const before = readFileSync(OUT, 'utf8');
  assert.notEqual(pilot({ PILOT_SOURCES: 'arbeitsagentur' }).code, 0); assert.equal(readFileSync(OUT, 'utf8'), before);
  console.log('job-pilot tests ok');
} finally { rmSync(T, { recursive: true, force: true }); }
