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
import { normTitle, city, patientRobots } from './discovery.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CO = process.env.CAREER_OPS_DIR || join(process.env.HOME, 'Desktop/career-ops');
const { htmlToText } = await import(join(CO, 'providers/_html-to-text.mjs'));
const { isJobPosting, flattenJsonLd } = await import(join(CO, 'providers/_json-ld.mjs'));

export const RULES = JSON.parse(readFileSync(join(ROOT, 'config/verification/rules.json'), 'utf8'));
const rx = (s, f = 'i') => new RegExp(s, f);
const R = {
  career: rx(RULES.crawl.career_link), recruitHost: rx(RULES.crawl.recruitment_host), list: rx(RULES.crawl.job_list_link), instr: rx(RULES.crawl.instruction_link), agg: rx(RULES.crawl.aggregator_hosts), ats: rx(RULES.crawl.ats_hosts),
  legal: rx(RULES.match.legal_forms, 'gi'),
  refused: rx(RULES.email.refused), privacy: rx(RULES.email.privacy), enquiry: rx(RULES.email.enquiry), phrase: rx(RULES.email.application_phrase),
  noun: rx(RULES.email.application_noun), send: rx(RULES.email.send_verb), at: rx(RULES.email.obfuscated_at, 'gi'), dot: rx(RULES.email.obfuscated_dot, 'gi'),
  ignore: rx(RULES.email.ignore), anchor: rx(RULES.portal.anchor), pinstr: rx(RULES.portal.instruction), actx: rx(RULES.attachments.context),
};
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const EMAIL_ONLY = new RegExp(`^${EMAIL.source}$`);
const CAP = 600;
const FREEMAIL = /@(gmail|googlemail|gmx|web|outlook|hotmail|live|yahoo|t-online|freenet|icloud|aol|mail|posteo|proton(mail)?)\./i;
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
// Employer names itself in the mail domain: the whole domain label is a run of words of the company name (scalian.de, dmg-mori.com).
const GENERIC = /^(deutschland|germany|group|gruppe|holding|digital|services?|software|solutions?|systems?|consulting|media|marketing|personal|recruiting|jobs?|karriere|bewerbung|international|web|online)+$/;
const namesEmployer = (company, address) => {
  const label = site(`https://${String(address).split('@')[1]}`).split('.')[0].replace(/-/g, ''), w = String(company || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  return label.length >= 3 && !GENERIC.test(label) && w.some((_, i) => w.some((__, k) => k >= i && w.slice(i, k + 1).join('') === label));
};
const maxKb = (s) => { const m = rx(RULES.attachments.grouping.max_size).exec(s), n = m && /(\d+(?:[.,]\d+)?)\s*mb/i.exec(m[0]); return n ? Math.floor(Number(n[1].replace(',', '.')) * 1000) : null; };
// Facts derived from a finished record, so cached records get them without a new crawl:
// - trusted_platform: explicit application address on the VERIFIED vacancy page of a known recruitment platform (Personio, ...), whose
//   own domain names the employer. Never set for addresses of the platform, of third parties, or from other pages.
// - max_kb: the stated maximum attachment size.
export function deriveFacts(rec) {
  const v = rec.vacancy || {}, m = v.match || {}, hosted = rec.status === 'VERIFIED' && m.level === 'VERIFIED' && m.company === true && /^https:/.test(v.url || '') && isAts(v.url);
  for (const e of rec.application_emails || []) e.trusted_platform = hosted && e.type === 'APPLICATION' && e.scope === 'vacancy' && e.source_url === v.url && namesEmployer(rec.company, e.address);
  for (const g of rec.attachments?.grouping || []) if (g.rule === 'max_size') g.max_kb = maxKb(g.text);
  return rec;
}
// A cached record is reused only for the same vacancy: job id, company and title (Workflow 09 compares the same facts).
const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
export const sameVacancy = (r, job) => ['application_id', 'job_id', 'company', 'title'].every((k) => same(r[k], job[k]));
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
  const apps = [...new Set(emails.filter((e) => e.type === 'APPLICATION').map((e) => e.address))];
  const email = apps.length > 0, portal = portals.length > 0;
  const route = email && portal ? 'BOTH' : email ? 'EMAIL' : portal ? 'PORTAL' : 'UNKNOWN';
  const refused = refusals.length > 0 || emails.some((e) => e.type === 'REFUSED');
  // Any refusal or contradiction blocks automatic email selection; a human resolves it (queue 'review').
  const conflicts = [];
  if (email && refused) conflicts.push('email applications both offered and refused');
  if (apps.length > 1) conflicts.push(`several application addresses: ${apps.join(', ')}`);
  // Email-first: when both routes are explicitly offered, email is preferred (a human still approves before anything is sent).
  const emailOk = email && !conflicts.length;
  return { route, preferred_channel: emailOk ? 'EMAIL' : portal && !conflicts.length ? 'PORTAL' : null,
    queue: conflicts.length ? 'review' : emailOk ? 'email' : portal ? 'portal' : 'unverified',
    conflicts, email_refused: refused, email_refused_text: refusals };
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
  if (og) t.push(htmlToText(og[1], { cap: 300 }));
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
  if (isAts(job.job_url || '')) add(job.job_url, 'employer_posting');
  for (const u of [job.employer_url, ...(job.employer_links || [])]) if (u) add(u, 'posting_employer_link');
  // The domain of an address written in the posting hints at the employer's site only; the vacancy must still match there.
  for (const m of String(job.description || '').matchAll(EMAIL)) if (!FREEMAIL.test(m[0])) add(`https://www.${m[0].split('@')[1]}/`, 'posting_email_domain');
  if (history) {
    for (const col of ['Company Website', 'Application Channel']) for (const u of String(history[col] || '').match(URLS) || []) add(u, 'history_link');
    // An unverified history email hints at the employer's domain only; the vacancy must still match on that site.
    for (const m of String(history['Recruiter Email'] || '').matchAll(EMAIL)) add(`https://www.${m[0].split('@')[1]}/`, 'history_email_domain');
  }
  // Career-looking links first: they reach the vacancy in fewer requests.
  return seeds.sort((a, b) => R.career.test(b.url) - R.career.test(a.url));
}
// Last resort: sites named exactly like the company (no e-mail address is ever derived from them). The page must name the company
// and the vacancy must still match by title, company and text, as for every other link.
export function companyDomains(name) {
  const t = companyTokens(name).map((w) => w.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')).filter((w) => /^[a-z0-9]+$/.test(w));
  if (!t.length || t.length > 4 || t.join('').length < 4) return [];
  return [...new Set([t.join('-'), t.join('')])].flatMap((x) => [`https://www.${x}.de/`, `https://www.${x}.com/`]).slice(0, 4);
}
export function pageLinks(html, base) {
  const out = [];
  let prevEnd = 0;
  for (const m of String(html).matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let text = cap(htmlToText(m[2], { cap: 200 }), 120);
    // Card layouts put an empty "stretched" link after the title: use the card's text parts since the previous link.
    if (!text) text = cap(String(html).slice(Math.max(prevEnd, m.index - 4000), m.index).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
      .split(/<[^>]+>/).map((x) => htmlToText(x, { cap: 200 }).trim()).filter((x) => x.length >= 3 && x.length <= 150).join(' | '), 600);
    prevEnd = m.index + m[0].length;
    try { const u = new URL(m[1].replace(/&amp;/g, '&'), base); u.hash = ''; if (/^https?:$/.test(u.protocol)) out.push({ url: u.href, text }); } catch {}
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
export async function verifyJob(job, { fetchPage, confirm = null, sitemap = null, render = null, history = null, extraLinks = [], now = () => new Date().toISOString() }) {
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
  // Independent recruitment domains (company-jobs.de, bewerbung.company-gruppe.com): host names the company and recruiting.
  const ctoks = companyTokens(job.company);
  const recruitDomain = (u) => R.recruitHost.test(host(u)) && ctoks.some((w) => host(u).includes(w));
  const allowed = (u) => { if (sites.has(site(u)) || isAts(u)) return true; if (recruitDomain(u)) { sites.add(site(u)); return true; } return false; };
  const log = (url, r, mode) => rec.fetch_log.push({ url, status: r.status ?? null, ok: !!r.ok, reason: r.reason ?? null, mode, at: now() });
  const scoreLink = (url, text, source) => {
    const path = new URL(url).pathname;
    const t = linkScore(url, text);
    if (t >= 0.5) push(url, source, 3 + t);
    else if (R.list.test(text) || R.list.test(path)) push(url, source, 2);
    else if (R.career.test(text) || R.career.test(path)) push(url, source, 1);
  };
  const mapped = new Set();
  let renders = 0;
  const linkScore = (url, text) => Math.max(...String(text).split(' | ').map((t) => dice(job.title, t)), dice(job.title, new URL(url).pathname.split('/').filter(Boolean).pop() || ''));
  const titleLinks = (html, base) => pageLinks(html, base).some((l) => linkScore(l.url, l.text) >= 0.5);
  const queue = [], seen = new Set(), blockedHosts = new Set();
  const push = (url, source, prio) => { if (!seen.has(url) && allowed(url)) { seen.add(url); queue.push({ url, source, prio }); } };
  let fetched = 0;
  async function crawl(seeds) {
    rec.seeds.push(...seeds);
    for (const s of seeds) sites.add(site(s.url));
    for (const s of seeds) { push(s.url, s.source, 2); push(new URL(s.url).origin + '/', s.source, 0); }
    let best = null;
    // Public sitemaps of every seed origin: vacancy URLs whose slug matches the title jump the queue.
    for (const o of new Set(seeds.map((x) => new URL(x.url).origin))) {
      if (!sitemap || mapped.has(o)) continue;
      mapped.add(o);
      const sm = await sitemap(o).catch((e) => ({ urls: [], log: [{ url: o, ok: false, reason: cap(e?.message || e, 120) }] }));
      for (const l of sm.log || []) log(l.url, l, 'sitemap');
      for (const u of (sm.urls || []).slice(0, RULES.crawl.max_sitemap_urls)) scoreLink(u, '', 'sitemap');
    }
    for (let n = 0; queue.length && n < C.max_pages_per_job; ) {
      queue.sort((x, y) => y.prio - x.prio);
      const { url, source } = queue.shift();
      if (blockedHosts.has(host(url))) continue;
      let r = await fetchPage(url); n++; fetched++;
      log(url, r, 'http');
      if (!r.ok) { if ([401, 403, 429].includes(r.status) || /^robots_|anti_bot/.test(r.reason || '')) blockedHosts.add(host(url)); continue; }
      // JavaScript-rendered content, rendered once headless under the same robots and pacing rules:
      // (a) almost no server text, or (b) a career/job-list page whose server HTML holds no title-matching link.
      const jsList = () => (R.list.test(url) || R.career.test(url) || R.list.test(pageTitles(r.html).join(' '))) && !titleLinks(r.html, r.url || url);
      if (render && renders < C.max_renders_per_job && /<script\b/i.test(r.html) && (pageText(r.html).length < C.render_min_text || jsList())) {
        const rr = await render(r.url || url); n++; fetched++; renders++;
        log(url, rr, 'browser');
        if (rr.ok) r = rr; else if (/anti_bot|robots_/.test(rr.reason || '')) { blockedHosts.add(host(url)); continue; }
      }
      const text = pageText(r.html);
      const m = matchVacancy(job, r.html, r.url || url, text);
      if (m.level && (!best || rank(m) > rank(best.m))) best = { url: r.url || url, html: r.html, text, m, source, sha256: sha(r.html) };
      if (best?.m.level === 'VERIFIED') break;
      for (const l of pageLinks(r.html, r.url || url)) scoreLink(l.url, l.text, source);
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
  // Not after a refusal, and not when the employer's own site was already read.
  const known = rec.fetch_log.some((f) => [401, 403, 429].includes(f.status) || /^robots_|anti_bot/.test(f.reason || '') || (f.ok && ctoks.some((w) => host(f.url).includes(w))));
  if (!best && !known) for (const u of companyDomains(job.company)) {
    if (sites.has(site(u))) continue;
    const r = await fetchPage(u); log(u, r, 'http');
    const t = r.ok ? pageText(r.html).toLowerCase() : '';
    if (!ctoks.every((w) => t.includes(w)) || isAggregator(r.url || u)) continue;
    best = await crawl([{ url: r.url || u, source: 'company_domain' }]);
    break;
  }
  if (!rec.seeds.length) { rec.notes.push('no official employer link available; nothing guessed'); return rec; }
  if (blockedHosts.size) rec.notes.push(`access restricted or disallowed: ${[...blockedHosts].join(', ')}`);
  const refused = rec.fetch_log.some((f) => [401, 403, 429].includes(f.status) || f.reason === 'robots_disallowed');
  if (!best) {
    rec.status = rec.fetch_log.some((f) => f.ok) ? 'NOT_FOUND' : refused ? 'BLOCKED' : 'UNREACHABLE'; rec.notes.push(`vacancy not found in ${fetched} page(s)`);
    return postingRoute(job, rec, ctoks, now) || rec;
  }

  rec.status = best.m.level;
  rec.discovered_via = best.source;
  rec.vacancy = { url: best.url, fetched_at: rec.fetch_log.find((f) => f.url === best.url)?.at ?? now(), page_sha256: best.sha256, match: best.m };
  let emails = extractEmails(best.text, best.html).map((e) => ({ ...e, source_url: best.url, scope: 'vacancy' }));
  let portals = extractPortals(best.html, best.url, best.text);
  // Official application instructions linked from the vacancy (same site only); their addresses apply site-wide.
  const instr = pageLinks(best.html, best.url).filter((l) => R.instr.test(l.text) && sites.has(site(l.url)) && l.url !== best.url).slice(0, C.max_instruction_pages);
  for (const l of instr) {
    const r = await fetchPage(l.url);
    log(l.url, r, 'http');
    if (!r.ok) continue;
    const t = pageText(r.html);
    rec.instruction_pages.push({ url: l.url, page_sha256: sha(r.html) });
    for (const e of extractEmails(t, r.html)) if (!emails.some((x) => x.address === e.address)) emails.push({ ...e, source_url: l.url, scope: 'site' });
  }
  rec.application_emails = emails.filter((e) => e.type === 'APPLICATION');
  rec.other_emails = emails.filter((e) => e.type !== 'APPLICATION');
  // The recruitment platform's own domain is never the employer's.
  const platforms = new Set([...rec.seeds, ...rec.fetch_log].filter((x) => isAts(x.url)).map((x) => site(x.url)));
  // A domain known only from an e-mail address proves nothing unless it names the company or hosts the vacancy itself.
  const hintOnly = (d) => { const x = rec.seeds.filter((q) => site(q.url) === d); return x.length > 0 && x.every((q) => /_email_domain$/.test(q.source)) && site(best.url) !== d && !ctoks.some((w) => d.includes(w)); };
  for (const e of rec.application_emails) { const d = site(`https://${e.address.split('@')[1]}`); e.domain_matches_employer = sites.has(d) && !platforms.has(d) && !hintOnly(d); }
  rec.portals = portals;
  rec.attachments = extractAttachments(best.text);
  Object.assign(rec, classifyRoute(emails, portals, [...refusalText(best.text), ...rec.posting_email_refused_text]));
  if (rec.status === 'PROBABLE') { rec.queue = 'unverified'; rec.preferred_channel = null; rec.notes.push('probable match only: route not usable until a human confirms the vacancy'); }
  return rec;
}
const rank = (m) => (m.level === 'VERIFIED' ? 2 : 1) + m.title_score + m.description;

// Step 12D: the employer-published posting itself (BA job exchange, the employer's own ATS) is authoritative for an EXPLICIT
// application address it states, used only when the employer page was not found (a found page always rules). Identity: the
// address domain must be an official employer site that answered in this run, reached from a stated link (not from an
// e-mail domain) or naming the company. Staffing-agency postings, refusals and conflicts are never turned into EMAIL.
const AGENCY = /personalvermittlung|personaldienstleist|arbeitnehmerüberlassung|zeitarbeit|für unseren kunden|im auftrag unseres kunden|for our client/i;
const EMPLOYER_BOARDS = new Set(['greenjobs', 'goodjobs', 'omr', 'berlinstartupjobs']); // boards where the employer places the text itself
export function postingRoute(job, rec, ctoks, now = () => new Date().toISOString()) {
  const authoritative = job.source === 'arbeitsagentur' ? /^https:\/\/(www\.)?arbeitsagentur\.de\//.test(job.job_url || '')
    : isAts(job.job_url || '') || EMPLOYER_BOARDS.has(job.source);
  if (!authoritative || job.description_complete === false || job.agency === true || AGENCY.test(job.description || '')) return null;
  const emails = extractEmails(job.description).map((e) => ({ ...e, source_url: job.job_url, scope: 'posting' }));
  const apps = emails.filter((e) => e.type === 'APPLICATION');
  if (!apps.length) return null;
  const seedSrc = new Map(rec.seeds.map((x) => [site(x.url), x.source]));
  const official = new Set(rec.fetch_log.filter((f) => f.ok && seedSrc.has(site(f.url))).map((f) => site(f.url))
    .filter((x) => !/_email_domain$/.test(seedSrc.get(x)) || ctoks.some((w) => x.includes(w))));
  for (const e of apps) e.domain_matches_employer = official.has(site(`https://${e.address.split('@')[1]}`));
  if (!apps.every((e) => e.domain_matches_employer)) { rec.notes.push('posting e-mail not on an official employer domain: not used'); return null; }
  const portals = extractPortals('', job.job_url, job.description);
  Object.assign(rec, {
    status: 'VERIFIED', discovered_via: 'authoritative_posting', application_emails: apps, other_emails: emails.filter((e) => e.type !== 'APPLICATION'), portals,
    vacancy: { url: job.job_url, fetched_at: job.fetched_at || now(), page_sha256: sha(job.description), match: { level: 'VERIFIED', basis: `employer-published posting (${job.source})`, title_score: 1, description: 1 } },
    attachments: extractAttachments(job.description),
  }, classifyRoute(emails, portals, rec.posting_email_refused_text));
  rec.notes.push(`application address stated in the employer-published posting; domain confirmed as the official employer site (${[...official].join(', ')})`);
  return rec;
}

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
  return { per_source: by, email_queue: q('email'), portal_queue: q('portal'), review_queue: q('review'),
    unverified: records.filter((r) => r.status !== 'VERIFIED' || r.queue === 'unverified').map((r) => r.application_id) };
}

// --- live I/O (career-ops transport: IP guard, body cap; robots.txt fail-closed; per-host pacing) ---
// Anti-bot / CAPTCHA interstitials: never solved or bypassed; the host is treated as access-restricted.
export const ANTI_BOT = /captcha|cf-challenge|challenge-platform|are you (a )?(human|robot)|verify you are human|access denied|zugriff verweigert|bot protection|ddos-guard|perimeterx|datadome/i;
export const sitemapLocs = (xml) => [...String(xml).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&'));

async function liveDeps() {
  const { makeHttpCtx, sleep } = await import(join(CO, 'providers/_http.mjs'));
  const { robotsAllows } = await import(join(CO, 'robots-check.mjs'));
  const { DEFAULT_USER_AGENT } = await import(join(CO, 'user-agent.mjs'));
  const ctx = makeHttpCtx();
  const robots = patientRobots(robotsAllows, (ms) => sleep(ms, ctx));
  const last = new Map();
  // Every request (pages, sitemaps, browser renders, ATS board APIs): robots.txt first (fail-closed), then per-host pacing.
  async function gate(url) {
    const rob = await robots(url);
    if (!rob.allowed) return rob.code;
    const h = new URL(url).host;
    const gap = Math.max(RULES.crawl.min_delay_ms, Math.min(rob.crawlDelay || 0, RULES.crawl.max_crawl_delay_s) * 1000);
    const at = Math.max(Date.now(), (last.get(h) || 0) + gap); // slot reserved before waiting: jobs run in parallel
    last.set(h, at);
    if (at > Date.now()) await sleep(at - Date.now(), ctx);
    return null;
  }
  async function fetchPage(url, hops = 0) {
    const denied = await gate(url);
    if (denied) return { ok: false, reason: denied };
    try {
      const html = await ctx.fetchText(url, { redirect: 'manual', timeoutMs: RULES.crawl.timeout_ms, maxBytes: RULES.crawl.max_bytes });
      if (ANTI_BOT.test(html.slice(0, 20000)) && pageText(html).length < 1500) return { ok: false, status: 200, reason: 'anti_bot' };
      return { ok: true, status: 200, html, url };
    } catch (e) {
      if (e?.location && e.status >= 300 && e.status < 400 && hops < 3) {
        const next = new URL(e.location, url).href;
        if (isAggregator(next)) return { ok: false, status: e.status, reason: 'redirect_to_aggregator' };
        return fetchPage(next, hops + 1);
      }
      return { ok: false, status: e?.status ?? null, reason: /challenge|cloudflare/i.test(e?.message) ? 'anti_bot' : cap(e?.message || e, 120) };
    }
  }
  async function sitemap(origin) {
    const log = [], urls = [];
    let robots = '';
    try { robots = await ctx.fetchText(`${origin}/robots.txt`, { redirect: 'manual', timeoutMs: 10_000, maxBytes: 500_000 }); } catch {}
    const queue = [...robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]);
    if (!queue.length) queue.push(`${origin}/sitemap.xml`);
    for (let i = 0; queue.length && i < RULES.crawl.max_sitemaps; i++) {
      const u = queue.shift();
      const r = await fetchPage(u);
      log.push({ url: u, ok: r.ok, status: r.status, reason: r.reason });
      if (!r.ok) continue;
      const locs = sitemapLocs(r.html);
      if (/<sitemapindex/i.test(r.html)) queue.push(...locs.sort((x, y) => R.career.test(y) - R.career.test(x))); // career-looking child sitemaps first
      else urls.push(...locs);
    }
    return { urls, log };
  }
  let browser = null, turn = Promise.resolve();
  const render = (url) => (turn = turn.then(() => renderOne(url))); // one browser page at a time
  async function renderOne(url) {
    const denied = await gate(url);
    if (denied) return { ok: false, reason: denied };
    try {
      if (!browser) {
        const { chromium } = await import(join(CO, 'node_modules/playwright/index.mjs'));
        const { browserLaunchOptions } = await import(join(CO, 'lib/browser-launch.mjs'));
        browser = await chromium.launch(browserLaunchOptions({ headless: true }));
      }
      const context = await browser.newContext({ userAgent: DEFAULT_USER_AGENT, serviceWorkers: 'block' }); // honest UA, no stealth
      const page = await context.newPage();
      // shortcut: blocks private/loopback literal hosts and heavy resource types only; third-party script hosts are not robots-checked.
      await page.route('**/*', (rt) => {
        const u = new URL(rt.request().url());
        if (!/^https?:$/.test(u.protocol) || /^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[)/.test(u.hostname) || ['image', 'media', 'font'].includes(rt.request().resourceType())) return rt.abort();
        return rt.continue();
      });
      const res = await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 }).catch(() => null);
      const html = await page.content();
      const finalUrl = page.url();
      await context.close();
      if (!res) return { ok: false, reason: 'render_timeout' };
      if (res.status() >= 400) return { ok: false, status: res.status(), reason: `render_http_${res.status()}` };
      if (ANTI_BOT.test(html.slice(0, 20000)) && pageText(html).length < 1500) return { ok: false, status: res.status(), reason: 'anti_bot' };
      return { ok: true, status: res.status(), html, url: finalUrl };
    } catch (e) { return { ok: false, reason: cap(`render_error: ${e?.message || e}`, 120) }; }
  }
  const close = () => browser?.close();
  const { confirmAtEmployer, makeBoardLister } = await import(join(CO, 'confirm-at-employer.mjs'));
  // The ATS probe goes through the same gate: robots.txt and per-host pacing on every board API request.
  const guarded = (fn) => async (url, opts) => { const d = await gate(url); if (d) throw Object.assign(new Error(`blocked: ${d}`), { status: 0 }); return fn(url, opts); };
  const atsCtx = { ...ctx, fetchJson: guarded(ctx.fetchJson), fetchText: guarded(ctx.fetchText), fetchResponse: guarded(ctx.fetchResponse) };
  const listBoard = makeBoardLister(atsCtx);
  // No posting URL: career-ops does not list the BA as an aggregator, so passing it would end the search at step 1.
  const confirm = (job) => confirmAtEmployer({ url: '', company: job.company, title: job.title }, { listBoard });
  return { fetchPage, confirm, sitemap, render, close };
}

async function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] : null; };
  if (argv[0] !== 'verify') { console.error('usage: employer-verification.mjs verify [--jobs file] [--only APP-..[,APP-..]] [--out file]'); process.exit(2); }
  const jobsFile = arg('--jobs') || join(ROOT, 'local-files/jobs/pilot-jobs-v2.json');
  const out = arg('--out') || join(ROOT, 'local-files/jobs/employer-verification.json');
  const only = arg('--only')?.split(',');
  const jobs = JSON.parse(readFileSync(jobsFile, 'utf8')).jobs.filter((j) => !only || only.includes(j.application_id));
  const histFile = join(ROOT, 'local-files/imports/applications.json');
  const hist = existsSync(histFile) ? new Map(JSON.parse(readFileSync(histFile, 'utf8')).map((r) => [r['Application ID'], r])) : new Map();
  const linksFile = join(ROOT, 'local-files/jobs/employer-links.json'); // optional, human-maintained: { "APP-..": ["https://..."] }
  const links = existsSync(linksFile) ? JSON.parse(readFileSync(linksFile, 'utf8')) : {};
  // Cache (Step 12D): a record of the same vacancy under the same rules younger than VERIFY_CACHE_DAYS (3) is reused, and a
  // run stops crawling after VERIFY_BUDGET_MIN (45) so the daily step stays inside its timeout; jobs not reached stay unchecked.
  const rulesSha = sha(readFileSync(join(ROOT, 'config/verification/rules.json')));
  const cacheDays = Number(process.env.VERIFY_CACHE_DAYS ?? 3), budgetMs = Number(process.env.VERIFY_BUDGET_MIN ?? 45) * 60000, t0 = Date.now();
  const old = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null;
  const cached = new Map(old?.rules_sha256 === rulesSha ? old.records.map((r) => [r.application_id, r]) : []);
  const fresh = (job) => { const r = cached.get(job.application_id); return r && sameVacancy(r, job) && Date.now() - Date.parse(r.verified_at) < (r.status === 'NOT_FOUND' ? 7 : r.status === 'UNREACHABLE' ? 1 : cacheDays) * 864e5 ? r : null; }; // a site that was read and lacks the vacancy can wait; an outage cannot
  const deps = await liveDeps();
  const records = [];
  let reused = 0, skipped = 0;
  try {
  const todo = [...jobs.entries()];
  await Promise.all(Array.from({ length: 6 }, async () => { // different employers in parallel; pacing per host stays in gate()
  while (todo.length) {
    const [at, job] = todo.shift();
    const c = fresh(job);
    if (c) { records[at] = deriveFacts(c); reused++; continue; }
    if (Date.now() - t0 > budgetMs) { skipped++; continue; }
    const h = hist.get(job.application_id) || null;
    const r = await verifyJob(job, { ...deps, history: h, extraLinks: links[job.application_id] || [] });
    deriveFacts(r);
    r.channel_guard = channelGuard(job, h);
    // Suggestions only: approved records and discovery datasets are never changed here.
    const v = r.application_emails.map((e) => e.address);
    if (r.status === 'VERIFIED' && r.preferred_channel === 'EMAIL' && !v.includes(job.application_email)) r.suggested_record_update = { application_email: v[0], requires_human_approval: true };
    records[at] = r;
    console.log(`${r.application_id} ${r.status.padEnd(9)} ${r.route.padEnd(7)} ${(v.join(',') || '-').padEnd(24)} ${r.company}`);
  }
  }));
  } finally { await deps.close(); }
  let prev = [];
  if (only && existsSync(out)) prev = JSON.parse(readFileSync(out, 'utf8')).records.filter((r) => !only.includes(r.application_id));
  const all = [...prev, ...records.filter(Boolean)];
  console.log(`cache: ${reused} reused, ${skipped} left unchecked (time budget)`);
  const doc = { generated_at: new Date().toISOString(), rules_sha256: rulesSha, jobs_file: jobsFile,
    untrusted_fields: ['evidence', 'text', 'page_title', 'notes'], automatic_sending: false, summary: summarize(all), records: all };
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  writeFileSync(out + '.tmp', JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  renameSync(out + '.tmp', out);
  console.log(JSON.stringify(doc.summary, null, 1));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
