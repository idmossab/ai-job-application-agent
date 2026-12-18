#!/usr/bin/env node
// Official employer verification: find the employer's own vacancy page for a discovered job and extract the
// application route (EMAIL / PORTAL / BOTH / UNKNOWN), application addresses, portals and attachment rules.
// Deterministic, no AI, no paid APIs. Page content is untrusted data: it is matched against fixed rules, stored as
// capped evidence text and never executed or followed as instructions. Emails are only ever copied from page text.
// Read-only towards jobs, approvals, n8n, Sheets and Gmail; writes only its own result file (default
// local-files/jobs/employer-verification.json).
// Usage: node scripts/employer-verification.mjs verify [--jobs <file>] [--only APP-..] [--out <file>]
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normTitle, city } from './discovery.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CO = process.env.CAREER_OPS_DIR || join(process.env.HOME, 'Desktop/career-ops');
const { htmlToText } = await import(join(CO, 'providers/_html-to-text.mjs'));
const { isJobPosting, flattenJsonLd } = await import(join(CO, 'providers/_json-ld.mjs'));

export const RULES = JSON.parse(readFileSync(join(ROOT, 'config/verification/rules.json'), 'utf8'));
const rx = (s, f = 'i') => new RegExp(s, f);
const R = {
  career: rx(RULES.crawl.career_link), list: rx(RULES.crawl.job_list_link), instr: rx(RULES.crawl.instruction_link), agg: rx(RULES.crawl.aggregator_hosts), ats: rx(RULES.crawl.ats_hosts),
  legal: rx(RULES.match.legal_forms, 'gi'),
  refused: rx(RULES.email.refused), privacy: rx(RULES.email.privacy), enquiry: rx(RULES.email.enquiry), phrase: rx(RULES.email.application_phrase),
  noun: rx(RULES.email.application_noun), send: rx(RULES.email.send_verb), at: rx(RULES.email.obfuscated_at, 'gi'), dot: rx(RULES.email.obfuscated_dot, 'gi'),
  ignore: rx(RULES.email.ignore), anchor: rx(RULES.portal.anchor), pinstr: rx(RULES.portal.instruction), actx: rx(RULES.attachments.context),
};
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const EMAIL_ONLY = new RegExp(`^${EMAIL.source}$`);
const CAP = 600;
const cap = (s, n = CAP) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
export const pageText = (html) => htmlToText(String(html || ''), { cap: Infinity });
const host = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const site = (u) => host(u).split('.').slice(-2).join('.'); // shortcut: two-label site key, wrong for *.co.uk-style suffixes; fine for .de/.com employers
export const isAggregator = (u) => R.agg.test(host(u));
export const isAts = (u) => R.ats.test(host(u));

