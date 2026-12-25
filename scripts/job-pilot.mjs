#!/usr/bin/env node
// Real job discovery pilot. Reuses career-ops adapters (read-only import from CAREER_OPS_DIR).
// Sources: Bundesagentur für Arbeit (API), Arbeitnow (feed), small boards (BOARDS) and employer career boards (ATS, career-ops registry);
// which boards are usable and which refuse automated access: docs/discovery-sources.md.
// Only search keywords leave this machine; no candidate data is sent. Descriptions are untrusted text.
// Env: CAREER_OPS_DIR, PILOT_PROFILE ("email-marketing,fullstack" -> config/discovery/<name>.json; default: those with an approved CV profile;
//      each job goes to its best profile),
//      PILOT_OUT, PILOT_LIMIT (150, shared fairly between the profiles), PILOT_SOURCES ("arbeitsagentur,join", default all),
//      PILOT_DAYS (30), PILOT_MAX_AGE_DAYS (90), PILOT_KEYWORDS ("a|b", overrides the profile), PILOT_PERSONIO_BOARDS
//      (0=off), PILOT_ATS_MINUTES (8, employer boards per run; the next run continues where this one stopped)
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProfile, bestProfile, duplicateOf, companyKey, normTitle, city, patientRobots } from './discovery.mjs';

const env = process.env;
const CO = env.CAREER_OPS_DIR || join(env.HOME, 'Desktop/career-ops');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LF = env.LOCAL_FILES || join(ROOT, 'local-files');
const OUT = env.PILOT_OUT || join(LF, 'jobs/pilot-jobs-v2.json');
const HISTORY = env.PILOT_HISTORY || join(LF, 'imports/applications.json');
const LIMIT = Number(env.PILOT_LIMIT || 150);
const DAYS = Number(env.PILOT_DAYS || 30);
const PERSONIO_BOARDS = Number(env.PILOT_PERSONIO_BOARDS ?? Infinity);
const ATS_MINUTES = Number(env.PILOT_ATS_MINUTES || 8);
const MAX_AGE_DAYS = Number(env.PILOT_MAX_AGE_DAYS || 90);
// Default: every discovery profile whose CV profile is approved (an unreviewed CV gets no discovery slots); PILOT_PROFILE overrides.
const cvApproved = (id) => { try { return JSON.parse(readFileSync(join(LF, 'profiles', id + '.json'), 'utf8')).meta.status === 'approved'; } catch { return false; } };
const PROF_IDS = env.PILOT_PROFILE ? env.PILOT_PROFILE.split(',').map((s) => s.trim()) : ['email-marketing', 'fullstack'].filter(cvApproved);
if (!PROF_IDS.length) throw new Error('no discovery profile with an approved CV profile');
const PROFS = PROF_IDS.map(loadProfile);
const PROF = PROFS[0]; // duplicate and history keys only (same duplicate rules in every profile)
const KEYWORDS = env.PILOT_KEYWORDS ? env.PILOT_KEYWORDS.split('|') : [...new Set(PROFS.flatMap((p) => p.keywords))];
const partTimeTitle = (t) => /teilzeit|part[\s-]?time/i.test(t) && !/vollzeit|full[\s-]?time/i.test(t);

const imp = (p) => import(join(CO, p));
const ba = (await imp('providers/arbeitsagentur.mjs')).default;
const arbeitnow = (await imp('providers/arbeitnow.mjs')).default;
const { makeHttpCtx, sleep } = await imp('providers/_http.mjs');
const { htmlToText } = await imp('providers/_html-to-text.mjs');
const { isJobPosting, flattenJsonLd } = await imp('providers/_json-ld.mjs');
const { robotsAllows } = await imp('robots-check.mjs');
const ctx = makeHttpCtx();
const norm = (u) => ctx.normalizePostingUrl(u);
const appId = (u) => 'APP-' + createHash('sha256').update(u.trim()).digest('hex').slice(0, 10).toUpperCase();
const text = (s) => (s ? htmlToText(String(s), { cap: Infinity }).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '') : null);
const now = () => new Date().toISOString();

