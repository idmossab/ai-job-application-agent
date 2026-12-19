#!/usr/bin/env node
// Real job discovery pilot. Reuses career-ops adapters (read-only import from CAREER_OPS_DIR).
// Sources: Bundesagentur für Arbeit (API), Arbeitnow (feed), Personio company career pages (career-ops registry).
// Only search keywords leave this machine; no candidate data is sent. Descriptions are untrusted text.
// Env: CAREER_OPS_DIR, PILOT_PROFILE ("email-marketing,fullstack" -> config/discovery/<name>.json; default: those with an approved CV profile;
//      each job goes to its best profile),
//      PILOT_OUT, PILOT_LIMIT (30, shared fairly between the profiles),
//      PILOT_DAYS (30), PILOT_MAX_AGE_DAYS (90), PILOT_KEYWORDS ("a|b", overrides the profile), PILOT_PERSONIO_BOARDS (300, 0=off)
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProfile, bestProfile, duplicateOf, companyKey, normTitle, city } from './discovery.mjs';

const env = process.env;
const CO = env.CAREER_OPS_DIR || join(env.HOME, 'Desktop/career-ops');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = env.PILOT_OUT || join(ROOT, 'local-files/jobs/pilot-jobs-v2.json');
const HISTORY = join(ROOT, 'local-files/imports/applications.json');
const LIMIT = Number(env.PILOT_LIMIT || 30);
const DAYS = Number(env.PILOT_DAYS || 30);
const PERSONIO_BOARDS = Number(env.PILOT_PERSONIO_BOARDS ?? 300);
const MAX_AGE_DAYS = Number(env.PILOT_MAX_AGE_DAYS || 90);
// Default: every discovery profile whose CV profile is approved (an unreviewed CV gets no discovery slots); PILOT_PROFILE overrides.
const cvApproved = (id) => { try { return JSON.parse(readFileSync(join(ROOT, 'local-files/profiles', id + '.json'), 'utf8')).meta.status === 'approved'; } catch { return false; } };
const PROF_IDS = env.PILOT_PROFILE ? env.PILOT_PROFILE.split(',').map((s) => s.trim()) : ['email-marketing', 'fullstack'].filter(cvApproved);
if (!PROF_IDS.length) throw new Error('no discovery profile with an approved CV profile');
const PROFS = PROF_IDS.map(loadProfile);
const PROF = PROFS[0]; // duplicate and history keys only (same duplicate rules in every profile)
const KEYWORDS = env.PILOT_KEYWORDS ? env.PILOT_KEYWORDS.split('|') : [...new Set(PROFS.flatMap((p) => p.keywords))];
const partTimeTitle = (t) => /teilzeit|part[\s-]?time/i.test(t) && !/vollzeit|full[\s-]?time/i.test(t);

const imp = (p) => import(join(CO, p));
const ba = (await imp('providers/arbeitsagentur.mjs')).default;
const arbeitnow = (await imp('providers/arbeitnow.mjs')).default;
const personio = (await imp('providers/personio.mjs')).default;
const { makeHttpCtx, sleep } = await imp('providers/_http.mjs');
const { htmlToText } = await imp('providers/_html-to-text.mjs');
const { isJobPosting, flattenJsonLd } = await imp('providers/_json-ld.mjs');
const { isPathAllowed, ROBOTS_PRODUCT_TOKEN } = await imp('robots-check.mjs');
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
    keep.duplicate_postings = [...(keep.duplicate_postings || []), ref(dropRest), ...carried];
    dupLog.confirmed.push(`${keep.application_id} <- ${drop.application_id} (${d.similarity})`);
    if (keep === rec) { results.delete(k); results.set(key, rec); }
    return;
  }
  s.verified_open++;
  results.set(key, rec);
}

// Robots-respecting page fetch: JobPosting JSON-LD gives the full description; null when absent or disallowed.
const robots = new Map();
async function jobPosting(url) {
  const u = new URL(url);
  if (!robots.has(u.host)) robots.set(u.host, await ctx.fetchText(`${u.origin}/robots.txt`, { redirect: 'error', timeoutMs: 10_000 }).catch(() => ''));
  if (!isPathAllowed(robots.get(u.host), ROBOTS_PRODUCT_TOKEN, u.pathname + u.search)) return { blocked: true };
  const html = await ctx.fetchText(url, { redirect: 'error', timeoutMs: 15_000 }).catch(() => null);
  if (!html) return null;
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { const p = flattenJsonLd(JSON.parse(m[1])).find(isJobPosting); if (p) return p; } catch {}
  }
  return null;
}
const ldValidNow = (p) => !p.validThrough || new Date(p.validThrough) >= new Date();
const ldTime = (p) => [].concat(p.employmentType || []).join(',').toUpperCase();

