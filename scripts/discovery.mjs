// Deterministic, profile-driven job relevance scoring and duplicate detection. No network, no AI.
// A profile is config/discovery/<name>.json; new profiles need no code changes here.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const rx = (s) => new RegExp(s, 'i');
const rxMap = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, rx(v)]));

export function loadProfile(name = 'email-marketing') {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`invalid profile name: ${name}`);
  const p = JSON.parse(readFileSync(join(ROOT, 'config/discovery', `${name}.json`), 'utf8'));
  return {
    ...p,
    keywords: [...p.search.keywords_direct, ...p.search.keywords_related],
    re: {
      prefilter: rx(p.search.prefilter_title), direct: rx(p.title.direct), related: rx(p.title.related),
      exclude: rx(p.title.exclude), review: rx(p.title.review), priority: rx(p.title.priority || '(?!)'), leadership: rx(p.leadership), incidental: rx(p.incidental), agency: rx(p.agency_boilerplate),
      strong: rxMap(p.signals.strong), medium: rxMap(p.signals.medium), avoid: rxMap(p.avoid_focus),
      legal: new RegExp(`^(${p.duplicates.legal_forms})$`, 'i'),
    },
  };
}

// Split on sentence ends, bullets and section headers; drop contact, application and benefit segments.
const HEADERS = /(?=\b(ihre aufgaben|ihr profil|wir bieten|das bieten wir|was wir bieten|your tasks|your profile|what we offer|benefits|aufgaben|anforderungen|requirements|responsibilities)\b)/i;
export function dutyText(prof, description, { dropAgency = false } = {}) {
  return String(description || '')
    .split(/[.!?;•\n]+|\s[-–]\s/).flatMap((s) => s.split(HEADERS))
    .map((s) => s.trim()).filter((s) => s.length > 2)
    .filter((s) => !prof.re.incidental.test(s) && !(dropAgency && prof.re.agency.test(s)))
    .join('. ');
}

const hits = (map, text) => Object.entries(map).filter(([, r]) => r.test(text)).map(([k]) => k);

export function scoreJob(prof, { title = '', description = '' }) {
  const w = prof.weights, t = prof.thresholds;
  if (prof.re.exclude.test(title)) return { keep: false, match: 'excluded', score: 0, reasons: ['seniority/type exclusion in title'] };
  const duties = dutyText(prof, description);
  const strong = hits(prof.re.strong, duties), medium = hits(prof.re.medium, duties);
  const email = strong.length * w.strong + medium.length * w.medium;
  const cls = prof.re.direct.test(title) ? 'direct' : prof.re.related.test(title) ? 'related' : 'generic';
  const avoidTitle = cls === 'direct' ? [] : hits(prof.re.avoid, title);
  const avoidDesc = hits(prof.re.avoid, duties);
  const score = (cls === 'direct' ? w.title_direct : cls === 'related' ? w.title_related : 0) + email
    - avoidTitle.length * w.avoid_title - avoidDesc.length * w.avoid_description;
  let keep, why;
  if (cls === 'direct') { keep = email >= t.direct_min_email; why = `direct title, email duties ${email}/${t.direct_min_email}`; }
  else if (cls === 'related' && !avoidTitle.length) {
    keep = email >= t.related_min_email && strong.length >= t.related_min_strong;
    why = `related title, email duties ${email}/${t.related_min_email}, strong ${strong.length}/${t.related_min_strong}`;
  } else {
    // Generalist or other-focus title: only kept when email work clearly dominates the duties.
    keep = email >= t.generic_min_email && strong.length >= t.generic_min_strong && email > avoidDesc.length * w.strong;
    why = `${avoidTitle.length ? `title focus ${avoidTitle.join('/')}` : 'generic title'}, email duties ${email}/${t.generic_min_email}, strong ${strong.length}/${t.generic_min_strong}`;
  }
  const reasons = [why];
  if (strong.length) reasons.push(`strong: ${strong.join(', ')}`);
  if (medium.length) reasons.push(`medium: ${medium.join(', ')}`);
  if (avoidDesc.length) reasons.push(`other focus: ${avoidDesc.join(', ')}`);
  // Manager titles are judged by duties: only a stated leadership duty sends them to manual review (Step 12C).
  const review = keep && prof.re.review.test(title) && prof.re.leadership.test(description);
  if (review) reasons.push('manager title with leadership duties: manual review');
  else if (keep && prof.re.review.test(title)) reasons.push('manager title, no leadership: individual contributor');
  return { keep, match: keep ? cls : 'excluded', score, reasons, review };
}

// CV selection (Step 13): the profile whose rules keep the job with the highest score; else the first profile's verdict.
export function bestProfile(profs, job) {
  const all = profs.map((prof) => ({ prof, rel: scoreJob(prof, job) }));
  const kept = all.filter((x) => x.rel.keep).sort((a, b) => b.rel.score - a.rel.score);
  return kept[0] || all[0];
}

// --- duplicates ---
export function companyKey(prof, name) {
  const alias = prof.duplicates.company_aliases[String(name).trim()];
  if (alias) return alias;
  const words = String(name || '').toLowerCase().replace(/[^\p{L}\p{N}.& ]+/gu, ' ').split(/\s+/).filter(Boolean);
  const cut = words.findIndex((x) => prof.re.legal.test(x));
  return (cut > 0 ? words.slice(0, cut) : words).join(' '); // name before the first legal form
}
export const normTitle = (t) => String(t || '').toLowerCase().replace(/\((m|w|d|f|x|div|all genders?)[^)]*\)|\b(m\/w\/d|w\/m\/d|m\/f\/d)\b/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const city = (l) => String(l || '').toLowerCase().split(/[,·(]/)[0].trim();
export function similarity(prof, a, b) {
  const set = (d) => new Set(dutyText(prof, d, { dropAgency: true }).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []);
  const A = set(a), B = set(b);
  if (!A.size || !B.size) return 0;
  let n = 0; for (const x of A) if (B.has(x)) n++;
  return n / (A.size + B.size - n);
}
// 'confirmed' needs same company key, same title and near-identical duties; 'potential' is only flagged.
export function duplicateOf(prof, a, b) {
  const sameCo = companyKey(prof, a.company) === companyKey(prof, b.company);
  const sameTitle = normTitle(a.title) === normTitle(b.title);
  const sim = similarity(prof, a.description, b.description);
  const d = prof.duplicates;
  if (sameCo && sameTitle && sim >= d.confirm_similarity) return { level: 'confirmed', similarity: +sim.toFixed(3) };
  if ((sameCo && sameTitle) || (sameTitle && sim >= d.confirm_similarity) || (sameCo && sim >= d.potential_similarity && (sim >= d.confirm_similarity || city(a.location) === city(b.location))))
    return { level: 'potential', similarity: +sim.toFixed(3) };
  return null;
}

// robots.txt verdicts with one retry after a temporary lookup failure (slow DNS). Refusals and unknown hosts are final.
export function patientRobots(robotsAllows, wait) {
  const cache = new Map(), retried = new Set();
  return async (url) => {
    const first = await robotsAllows(url, { cache });
    if (!/^robots_(timeout|unresolvable|fetch_error)$/.test(first.code) || /ENOTFOUND/.test(first.reason || '')) return first;
    await wait(5000);
    const { origin } = new URL(url);
    if (!retried.has(origin)) { retried.add(origin); cache.delete(origin); }
    return robotsAllows(url, { cache });
  };
}