// An email counts only if the sentence before it says to send an application there.
export function applicationEmail(t) {
  for (const m of String(t || '').matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) {
    const before = t.slice(Math.max(0, m.index - 120), m.index);
    if (/bewerb|unterlagen|lebenslauf|\bcv\b|resume|application|apply/i.test(before)
      && /senden|schicken|richten|übermitteln|bewerben sie sich|per e-?mail|send|submit|apply|e-?mail an|an:/i.test(before)) return m[0].replace(/\.$/, '');
  }
  return null;
}
console.assert(applicationEmail('Bitte senden Sie Ihre Bewerbung an jobs@example.de.') === 'jobs@example.de');
console.assert(applicationEmail('Wir freuen uns über die Bewerbung von Menschen. Kontakt zu uns: hr@example.de') === null);

// History: Applied is blocked; unsent rows may come back as EXISTING_UNSENT under their original ID.
const history = new Map();
for (const r of JSON.parse(readFileSync(HISTORY, 'utf8'))) history.set(norm(r['Job URL']), r);
const historyById = new Map([...history.values()].map((r) => [r['Application ID'], r]));
const lookup = (url) => history.get(norm(url)) || historyById.get(appId(url)) || null;
// Same company, title and city as a history row but a different URL: flagged only (history has no description to confirm).
const historyLike = (j) => [...history.values()].find((r) => companyKey(PROF, r.Company) === companyKey(PROF, j.company)
  && normTitle(r['Job Title']) === normTitle(j.title) && city(r.Location) === city(j.location)) || null;

// Jobs that already have a Gmail draft are not in the history until they are sent: the same vacancy from another source is flagged.
const drafted = (() => { try { return readdirSync(join(LF, 'delivery/drafts')).filter((f) => /^APP-[0-9A-F]{10}-v\d+\.json$/.test(f)).map((f) => {
  const [, id, v] = /^(APP-[0-9A-F]{10})-(v\d+)/.exec(f);
  let job = {}; try { job = JSON.parse(readFileSync(join(LF, 'applications', id, v, 'cover-letter.json'), 'utf8')).job; } catch {} // still drafted, company unknown
  return { application_id: id, ...job };
}); } catch { return []; } })();

const stats = {};
const S = (src) => (stats[src] ??= { listed: 0, relevant_titles: 0, applied_blocked: 0, not_open: 0, not_relevant: 0, part_time: 0, verified_open: 0 });
const results = new Map(); // normalized URL -> job (no duplicates)
const dupLog = { confirmed: [], potential: [] };

function relevantTitle(src, title) {
  if (!PROFS.some((p) => !p.re.exclude.test(title) && p.re.prefilter.test(title))) return false;
  S(src).relevant_titles++;
  return true;
}

