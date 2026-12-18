// Duplicate detection: IDs, URLs, source job IDs, company aliases and description similarity
const c = $('Configuration').first().json;
const asObj = v => (typeof v === 'string' ? JSON.parse(v) : v);
const D = asObj(c.duplicate_rules);
const discovery = $input.first().json._discoveryDuplicates || null;
const jobs = $input.all().map(i => { const { _inputTotal, _invalid, _filteredOut, _dataset, _discoveryDuplicates, ...j } = i.json; return j; });
// Compare only the core posting text: drop application, contact and legal boilerplate
const BOILER = new RegExp(D.boilerplate_pattern, 'i');
const coreText = s => String(s).split(/(?<=[.!?])\s+|\n+/).filter(x => !BOILER.test(x)).join(' ');
const lower = s => String(s ?? '').toLowerCase();
const normUrl = u => lower(u).replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
const company = s => {
  const n = lower(s);
  for (const [alias, variants] of Object.entries(D.company_aliases)) if (variants.some(v => n.includes(v))) return alias;
  return n.replace(/\b(gmbh|ag|se|kg|ohg|co|mbh|ug|kgaa|ltd|inc)\b|&/g, ' ').replace(/[^a-zäöüß0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
};
const normTitle = s => lower(s).replace(/\(?\s*[mwd]\s*\/\s*[mwd]\s*\/\s*[mwd]\s*\)?/g, '').replace(/[^a-zäöüß0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const shingles = s => { const w = lower(s).replace(/[^a-zäöüß0-9 ]/g, ' ').split(/\s+/).filter(Boolean); const set = new Set(); for (let i = 0; i + 2 < w.length; i++) set.add(w.slice(i, i + 3).join(' ')); return set; };
const jac = (a, b) => { let n = 0; for (const x of a) if (b.has(x)) n++; return n / ((a.size + b.size - n) || 1); };
const sh = jobs.map(j => shingles(coreText(j.description)));

// Discovery duplicate lists (generic: any entry naming two application IDs)
const discPairs = [];
for (const kind of ['confirmed', 'potential']) for (const e of ((discovery || {})[kind] || [])) { const ids = JSON.stringify(e).match(/APP-[A-Z0-9]+/g) || []; if (ids.length >= 2) discPairs.push({ kind, ids: ids.slice(0, 2) }); }
const discoveryPair = (x, y) => (discPairs.find(p => p.ids.includes(x) && p.ids.includes(y)) || {}).kind || null;
const confirmed = [];
const potential = [];
for (let i = 0; i < jobs.length; i++) for (let k = i + 1; k < jobs.length; k++) {
  const a = jobs[i], b = jobs[k];
  const reasons = [];
  if (a.application_id === b.application_id) reasons.push('same application_id');
  if (normUrl(a.job_url) === normUrl(b.job_url)) reasons.push('same URL');
  if (a.job_id === b.job_id) reasons.push('same source job_id');
  const sim = Math.round(jac(sh[i], sh[k]) * 100) / 100;
  const sameCompany = company(a.company) === company(b.company);
  const sameTitle = normTitle(a.title) === normTitle(b.title);
  const sameLocation = lower(a.location) === lower(b.location);
  if (!reasons.length && sameCompany && sameTitle && sameLocation && sim >= D.confirm_same_context_similarity) reasons.push('same company alias, title and location + core text similarity ' + sim);
  const disc = discoveryPair(a.application_id, b.application_id);
  if (!reasons.length && disc === 'confirmed') reasons.push('confirmed by discovery');
  const pair = { a: a.application_id, b: b.application_id, companies: [a.company, b.company], titles: [a.title, b.title], sameCompany, sameTitle, similarity: sim, reasons };
  if (reasons.length) confirmed.push(pair);
  else if (disc === 'potential' || (sameCompany && (sameTitle || sim >= D.review_similarity)) || sim >= D.confirm_similarity) potential.push(pair);
}

// Keep the historical record (EXISTING_UNSENT) as primary, otherwise the first one
const byId = Object.fromEntries(jobs.map(j => [j.application_id, j]));
const removed = new Map();
for (const p of confirmed) {
  const [x, y] = [byId[p.a], byId[p.b]];
  const primary = (y.status_label === 'EXISTING_UNSENT' && x.status_label !== 'EXISTING_UNSENT') ? y : x;
  const dup = primary === x ? y : x;
  if (!removed.has(dup.application_id)) removed.set(dup.application_id, { ...dup, duplicateOf: primary.application_id, reasons: p.reasons, similarity: p.similarity });
}
const kept = jobs.filter(j => !removed.has(j.application_id)).map(j => ({
  ...j,
  potentialDuplicates: potential.filter(p => p.a === j.application_id || p.b === j.application_id)
    .map(p => ({ other: p.a === j.application_id ? p.b : p.a, similarity: p.similarity, sameTitle: p.sameTitle }))
}));
return kept.map((j, i) => ({ json: { ...j, ...(i === 0 ? { _duplicates: [...removed.values()].map(({ description, ...d }) => d), _potentialPairs: potential } : {}) } }));