// 1. Bundesagentur für Arbeit: list via adapter (max 100 per keyword), detail API = liveness + full description.
// BA outage must not cost the other sources: recorded in stats.arbeitsagentur.error, run continues.
const baList = await ba.fetch({ name: 'pilot', arbeitsagentur: { keywords: KEYWORDS, days: DAYS, size: 100, angebotsart: [1] } }, ctx)
  .catch((e) => { S('arbeitsagentur').error = String(e.message).slice(0, 200); return []; });
S('arbeitsagentur').listed = baList.length;
for (const j of baList) {
  if (!relevantTitle('arbeitsagentur', j.title)) continue;
  const h = lookup(j.url);
  if (h?.['Application Status'] === 'Applied') { S('arbeitsagentur').applied_blocked++; continue; }
  const refnr = decodeURIComponent(j.url.split('/').pop()).replaceAll('%2F', '/');
  await sleep(250, ctx);
  const d = await ctx.fetchJson(`https://rest.arbeitsagentur.de/jobboerse/jobsuche-service/pc/v4/jobdetails/${Buffer.from(refnr).toString('base64url')}`,
    { headers: { 'X-API-Key': 'jobboerse-jobsuche', accept: 'application/json' }, redirect: 'error', timeoutMs: 12_000 }).catch(() => null);
  if (d?.referenznummer !== refnr || !d?.stellenangebotsTitel) { S('arbeitsagentur').not_open++; continue; } // career-ops liveness rule
  if (d.arbeitszeitVollzeit === false) { S('arbeitsagentur').part_time++; continue; }
  const land = d.stellenlokationen?.[0]?.adresse?.land;
  // externeURL: the employer's own posting when BA mirrors it (an aggregator copy is dropped later by the verifier).
  const external = [d.allianzpartnerUrl, d.externeURL].find((u) => u && !/arbeitsagentur\.de/.test(u)) || null;
  add('arbeitsagentur', {
    job_id: `arbeitsagentur:${refnr}`, company: d.firma || j.company || null, title: d.stellenangebotsTitel, location: j.location || null,
    country: land ? (/^deutschland$/i.test(land) ? 'Germany' : land) : null, description: text(d.stellenangebotsBeschreibung),
    description_complete: true, job_url: j.url, source: 'arbeitsagentur', published_date: d.datumErsteVeroeffentlichung || null,
    application_method: external ? `external: ${external}` : 'arbeitsagentur.de (Bewerben on the posting)',
    contract_type: { UNBEFRISTET: 'permanent', BEFRISTET: 'fixed-term' }[d.vertragsdauer] || null,
    working_time: d.arbeitszeitVollzeit === true ? 'full-time' : null,
    agency: d.istPrivateArbeitsvermittlung === true || d.istArbeitnehmerUeberlassung === true,
  });
}

// 2. Arbeitnow: all feed pages (adapter cap 5 x 100); listed in the live feed = open. Feed text is capped at 4000 chars,
//    so the posting page's JSON-LD is used for the complete description when robots allow it.
const anList = await arbeitnow.fetch({ name: 'Arbeitnow', max_pages: 5 }, ctx);
S('arbeitnow').listed = anList.length;
for (const j of anList) {
  if (!relevantTitle('arbeitnow', j.title) || !/germany|deutschland|berlin|münchen|munich|hamburg|köln|cologne|frankfurt|stuttgart|düsseldorf|leipzig|remote/i.test(j.location)) continue;
  if (!bestProfile(PROFS, j).rel.keep) { S('arbeitnow').not_relevant++; continue; } // feed text prefilter; re-scored on the full text
  const p = await jobPosting(j.url);
  add('arbeitnow', {
    job_id: `arbeitnow:${j.externalId}`, company: j.company || null, title: j.title, location: j.location || null, country: null,
    description: text(p?.description) || j.description || null, description_complete: !!p?.description || (j.description || '').length < 3900,
    job_url: j.url, source: 'arbeitnow', published_date: j.postedAt ? new Date(j.postedAt).toISOString().slice(0, 10) : null,
    application_method: 'arbeitnow.com (apply via the posting)', contract_type: null,
    working_time: p ? (/FULL_TIME/.test(ldTime(p)) ? 'full-time' : /PART_TIME/.test(ldTime(p)) ? 'part-time' : null) : null,
  });
}