function add(src, job) {
  const s = S(src);
  const { prof, rel } = bestProfile(PROFS, job);
  if (!rel.keep) { s.not_relevant++; return; }
  if (partTimeTitle(job.title)) { s.part_time++; return; }
  if (job.published_date && Date.now() - Date.parse(job.published_date) > MAX_AGE_DAYS * 864e5) { s.too_old = (s.too_old || 0) + 1; return; }
  const h = lookup(job.job_url);
  if (h && h['Application Status'] === 'Applied') { s.applied_blocked++; return; }
  const key = norm(job.job_url);
  if (results.has(key)) return;
  const email = applicationEmail(job.description);
  const like = h ? null : historyLike(job);
  const rec = {
    status_label: h ? 'EXISTING_UNSENT' : 'NEW',
    application_id: h ? h['Application ID'] : appId(job.job_url),
    ...job,
    application_email: email,
    application_method: email ? 'email' : job.application_method,
    discovery_profile: prof.profile,
    relevance_score: rel.score,
    relevance_match: rel.match,
    relevance_reasons: rel.reasons,
    manual_review: rel.review,
    ...(like && { possible_history_match: { application_id: like['Application ID'], status: like['Application Status'] } }),
    fetched_at: now(),
  };
  for (const d of drafted) if (d.company && d.application_id !== rec.application_id && companyKey(PROF, d.company) === companyKey(PROF, rec.company)) // any job there: a human decides on a second application
    (rec.possible_duplicates ??= []).push({ application_id: d.application_id, company: d.company, reason: 'Gmail draft exists' });
  for (const [k, other] of results) {
    const d = duplicateOf(PROF, rec, other);
    if (!d) continue;
    const ref = (r) => ({ application_id: r.application_id, job_id: r.job_id, company: r.company, location: r.location, job_url: r.job_url, similarity: d.similarity });
    if (d.level === 'potential') {
      (rec.possible_duplicates ??= []).push(ref(other)); (other.possible_duplicates ??= []).push(ref(rec));
      dupLog.potential.push(`${rec.application_id} ~ ${other.application_id} (${d.similarity})`);
      continue;
    }
    // Confirmed: keep the record with a historical ID (else the first seen); the other becomes a duplicate posting.
    const [keep, drop] = rec.status_label === 'EXISTING_UNSENT' && other.status_label !== 'EXISTING_UNSENT' ? [rec, other] : [other, rec];
    const { duplicate_postings: carried = [], ...dropRest } = drop;
    // The other posting may know the employer's own page or the application address.
    keep.employer_links = [...new Set([...(keep.employer_links || []), ...(drop.employer_links || []), drop.employer_url, drop.source in ATS ? drop.job_url : null].filter(Boolean))];
    if (!keep.application_email && drop.application_email) Object.assign(keep, { application_email: drop.application_email, application_method: 'email' });
    keep.duplicate_postings = [...(keep.duplicate_postings || []), ref(dropRest), ...carried];
    dupLog.confirmed.push(`${keep.application_id} <- ${drop.application_id} (${d.similarity})`);
    if (keep === rec) { results.delete(k); results.set(key, rec); }
    return;
  }
  s.verified_open++;
  results.set(key, rec);
}

// Page and detail cache: an unchanged posting is fetched once, so more sources fit into one run. pool = relevant jobs of rotated
// employer boards (a board is not read every day), cursor = next board per ATS. Public posting data only.
const CACHE = env.PILOT_CACHE || join(LF, 'jobs/discovery-cache.json');
const cache = { pages: {}, pool: {}, cursor: {}, ...(() => { try { return JSON.parse(readFileSync(CACHE, 'utf8')); } catch { return {}; } })() };
const DAY = 864e5, TTL = 7; // days; the live listing proves that a cached posting is still open
async function cached(key, load, ttl = TTL) {
  const c = cache.pages[key];
  if (c && Date.now() - c.at < ttl * DAY) return c.v;
  const v = await load();
  if (v) cache.pages[key] = { at: Date.now(), v };
  return v;
}

// Robots-respecting access (fail-closed) for pages, feeds and board APIs. A refusal is never worked around.
const robots = patientRobots(robotsAllows, (ms) => sleep(ms, ctx));
const guard = (fn) => async (url, opts) => {
  const g = await robots(url);
  if (!g.allowed) throw Object.assign(new Error(`blocked: ${g.code}`), { robots: true });
  return fn(url, opts);
};
const gctx = { ...ctx, fetchJson: guard(ctx.fetchJson), fetchText: guard(ctx.fetchText), fetchResponse: guard(ctx.fetchResponse) };
const gone = (e) => [404, 410].includes(e?.status);
// JobPosting JSON-LD gives the full description; null when absent, unreachable or disallowed; an expired posting when the page is gone.
const jobPosting = (url, ttl) => cached(url, async () => {
  const html = await gctx.fetchText(url, { redirect: 'error', timeoutMs: 15_000 }).catch((e) => (gone(e) ? { gone: true } : null));
  if (html?.gone) return { validThrough: '1970-01-01' };
  for (const m of (html || '').matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const p = flattenJsonLd(JSON.parse(m[1])).find(isJobPosting);
      if (p) return Object.fromEntries(['title', 'description', 'datePosted', 'validThrough', 'employmentType', 'jobLocation', 'hiringOrganization'].map((k) => [k, p[k]]));
    } catch {}
  }
  return null;
}, ttl);
const ldValidNow = (p) => !p.validThrough || new Date(p.validThrough) >= new Date();
const ldTime = (p) => [].concat(p.employmentType || []).join(',').toUpperCase();