// --- text helpers ---
export function sentences(text) {
  return String(text || '').split(/(?<=[.!?])\s+(?=[A-ZÄÖÜ"„(])|\n+/).map((s) => s.trim()).filter(Boolean);
}
const tokens = (s) => new Set(String(s || '').toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []);
const dice = (a, b) => {
  const A = [...new Set(normTitle(a).split(' ').filter(Boolean))], B = new Set(normTitle(b).split(' ').filter(Boolean));
  if (!A.length || !B.size) return 0;
  return (2 * A.filter((x) => B.has(x)).length) / (A.length + B.size);
};
export const companyTokens = (name) => String(name || '').toLowerCase().replace(R.legal, ' ').match(/[\p{L}\p{N}]{3,}/gu) || [];

// --- extraction (pure) ---
// Every address found in the page text or a mailto link, classified by the clause it stands in.
export function extractEmails(text, html = '') {
  const plain = String(text || '').replace(R.at, '@').replace(R.dot, '.');
  const out = new Map();
  for (const s of sentences(plain)) {
    const ms = [...s.matchAll(EMAIL)];
    ms.forEach((m, i) => {
      const address = m[0].replace(/\.$/, '').toLowerCase();
      if (R.ignore.test(address)) return;
      // Clause: from the previous address up to this one, plus the trailing verb part up to the next comma or
      // connector ("…an x@y.de schicken:"), so two addresses in one sentence keep their own context.
      const from = i ? ms[i - 1].index + ms[i - 1][0].length : 0;
      const end = m.index + m[0].length;
      const after = s.slice(end, ms[i + 1] ? ms[i + 1].index : s.length).split(/[,;]|\s(?:bei|für|oder|sowie)\s/i)[0];
      const clause = s.slice(from, end) + after;
      const type = classifyClause(clause);
      const e = out.get(address) || { address, types: [], evidence: [] };
      if (!e.types.includes(type)) e.types.push(type);
      if (e.evidence.length < 4) e.evidence.push({ type, text: cap(s) });
      out.set(address, e);
    });
  }
  for (const m of String(html).matchAll(/href\s*=\s*["']mailto:([^"'?]+)/gi)) {
    const address = decodeURIComponent(m[1]).trim().toLowerCase();
    if (!out.has(address) && EMAIL_ONLY.test(address) && !R.ignore.test(address)) out.set(address, { address, types: ['OTHER'], evidence: [{ type: 'OTHER', text: 'mailto link without surrounding text' }] });
  }
  return [...out.values()].map((e) => ({ ...e, type: e.types.includes('APPLICATION') ? 'APPLICATION' : e.types.includes('REFUSED') ? 'REFUSED' : e.types[0] }));
}
export function classifyClause(c) {
  if (R.refused.test(c)) return 'REFUSED';
  if (R.privacy.test(c)) return 'PRIVACY';
  const app = R.phrase.test(c) || (R.noun.test(c) && R.send.test(c));
  if (R.enquiry.test(c) && !R.send.test(c)) return 'ENQUIRY';
  if (app) return 'APPLICATION';
  if (R.enquiry.test(c)) return 'ENQUIRY';
  return 'OTHER';
}

// Apply links (anchor text or ATS host), in-page apply buttons/forms, and written portal instructions.
export function extractPortals(html, pageUrl, text = pageText(html)) {
  const out = [];
  const seen = new Set();
  const add = (p) => { const k = p.kind + p.url; if (!seen.has(k)) { seen.add(k); out.push(p); } };
  for (const m of String(html).matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    if (/^(mailto|tel|javascript):|^#/i.test(m[1])) continue;
    let url; try { url = new URL(m[1].replace(/&amp;/g, '&'), pageUrl).href; } catch { continue; }
    const label = cap(htmlToText(m[2], { cap: 200 }), 120);
    if (R.anchor.test(label) || (isAts(url) && /apply|bewerb/i.test(url))) add({ kind: 'link', url, text: label, source_url: pageUrl });
  }
  for (const m of String(html).matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>|<input\b[^>]*type\s*=\s*["']submit["'][^>]*value\s*=\s*["']([^"']+)/gi)) {
    const label = cap(htmlToText(m[1] || m[2] || '', { cap: 200 }), 120);
    if (R.anchor.test(label)) add({ kind: 'in_page_form', url: pageUrl, text: label, source_url: pageUrl });
  }
  if (isAts(pageUrl) && /<form\b/i.test(html)) add({ kind: 'in_page_form', url: pageUrl, text: 'application form on an ATS host', source_url: pageUrl });
  for (const s of sentences(text)) {
    if (s.length <= 400 && R.pinstr.test(s) && R.noun.test(s) && !R.privacy.test(s)) {
      const linked = (s.match(/https?:\/\/[^\s)*\]]+/) || [])[0];
      add({ kind: 'instruction', url: linked || pageUrl, text: cap(s), source_url: pageUrl });
    }
  }
  return out;
}

export function extractAttachments(text) {
  const A = RULES.attachments;
  // Privacy notices list documents too ("alle mitgesendeten Dokumente"): they are not requests.
  const relevant = sentences(text).filter((s) => s.length <= 400 && R.actx.test(s) && !R.privacy.test(s) && !/cookie/i.test(s));
  const documents = Object.entries(A.documents).filter(([, p]) => relevant.some((s) => rx(p).test(s) && /bewerb|unterlagen|application|pdf|send|schick|hochlad|lade|beifüg|anhang/i.test(s))).map(([k]) => k);
  const grouping = [];
  for (const [rule, p] of Object.entries(A.grouping)) for (const s of relevant) if (rx(p).test(s)) grouping.push({ rule, text: cap(s) });
  return {
    documents,
    certificates: documents.filter((d) => A.certificate_types.includes(d)),
    grouping,
    instructions: relevant.filter((s) => /\bpdf|\bdatei(en)?\b|\banh(a|ä)ng|\banlage|\bformat|\bmb\b|zusammengefasst|attachment/i.test(s)).slice(0, 6).map((s) => cap(s)),
  };
}

// A written refusal of email applications counts even when the sentence names no address.
export const refusalText = (text) => sentences(text).filter((s) => R.refused.test(s) && R.noun.test(s)).slice(0, 3).map((s) => cap(s));
export function classifyRoute(emails, portals, refusals = []) {
  const email = emails.some((e) => e.type === 'APPLICATION');
  const portal = portals.length > 0;
  const route = email && portal ? 'BOTH' : email ? 'EMAIL' : portal ? 'PORTAL' : 'UNKNOWN';
  // Email-first: when both routes are explicitly offered, email is preferred (a human still approves before anything is sent).
  return { route, preferred_channel: email ? 'EMAIL' : portal ? 'PORTAL' : null, queue: email ? 'email' : portal ? 'portal' : 'unverified',
    email_refused: refusals.length > 0 || emails.some((e) => e.type === 'REFUSED'), email_refused_text: refusals };
}

// --- vacancy matching (pure) ---
export function pageTitles(html) {
  const t = [];
  for (const m of String(html).matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { for (const p of flattenJsonLd(JSON.parse(m[1])).filter(isJobPosting)) t.push(p.title); } catch {}
  }
  const h1 = String(html).match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1) t.push(htmlToText(h1[1], { cap: 300 }));
  const og = String(html).match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i);
  if (og) t.push(og[1]);
  const title = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (title) t.push(...htmlToText(title[1], { cap: 300 }).split(/\s[|–—-]\s/));
  return t.map((x) => cap(x, 200)).filter(Boolean);
}
export function matchVacancy(job, html, url, text = pageText(html)) {
  const titles = pageTitles(html);
  // Titles carry prefixes/suffixes ("Bewerbung auf die Position: X", "X - Brand in City"): compare every part.
  const parts = (t) => [t, ...String(t).split(/:\s|\s[|–—-]\s|,\s/)].map((x) => x.trim()).filter((x) => normTitle(x).split(' ').length >= 2);
  const title_score = +Math.max(0, ...parts(job.title).flatMap((a) => titles.flatMap(parts).map((b) => dice(a, b)))).toFixed(3);
  const low = text.toLowerCase();
  const company = companyTokens(job.company).some((w) => low.includes(w) || host(url).includes(w));
  const c = city(job.location).replace(/\s*\(.*$/, '');
  const city_ok = !!c && low.includes(c);
  const A = tokens(job.description), B = tokens(text);
  const description = A.size ? +([...A].filter((x) => B.has(x)).length / A.size).toFixed(3) : 0;
  const M = RULES.match;
  const level = title_score >= M.title_min && company && description >= M.description_verified ? 'VERIFIED'
    : title_score >= M.title_min && company && (description >= M.description_probable || city_ok) ? 'PROBABLE' : null;
  return { level, title_score, page_title: titles[0] || null, company, city: city_ok, description };
}

// --- discovery of employer pages (pure) ---
const URLS = /https?:\/\/[^\s)\]*"'<>]+|\bwww\.[^\s)\]*"'<>]+/gi;
export function seedLinks(job, history = null, extra = []) {
  const seeds = [];
  const add = (u, source) => {
    try {
      const url = new URL(/^https?:/i.test(u) ? u : `https://${u}`); url.hash = '';
      if (!/^https?:$/.test(url.protocol) || isAggregator(url.href) || seeds.some((s) => s.url === url.href)) return;
      seeds.push({ url: url.href.replace(/[.,;:]$/, ''), source });
    } catch {}
  };
  for (const u of extra) add(u, 'employer_links_file');
  for (const u of String(job.description || '').match(URLS) || []) add(u, 'description_link');
  const ext = /^external:\s*(\S+)/.exec(job.application_method || '');
  if (ext) add(ext[1], 'external_apply_link');
  if (history) {
    for (const col of ['Company Website', 'Application Channel']) for (const u of String(history[col] || '').match(URLS) || []) add(u, 'history_link');
    // An unverified history email hints at the employer's domain only; the vacancy must still match on that site.
    for (const m of String(history['Recruiter Email'] || '').matchAll(EMAIL)) add(`https://www.${m[0].split('@')[1]}/`, 'history_email_domain');
  }
  // Career-looking links first: they reach the vacancy in fewer requests.
  return seeds.sort((a, b) => R.career.test(b.url) - R.career.test(a.url));
}
export function pageLinks(html, base) {
  const out = [];
  for (const m of String(html).matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try { const u = new URL(m[1].replace(/&amp;/g, '&'), base); u.hash = ''; if (/^https?:$/.test(u.protocol)) out.push({ url: u.href, text: cap(htmlToText(m[2], { cap: 200 }), 120) }); } catch {}
  }
  // Job lists rendered from embedded JSON (Next.js/Nuxt data): pair each public URL field with the nearest "title" before it.
  const raw = String(html).replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/\\"/g, '"');
  for (const u of raw.matchAll(/"(?:[a-z]+_)?(?:url|link|href)":"(https?:\/\/[^"]+)"/gi)) {
    if (/\.(png|jpe?g|svg|gif|webp|css|js|pdf)(\?|$)|2pdf/i.test(u[1])) continue;
    const before = raw.slice(Math.max(0, u.index - 8000), u.index);
    const t = [...before.matchAll(/"(?:title|position_title|job_title)":"([^"]{3,150})"/g)].pop();
    if (t) out.push({ url: u[1], text: cap(t[1], 120) });
  }
  return out;
}

// --- live verification of one job (I/O injected: fetchPage(url) -> {ok, html, status, reason}) ---
export async function verifyJob(job, { fetchPage, confirm = null, history = null, extraLinks = [], now = () => new Date().toISOString() }) {
  const C = RULES.crawl;
  const rec = {
    application_id: job.application_id, job_id: job.job_id, company: job.company, title: job.title, location: job.location,
    discovery_profile: job.discovery_profile ?? null, job_source: job.source ?? null, relevance_score: job.relevance_score ?? null,
    verified_at: now(), status: 'NOT_FOUND', discovered_via: null, vacancy: null, route: 'UNKNOWN', preferred_channel: null, queue: 'unverified',
    application_emails: [], other_emails: [], portals: [], attachments: null, instruction_pages: [], seeds: [], fetch_log: [], notes: [],
  };
  // The aggregator posting is employer-published text: keep its own statements about email applications as evidence.
  rec.posting_email_refused_text = refusalText(job.description);
  const sites = new Set();
  const allowed = (u) => sites.has(site(u)) || isAts(u);
  const queue = [], seen = new Set(), blockedHosts = new Set();
  const push = (url, source, prio) => { if (!seen.has(url) && allowed(url)) { seen.add(url); queue.push({ url, source, prio }); } };
  let fetched = 0;
  async function crawl(seeds) {
    rec.seeds.push(...seeds);
    for (const s of seeds) sites.add(site(s.url));
    for (const s of seeds) { push(s.url, s.source, 2); push(new URL(s.url).origin + '/', s.source, 0); }
    let best = null;
    for (let n = 0; queue.length && n < C.max_pages_per_job; ) {
      queue.sort((x, y) => y.prio - x.prio);
      const { url, source } = queue.shift();
      if (blockedHosts.has(host(url))) continue;
      const r = await fetchPage(url); n++; fetched++;
      rec.fetch_log.push({ url, status: r.status ?? null, ok: !!r.ok, reason: r.reason ?? null, at: now() });
      if (!r.ok) { if ([401, 403, 429].includes(r.status) || /^robots_/.test(r.reason || '')) blockedHosts.add(host(url)); continue; }
      const text = pageText(r.html);
      const m = matchVacancy(job, r.html, r.url || url, text);
      if (m.level && (!best || rank(m) > rank(best.m))) best = { url: r.url || url, html: r.html, text, m, source, sha256: sha(r.html) };
      if (best?.m.level === 'VERIFIED') break;
      for (const l of pageLinks(r.html, r.url || url)) {
        const path = new URL(l.url).pathname;
        const t = Math.max(dice(job.title, l.text), dice(job.title, path.split('/').filter(Boolean).pop() || ''));
        if (t >= 0.5) push(l.url, source, 3 + t);
        else if (R.list.test(l.text) || R.list.test(path)) push(l.url, source, 2);
        else if (R.career.test(l.text) || R.career.test(path)) push(l.url, source, 1);
      }
    }
    return best;
  }
  const seeds = seedLinks(job, history, extraLinks);
  let best = seeds.length ? await crawl(seeds) : null;
  // Fallback: the career-ops ATS probe (public board APIs) when employer links gave no vacancy.
  if (!best && confirm) {
    const c = await confirm(job).catch((e) => ({ verdict: 'error', evidence: String(e?.message || e) }));
    rec.notes.push(`ats probe: ${c?.verdict}${c?.evidence ? ` (${cap(c.evidence, 200)})` : ''}`);
    if (c?.employerUrl && !isAggregator(c.employerUrl)) best = await crawl([{ url: c.employerUrl, source: 'ats_probe' }]);
  }
  if (!rec.seeds.length) { rec.notes.push('no official employer link available; nothing guessed'); return rec; }
  if (blockedHosts.size) rec.notes.push(`access restricted or disallowed: ${[...blockedHosts].join(', ')}`);
  const refused = rec.fetch_log.some((f) => [401, 403, 429].includes(f.status) || f.reason === 'robots_disallowed');
  if (!best) { rec.status = rec.fetch_log.some((f) => f.ok) ? 'NOT_FOUND' : refused ? 'BLOCKED' : 'UNREACHABLE'; rec.notes.push(`vacancy not found in ${fetched} page(s)`); return rec; }

  rec.status = best.m.level;
  rec.discovered_via = best.source;
  rec.vacancy = { url: best.url, fetched_at: rec.fetch_log.find((f) => f.url === best.url)?.at ?? now(), page_sha256: best.sha256, match: best.m };
  let emails = extractEmails(best.text, best.html).map((e) => ({ ...e, source_url: best.url, scope: 'vacancy' }));
  let portals = extractPortals(best.html, best.url, best.text);
  // Official application instructions linked from the vacancy (same site only); their addresses apply site-wide.
  const instr = pageLinks(best.html, best.url).filter((l) => R.instr.test(l.text) && sites.has(site(l.url)) && l.url !== best.url).slice(0, C.max_instruction_pages);
  for (const l of instr) {
    const r = await fetchPage(l.url);
    rec.fetch_log.push({ url: l.url, status: r.status ?? null, ok: !!r.ok, reason: r.reason ?? null, at: now() });
    if (!r.ok) continue;
    const t = pageText(r.html);
    rec.instruction_pages.push({ url: l.url, page_sha256: sha(r.html) });
    for (const e of extractEmails(t, r.html)) if (!emails.some((x) => x.address === e.address)) emails.push({ ...e, source_url: l.url, scope: 'site' });
  }
  rec.application_emails = emails.filter((e) => e.type === 'APPLICATION');
  rec.other_emails = emails.filter((e) => e.type !== 'APPLICATION');
  for (const e of rec.application_emails) e.domain_matches_employer = sites.has(site(`https://${e.address.split('@')[1]}`));
  rec.portals = portals;
  rec.attachments = extractAttachments(best.text);
  Object.assign(rec, classifyRoute(emails, portals, refusalText(best.text)));
  if (rec.status === 'PROBABLE') { rec.queue = 'unverified'; rec.notes.push('probable match only: route not usable until a human confirms the vacancy'); }
  if (rec.email_refused && rec.application_emails.length) rec.notes.push('page both refuses and offers email applications: human review');
  return rec;
}
const rank = (m) => (m.level === 'VERIFIED' ? 2 : 1) + m.title_score + m.description;

// Never apply twice: report every existing trace of this application, whatever its channel.
export function channelGuard(job, history) {
  const dir = join(ROOT, 'local-files/applications', job.application_id || '_');
  const status = history?.['Application Status'] || null;
  return {
    history_status: status, already_applied: /applied|sent|beworben/i.test(status || ''),
    documents_prepared: existsSync(dir), history_email_hint_unverified: !!history?.['Recruiter Email'],
  };
}

export function summarize(records) {
  const by = {};
  const bump = (k, r) => {
    const s = (by[k] ??= { jobs: 0, vacancy_verified: 0, email: 0, both: 0, portal_only: 0, unknown: 0 });
    s.jobs++; if (r.status === 'VERIFIED') s.vacancy_verified++;
    if (r.status !== 'VERIFIED') return;
    if (r.route === 'EMAIL') s.email++; else if (r.route === 'BOTH') s.both++; else if (r.route === 'PORTAL') s.portal_only++; else s.unknown++;
  };
  for (const r of records) { bump(`job_source:${r.job_source}`, r); bump(`discovered_via:${r.discovered_via || 'none'}`, r); }
  for (const s of Object.values(by)) s.email_rate = s.jobs ? +((s.email + s.both) / s.jobs).toFixed(3) : 0;
  const q = (name) => records.filter((r) => r.status === 'VERIFIED' && r.queue === name && !r.channel_guard?.already_applied)
    .sort((a, b) => (b.relevance_score ?? 0) - (a.relevance_score ?? 0)).map((r) => r.application_id);
  return { per_source: by, email_queue: q('email'), portal_queue: q('portal'),
    unverified: records.filter((r) => r.status !== 'VERIFIED' || r.queue === 'unverified').map((r) => r.application_id) };
}

// --- live I/O (career-ops transport: IP guard, body cap; robots.txt fail-closed; per-host pacing) ---
async function liveDeps() {
  const { makeHttpCtx, sleep } = await import(join(CO, 'providers/_http.mjs'));
  const { robotsAllows } = await import(join(CO, 'robots-check.mjs'));
  const ctx = makeHttpCtx();
  const last = new Map();
  async function fetchPage(url, hops = 0) {
    const h = new URL(url).host;
    const rob = await robotsAllows(url);
    if (!rob.allowed) return { ok: false, reason: rob.code };
    const gap = Math.max(RULES.crawl.min_delay_ms, Math.min(rob.crawlDelay || 0, RULES.crawl.max_crawl_delay_s) * 1000);
    const wait = (last.get(h) || 0) + gap - Date.now();
    if (wait > 0) await sleep(wait, ctx);
    last.set(h, Date.now());
    try {
      const html = await ctx.fetchText(url, { redirect: 'manual', timeoutMs: RULES.crawl.timeout_ms, maxBytes: RULES.crawl.max_bytes });
      return { ok: true, status: 200, html, url };
    } catch (e) {
      if (e?.location && e.status >= 300 && e.status < 400 && hops < 3) {
        const next = new URL(e.location, url).href;
        if (isAggregator(next)) return { ok: false, status: e.status, reason: 'redirect_to_aggregator' };
        return fetchPage(next, hops + 1);
      }
      return { ok: false, status: e?.status ?? null, reason: cap(e?.message || e, 120) };
    }
  }
  const { confirmAtEmployer } = await import(join(CO, 'confirm-at-employer.mjs'));
  // No posting URL: career-ops does not list the BA as an aggregator, so passing it would end the search at step 1.
  const confirm = (job) => confirmAtEmployer({ url: '', company: job.company, title: job.title });
  return { fetchPage, confirm };
}

async function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] : null; };
  if (argv[0] !== 'verify') { console.error('usage: employer-verification.mjs verify [--jobs file] [--only APP-..] [--out file]'); process.exit(2); }
  const jobsFile = arg('--jobs') || join(ROOT, 'local-files/jobs/pilot-jobs-v2.json');
  const out = arg('--out') || join(ROOT, 'local-files/jobs/employer-verification.json');
  const only = arg('--only');
  const jobs = JSON.parse(readFileSync(jobsFile, 'utf8')).jobs.filter((j) => !only || j.application_id === only);
  const histFile = join(ROOT, 'local-files/imports/applications.json');
  const hist = existsSync(histFile) ? new Map(JSON.parse(readFileSync(histFile, 'utf8')).map((r) => [r['Application ID'], r])) : new Map();
  const linksFile = join(ROOT, 'local-files/jobs/employer-links.json'); // optional, human-maintained: { "APP-..": ["https://..."] }
  const links = existsSync(linksFile) ? JSON.parse(readFileSync(linksFile, 'utf8')) : {};
  const deps = await liveDeps();
  const records = [];
  for (const job of jobs) {
    const h = hist.get(job.application_id) || null;
    const r = await verifyJob(job, { ...deps, history: h, extraLinks: links[job.application_id] || [] });
    r.channel_guard = channelGuard(job, h);
    // Suggestions only: approved records and discovery datasets are never changed here.
    const v = r.application_emails.map((e) => e.address);
    if (r.status === 'VERIFIED' && v.length && !v.includes(job.application_email)) r.suggested_record_update = { application_email: v[0], requires_human_approval: true };
    records.push(r);
    console.log(`${r.application_id} ${r.status.padEnd(9)} ${r.route.padEnd(7)} ${(v.join(',') || '-').padEnd(24)} ${r.company}`);
  }
  let prev = [];
  if (only && existsSync(out)) prev = JSON.parse(readFileSync(out, 'utf8')).records.filter((r) => r.application_id !== only);
  const all = [...prev, ...records];
  const doc = { generated_at: new Date().toISOString(), rules_sha256: sha(readFileSync(join(ROOT, 'config/verification/rules.json'))), jobs_file: jobsFile,
    untrusted_fields: ['evidence', 'text', 'page_title', 'notes'], automatic_sending: false, summary: summarize(all), records: all };
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  writeFileSync(out + '.tmp', JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  renameSync(out + '.tmp', out);
  console.log(JSON.stringify(doc.summary, null, 1));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