// 3. Personio company career pages from the career-ops employer registry (German .jobs.personio.de boards).
if (PERSONIO_BOARDS > 0) {
  const dir = join(CO, 'employers/boards/personio');
  const boards = readdirSync(dir).filter((f) => f.endsWith('.ndjson')).sort()
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
    .filter((b) => !b.region).slice(0, PERSONIO_BOARDS);
  const hits = [];
  let next = 0;
  let rateLimited = false;
  // shortcut: first N registry boards in file order, 2 at a time, stops on HTTP 429; rotate or shard the list for full coverage on a VPS.
  await Promise.all(Array.from({ length: 2 }, async () => {
    while (next < boards.length) {
      const b = boards[next++];
      if (rateLimited) return;
      const jobs = await personio.fetch({ name: b.name, careers_url: b.careers_url }, ctx).catch((e) => { if (e?.status === 429) rateLimited = true; return []; });
      await sleep(500, ctx);
      S('personio').listed += jobs.length;
      hits.push(...jobs.filter((j) => relevantTitle('personio', j.title)));
    }
  }));
  S('personio').boards_scanned = next;
  S('personio').rate_limited = rateLimited;
  for (const j of rateLimited ? [] : hits) {
    const p = await jobPosting(j.url);
    if (!p) { S('personio').unverified = (S('personio').unverified || 0) + 1; continue; } // fetch failed or no JSON-LD: not proof of closure
    if (!ldValidNow(p)) { S('personio').not_open++; continue; }
    if (/PART_TIME/.test(ldTime(p)) && !/FULL_TIME/.test(ldTime(p))) { S('personio').part_time++; continue; }
    const addr = [].concat(p.jobLocation || [])[0]?.address || {};
    if (addr.addressCountry && !/^(DE|Deutschland|Germany)$/i.test(addr.addressCountry.name || addr.addressCountry)) continue;
    add('personio', {
      job_id: `personio:${new URL(j.url).host.split('.')[0]}:${j.url.split('/').pop()}`, company: j.company || null, title: j.title,
      location: j.location || addr.addressLocality || null, country: addr.addressCountry ? 'Germany' : null,
      description: text(p.description), description_complete: !!p.description, job_url: j.url, source: 'personio',
      published_date: p.datePosted?.slice(0, 10) || (j.postedAt ? new Date(j.postedAt).toISOString().slice(0, 10) : null),
      application_method: 'company career page (Personio)', contract_type: null,
      working_time: /FULL_TIME/.test(ldTime(p)) ? 'full-time' : null,
    });
    await sleep(200, ctx);
  }
}

// Prefer: titles in the profile's `title.priority` (fullstack: junior/entry level), then German postings in Germany, application email, permanent, email-specific title, then most recent.
const germanPosting = (j) => j.country === 'Germany' || /\b(und|wir|ihre|deine|sie)\b/i.test(j.description || '');
const entry = (j) => PROFS.find((p) => p.profile === j.discovery_profile)?.re.priority.test(j.title || '');
const rank = (j) => (entry(j) ? 1000 : 0) + j.relevance_score * 10 + (germanPosting(j) ? 5 : 0) + (j.application_email ? 3 : 0) + (j.contract_type === 'permanent' ? 1 : 0);
const all = [...results.values()];
const byRank = (a, b) => rank(b) - rank(a) || String(b.published_date).localeCompare(String(a.published_date));
// Fair share per profile first (scores of different profiles are not comparable), then free slots by rank.
const share = Math.ceil(LIMIT / PROFS.length), sorted = all.sort(byRank);
const picked = PROFS.flatMap((p) => sorted.filter((j) => j.discovery_profile === p.profile).slice(0, share));
const jobs = [...picked, ...sorted.filter((j) => !picked.includes(j))].slice(0, LIMIT).sort(byRank);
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