// One posting page -> raw job; null (and counted) when it is closed, part-time, abroad or unreadable.
async function fromPage(src, { url, title, company, location, id, method }, ttl) {
  const p = await jobPosting(url, ttl), s = S(src);
  if (!p) { s.unverified = (s.unverified || 0) + 1; return null; } // no JSON-LD or fetch failed: not proof of closure
  if (!ldValidNow(p)) { s.not_open++; return null; }
  if (/PART_TIME/.test(ldTime(p)) && !/FULL_TIME/.test(ldTime(p))) { s.part_time++; return null; }
  const addr = [].concat([].concat(p.jobLocation || [])[0]?.address || [])[0] || {}, country = addr.addressCountry?.name || addr.addressCountry;
  if (country && !/^(DE|DEU|Deutschland|Germany)$/i.test(country)) { s.abroad = (s.abroad || 0) + 1; return null; }
  const org = p.hiringOrganization || {};
  return {
    job_id: `${src}:${id || new URL(url).pathname.split('/').filter(Boolean).pop()}`, company: org.name || company || null, title: p.title ? text(p.title) : title,
    location: location || addr.addressLocality || null, country: country ? 'Germany' : null,
    description: text(p.description), description_complete: !!p.description, job_url: url, source: src,
    published_date: p.datePosted?.slice(0, 10) || null, application_method: method, contract_type: null,
    working_time: /FULL_TIME/.test(ldTime(p)) ? 'full-time' : null,
    employer_url: [org.sameAs, org.url].flat().find((u) => /^https?:\/\//.test(u || '')) || null, // official site stated by the posting
  };
}
const GERMAN_PLACE = /germany|deutschland|berlin|münchen|munich|hamburg|köln|cologne|frankfurt|stuttgart|düsseldorf|leipzig|remote/i;

// Every source returns raw jobs and never adds them itself: sources run in parallel, a failing one costs only itself, and the
// merge order below stays fixed (so the kept record of a duplicate, and its application ID, does not depend on timing).
const baDetails = (refnr) => ctx.fetchJson(`https://rest.arbeitsagentur.de/jobboerse/jobsuche-service/pc/v4/jobdetails/${Buffer.from(refnr).toString('base64url')}`,
  { headers: { 'X-API-Key': 'jobboerse-jobsuche', accept: 'application/json' }, redirect: 'error', timeoutMs: 12_000 });
// Closed only on proof (gone or expired); an unreachable page proves nothing.
const closed = async (j) => {
  if (j.source === 'arbeitsagentur') return baDetails(j.job_id.split(':').slice(1).join(':')).then(() => false, gone);
  return gctx.fetchText(j.job_url, { timeoutMs: 15_000 }).then((h) => { const m = /"validThrough"\s*:\s*"([^"]+)"/.exec(h); return !!m && Date.parse(m[1]) < Date.now() - DAY; }, gone);
};
const SOURCES = {
  // Bundesagentur für Arbeit: list via adapter (max 100 per keyword), detail API = liveness + full description.
  async arbeitsagentur(out) {
    const s = S('arbeitsagentur'), list = await ba.fetch({ name: 'pilot', arbeitsagentur: { keywords: KEYWORDS, days: DAYS, size: 100, angebotsart: [1] } }, ctx);
    s.listed = list.length;
    const queue = [...list];
    await Promise.all([1, 2].map(async () => { while (queue.length) {
      const j = queue.shift();
      if (!relevantTitle('arbeitsagentur', j.title)) continue;
      if (lookup(j.url)?.['Application Status'] === 'Applied') { s.applied_blocked++; continue; }
      const refnr = decodeURIComponent(j.url.split('/').pop()).replaceAll('%2F', '/');
      const d = await cached(j.url, async () => {
        await sleep(250, ctx);
        const get = () => baDetails(refnr);
        const x = await get().catch((e) => (e?.status ? null : get().catch(() => { s.unverified = (s.unverified || 0) + 1; s.not_open--; return null; }))); // network error: retried once, never counted as closed
        return x?.referenznummer === refnr && x.stellenangebotsTitel ? x : null; // career-ops liveness rule
      });
      if (!d) { s.not_open++; continue; }
      if (d.arbeitszeitVollzeit === false) { s.part_time++; continue; }
      const land = d.stellenlokationen?.[0]?.adresse?.land;
      // externeURL: the employer's own posting when BA mirrors it (an aggregator copy is dropped later by the verifier).
      const external = [d.allianzpartnerUrl, d.externeURL].find((u) => u && !/arbeitsagentur\.de/.test(u)) || null;
      out.push({
        job_id: `arbeitsagentur:${refnr}`, company: d.firma || j.company || null, title: d.stellenangebotsTitel, location: j.location || null,
        country: land ? (/^deutschland$/i.test(land) ? 'Germany' : land) : null, description: text(d.stellenangebotsBeschreibung),
        description_complete: true, job_url: j.url, source: 'arbeitsagentur', published_date: d.datumErsteVeroeffentlichung || null,
        application_method: external ? `external: ${external}` : 'arbeitsagentur.de (Bewerben on the posting)',
        contract_type: { UNBEFRISTET: 'permanent', BEFRISTET: 'fixed-term' }[d.vertragsdauer] || null,
        working_time: d.arbeitszeitVollzeit === true ? 'full-time' : null,
        agency: d.istPrivateArbeitsvermittlung === true || d.istArbeitnehmerUeberlassung === true,
      });
    } }));
  },
  // Arbeitnow: all feed pages (adapter cap 5 x 100); listed in the live feed = open. Feed text is capped at 4000 chars,
  // so the posting page's JSON-LD is used for the complete description when robots allow it.
  async arbeitnow(out) {
    const s = S('arbeitnow'), list = await arbeitnow.fetch({ name: 'Arbeitnow', max_pages: 5 }, ctx);
    s.listed = list.length;
    for (const j of list) {
      if (!relevantTitle('arbeitnow', j.title) || !GERMAN_PLACE.test(j.location)) continue;
      if (!bestProfile(PROFS, j).rel.keep) { s.not_relevant++; continue; } // feed text prefilter; re-scored on the full text
      const p = await jobPosting(j.url);
      out.push({
        job_id: `arbeitnow:${j.externalId}`, company: j.company || null, title: j.title, location: j.location || null, country: null,
        description: text(p?.description) || j.description || null, description_complete: !!p?.description || (j.description || '').length < 3900,
        job_url: j.url, source: 'arbeitnow', published_date: j.postedAt ? new Date(j.postedAt).toISOString().slice(0, 10) : null,
        application_method: 'arbeitnow.com (apply via the posting)', contract_type: null,
        working_time: p ? (/FULL_TIME/.test(ldTime(p)) ? 'full-time' : /PART_TIME/.test(ldTime(p)) ? 'part-time' : null) : null,
      });
    }
  },
};

// Small job boards with a public feed, sitemap or list page. robots.txt and terms were read on 2026-12-19; boards that refuse
// automated access are listed in docs/discovery-sources.md and stay out.
const slugTitle = (u) => decodeURIComponent(new URL(u).pathname.split('/').filter(Boolean).pop()).replace(/-/g, ' ');
const unxml = (t) => htmlToText(t.replace(/<!\[CDATA\[|\]\]>/g, ''), { cap: 300 });
const BOARDS = {
  greenjobs: { lists: ['https://www.greenjobs.de/angebote/neueste.html?feed=atom'], parse: (x) => [...x.matchAll(/<entry>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<link href="([^"]+)"/g)]
    .map((m) => ({ title: unxml(m[1]), url: m[2].replace(/&amp;/g, '&'), id: /id=(\d+)/.exec(m[2])?.[1] })) },
  goodjobs: { lists: ['https://goodjobs.eu/sitemap/jobs-sitemap.xml'], parse: (x) => [...x.matchAll(/<loc>\s*(https:\/\/goodjobs\.eu\/jobs\/[^<\s]+)/g)].map((m) => ({ url: m[1], title: slugTitle(m[1]) })) },
  omr: { lists: ['https://omr.com/de/jobs-hr/jobs'], parse: (x) => [...new Set([...x.matchAll(/"(\/de\/jobs-hr\/jobs\/[a-z0-9-]+)"/g)].map((m) => 'https://omr.com' + m[1]))].map((url) => ({ url, title: slugTitle(url) })) },
  berlinstartupjobs: { lists: ['https://berlinstartupjobs.com/engineering/feed/', 'https://berlinstartupjobs.com/marketing/feed/'],
    parse: (x) => [...x.matchAll(/<item>\s*<title>([\s\S]*?)<\/title>\s*<link>([^<]+)<\/link>/g)].map((m) => ({ title: unxml(m[1]).split(' // ')[0], company: unxml(m[1]).split(' // ')[1], url: m[2].trim() })) },
};
for (const [src, b] of Object.entries(BOARDS)) SOURCES[src] = async (out) => {
  const items = [];
  for (const u of b.lists) { items.push(...b.parse(await gctx.fetchText(u, { redirect: 'error', timeoutMs: 20_000 }))); await sleep(1000, ctx); }
  if (!items.length) throw new Error('list has no postings: page format changed?');
  S(src).listed = items.length;
  for (const it of items) {
    if (!relevantTitle(src, it.title)) continue;
    if (!cache.pages[it.url]) await sleep(1000, ctx);
    const j = await fromPage(src, { ...it, method: `${new URL(it.url).host} (apply via the posting)` });
    if (j) out.push(j);
  }
};

// Employer career boards from the career-ops registry, German employers only (legal form or .de in the entry), boards retired by
// policy skipped. Each run reads as many boards as fit into ATS_MINUTES and the next run continues there.
const retryable = (e) => e?.status === 429 || e?.status === 403;
const boardsOf = (ats) => {
  const dir = join(CO, 'employers/boards', ats);
  return readdirSync(dir).filter((f) => f.endsWith('.ndjson')).sort()
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
    .filter((b) => !b.retired && !(ats === 'personio' && b.region) && (/gmbh|\bag\b|deutschland|germany|\bkg\b|\bse\b|e\.\s?v\./i.test(b.name) || /\.de\b/.test(b.careers_url)));
};
const ATS = { join: 2, greenhouse: 1, workable: 1, lever: 1, personio: 2, recruitee: 1, teamtailor: 1 }; // parallel boards per vendor
const TENANT_HOSTS = new Set(['personio', 'recruitee', 'teamtailor']); // one host name per employer: many DNS lookups, read after everything else
const ABROAD = /schweiz|switzerland|suisse|österreich|austria|zürich|zurich|basel|bern\b|genf|wien\b|vienna|graz\b|linz\b/i;
for (const [ats, width] of Object.entries(ATS)) SOURCES[ats] = async (out) => {
  const s = S(ats), provider = (await imp(`providers/${ats}.mjs`)).default, boards = boardsOf(ats), start = (cache.cursor[ats] || 0) % (boards.length || 1);
  const max = Math.min(boards.length, ats === 'personio' ? PERSONIO_BOARDS : Infinity), until = Date.now() + ATS_MINUTES * 6e4, hits = [], read = new Set();
  let next = 0, streak = 0;
  await Promise.all(Array.from({ length: width }, async () => {
    while (next < max && Date.now() < until && !s.rate_limited && streak < 10) {
      const b = boards[(start + next++) % boards.length];
      const jobs = await provider.fetch({ name: b.name, careers_url: b.careers_url, provider: ats }, gctx)
        .catch((e) => { if (retryable(e)) s.rate_limited = true; else { s.boards_failed = (s.boards_failed || 0) + 1; s.last_failure = String(e?.message || e).slice(0, 120); } streak++; return null; });
      if (jobs) { streak = 0; read.add(b.careers_url); s.listed += jobs.length; hits.push(...jobs.filter((j) => relevantTitle(ats, j.title)).map((j) => ({ ...j, board: b.careers_url }))); }
      await sleep(500, ctx);
    }
  }));
  Object.assign(s, { boards_scanned: next, boards_total: boards.length });
  if (streak >= 10) { s.error = `stopped after ${streak} failed boards in a row`; next = Math.max(0, next - streak); } // these boards are read again next time
  cache.cursor[ats] = boards.length ? (start + next) % boards.length : 0;
  const method = `company career page (${ats})`;
  for (const h of hits) {
    const feed = text(h.description) || '';
    const page = feed.length >= 300 && feed.length < 3900 ? null : await fromPage(ats, { url: h.url, title: h.title, company: h.company, location: h.location, id: `${new URL(h.url).host.split('.')[0]}:${h.url.split('/').pop().split('?')[0]}`, method });
    // The vendor API's own text is enough when the page is not readable; its location must look German then.
    const local = !ABROAD.test(h.location || '') && (GERMAN_PLACE.test(h.location || '') || germanPosting({ description: feed }));
    if (!page && feed.length >= 300 && !local) { s.abroad = (s.abroad || 0) + 1; continue; }
    const j = page || (feed.length >= 300 ? { job_id: `${ats}:${h.url.split('/').slice(-2).join(':').split('?')[0]}`, company: h.company || null, title: h.title, location: h.location || null, country: null,
      description: feed, description_complete: feed.length < 3900, job_url: h.url, source: ats, published_date: h.postedAt ? new Date(h.postedAt).toISOString().slice(0, 10) : null,
      application_method: method, contract_type: null, working_time: null } : null);
    if (!j) continue;
    out.push(j);
    if (bestProfile(PROFS, j).rel.keep) cache.pool[j.job_url] = { job: j, board: h.board, seen: Date.now() };
  }
  // Boards not read today: their known relevant jobs stay for 14 days while the posting page (re-read daily) is still open.
  const poolUntil = Date.now() + 3 * 6e4; // slow pages must not eat the step timeout; the rest stays in the pool
  for (const [url, e] of Object.entries(cache.pool)) {
    if (e.job.source !== ats || out.some((j) => j.job_url === url)) continue;
    const listed = read.has(e.board) && hits.some((h) => h.url === url); // read today and still listed, but its page failed above
    if ((read.has(e.board) && !listed) || Date.now() - e.seen > 14 * DAY) { delete cache.pool[url]; continue; }
    if (Date.now() > poolUntil) continue;
    const unread = s.unverified || 0;
    if (!(await fromPage(ats, { url, method }, 1))) { if ((s.unverified || 0) === unread) delete cache.pool[url]; continue; } // unreachable proves nothing: left out today, tried again tomorrow
    s.carried_over = (s.carried_over || 0) + 1; out.push(e.job);
  }
};

const wanted = env.PILOT_SOURCES ? env.PILOT_SOURCES.split(',') : Object.keys(SOURCES).filter((x) => x !== 'personio' || PERSONIO_BOARDS > 0);
const raw = Object.fromEntries(wanted.map((x) => [x, []]));
// Three groups, few sources at a time: the search API's keyword burst and the hundreds of employer host names would otherwise starve
// DNS for everything else (a home router answers one lookup after the other).
const group = (x) => (['arbeitsagentur', 'arbeitnow'].includes(x) ? 0 : TENANT_HOSTS.has(x) || x === 'join' ? 2 : 1);
const pool = async (list, width, fn) => { const q = [...list]; await Promise.all(Array.from({ length: width }, async () => { while (q.length) await fn(q.shift()); })); };
for (const n of [0, 1, 2]) await pool(wanted.filter((x) => group(x) === n), n === 2 ? 4 : 2, async (src) => {
  const t0 = Date.now();
  try { await SOURCES[src](raw[src]); } catch (e) { S(src).error = String(e?.message || e).slice(0, 200); } // jobs found before the failure are kept
  S(src).seconds = Math.round((Date.now() - t0) / 1000);
});
for (const src of wanted) for (const j of raw[src]) add(src, j);
if (wanted.every((x) => S(x).error)) throw new Error('every source failed: the previous job file is kept');
for (const [k, v] of Object.entries(cache.pages)) if (Date.now() - v.at > TTL * DAY) delete cache.pages[k];
mkdirSync(dirname(CACHE), { recursive: true, mode: 0o700 });
writeFileSync(CACHE + '.tmp', JSON.stringify(cache), { mode: 0o600 }); renameSync(CACHE + '.tmp', CACHE);

// Prefer: titles in the profile's `title.priority` (fullstack: junior/entry level), then German postings in Germany, application email, permanent, email-specific title, then most recent.
function germanPosting(j) { return j.country === 'Germany' || /\b(und|wir|ihre|deine|sie)\b/i.test(j.description || ''); }
const entry = (j) => PROFS.find((p) => p.profile === j.discovery_profile)?.re.priority.test(j.title || '');
// Postings that demand 3+ years end up last: matching rejects them anyway (max_mandatory_experience_years = 2).
const tooSenior = (j) => /(mindestens|min\.|at least|minimum( of)?)\s*([3-9]|1\d)\s*\+?\s*(jahre|years)/i.test(j.description || '');
const rank = (j) => (entry(j) ? 1000 : 0) - (tooSenior(j) ? 5000 : 0) + (j.application_email ? 100 : 0) + j.relevance_score * 10 + (germanPosting(j) ? 5 : 0) + (j.contract_type === 'permanent' ? 1 : 0);
const all = [...results.values()];
const byRank = (a, b) => rank(b) - rank(a) || String(b.published_date).localeCompare(String(a.published_date));
// Fair share per profile first (scores of different profiles are not comparable), then free slots by rank.
const share = Math.ceil(LIMIT / PROFS.length), sorted = all.sort(byRank);
const picked = PROFS.flatMap((p) => sorted.filter((j) => j.discovery_profile === p.profile).slice(0, share));
const jobs = [...picked, ...sorted.filter((j) => !picked.includes(j))].slice(0, LIMIT).sort(byRank);
// Jobs of the Email Verification tab (Workflow 16) and applications with documents but no Gmail draft yet stay in the dataset, also when
// today's lists or the limit miss them (Workflow 11 revokes the approval of a missing job): up to 30 days, or until the posting is closed.
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const prepared = (() => { try { return readdirSync(join(LF, 'applications')); } catch { return []; } })().filter((id) => !drafted.some((d) => d.application_id === id));
const keepOpen = new Set([...(readJson(env.PILOT_MANUAL || join(LF, 'jobs/manual-verification.json'))?.open || []), ...prepared]);
if (keepOpen.size) for (const j of [...all, ...(readJson(OUT)?.jobs || [])]) {
  if (!keepOpen.has(j.application_id) || jobs.some((x) => x.application_id === j.application_id) || lookup(j.job_url)?.['Application Status'] === 'Applied') continue;
  if (all.includes(j)) { jobs.push(j); continue; }
  const since = j.carried_since || now();
  if (Date.now() - Date.parse(since) < 30 * DAY && !(await closed(j))) jobs.push({ ...j, carried_since: since });
}
const summary = {
  total_unique_open: all.length, saved: jobs.length,
  new: jobs.filter((j) => j.status_label === 'NEW').length, existing_unsent: jobs.filter((j) => j.status_label === 'EXISTING_UNSENT').length,
  applied_blocked: Object.values(stats).reduce((n, s) => n + s.applied_blocked, 0),
  with_application_email: jobs.filter((j) => j.application_email).length,
  incomplete_descriptions: jobs.filter((j) => !j.description_complete).length,
  direct: jobs.filter((j) => j.relevance_match === 'direct').length, related: jobs.filter((j) => j.relevance_match === 'related').length,
  generic: jobs.filter((j) => j.relevance_match === 'generic').length, manual_review: jobs.filter((j) => j.manual_review).length,
  duplicates_confirmed: dupLog.confirmed.length, duplicates_potential: dupLog.potential.length,
  possible_history_matches: jobs.filter((j) => j.possible_history_match).length,
};
for (const j of jobs) for (const k of Object.keys(j)) j[k] ??= null;

mkdirSync(dirname(OUT), { recursive: true, mode: 0o700 });
writeFileSync(OUT + '.tmp', JSON.stringify({ generated_at: now(), discovery_profile: PROFS.map((p) => p.profile).join(','), untrusted_fields: ['description', 'title', 'company'], summary, sources: stats, duplicates: dupLog, jobs }, null, 2) + '\n', { mode: 0o600 });
renameSync(OUT + '.tmp', OUT);
console.log(JSON.stringify({ summary, sources: stats, duplicates: dupLog }, null, 1));
for (const j of jobs) console.log(`${j.status_label.padEnd(15)} ${String(j.relevance_score).padStart(3)} ${j.relevance_match.padEnd(8)} ${j.source.padEnd(14)} ${j.company} | ${j.title} | ${j.location} | ${j.published_date} | ${j.application_email || '-'} | ${j.job_url}`);
