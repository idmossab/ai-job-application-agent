// Parse the answer, verify evidence against the posting, retry once if needed, map to the legacy fields
const config = $('Configuration').first().json;
const prep = $('Prepare Chat Request').first().json;
const job = prep.job;
const norm = s => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const text = norm(job.description);
const stem = w => (w.length > 5 ? w.replace(/(en|er|es|em|e|n|s)$/, '') : w); // German inflection: mehrjährige = mehrjähriger
const tokens = new Set(text.split(' ').map(stem));
const supported = q => {
  const n = norm(q);
  if (!n) return false;
  if (text.includes(n)) return true;
  const t = n.split(' ').filter(x => x.length > 2);
  return t.length > 0 && t.filter(x => tokens.has(stem(x))).length / t.length >= 0.85;
};
const LISTS = ['responsibilities', 'mandatory_qualifications', 'preferred_qualifications', 'required_languages', 'preferred_languages', 'leadership_requirements'];

function evaluate(res) {
  if (!res || res.error || !res.message) return { ok: false, error: 'request failed: ' + JSON.stringify(res?.error || res).slice(0, 200), res };
  let data;
  try { data = JSON.parse(res.message.content); } catch (e) { return { ok: false, error: 'invalid JSON: ' + e.message, res }; }
  if (data && typeof data === 'object') {
    const asItem = x => (typeof x === 'string' ? { text: x, evidence: x } : x);
    for (const k of ['responsibilities', 'mandatory_qualifications', 'preferred_qualifications']) data[k] = Array.isArray(data[k]) ? data[k].map(asItem) : data[k];
    if (Array.isArray(data.leadership_requirements)) data.leadership_requirements = data.leadership_requirements.map(l => ({ text: l.quote ?? l.text, mandatory: !!l.mandatory, evidence: l.quote ?? l.evidence }));
  }
  if (!data || typeof data !== 'object' || LISTS.some(k => !Array.isArray(data[k]))) return { ok: false, error: 'schema mismatch', res };
  const quotes = [];
  for (const k of LISTS) for (const f of data[k]) if (k !== 'leadership_requirements' || String(f.text || f.evidence || '').trim()) quotes.push({ field: k, text: f.text || f.language, evidence: f.evidence });
  for (const k of ['mandatory_experience', 'preferred_experience']) {
    const e = data[k];
    if (!e || e.years === null || e.years === undefined) continue;
    const yearsInText = new RegExp('(?<!\\d)' + e.years + '\\s*\\+?\\s*(jahr|year)', 'i').test(job.description);
    quotes.push({ field: k, text: String(e.years), evidence: e.evidence || (yearsInText ? String(e.years) : null), verified: yearsInText });
  }
  const unsupported = quotes.filter(q => !(q.verified || supported(q.evidence)));
  const lang = q => /_languages$/.test(q.field), all = quotes.filter(q => !lang(q)).length; // languages are advisory: no retry because of them
  const support = all ? (all - unsupported.filter(q => !lang(q)).length) / all : 0;
  return { ok: true, data, unsupported, support, res };
}

let a = evaluate($input.first().json);
let retried = false;
let seconds = a.res?.total_duration ? a.res.total_duration / 1e9 : 0;
if (!a.ok || a.support < config.min_evidence_support || a.res?.done_reason === 'length') {
  retried = true;
  const req = JSON.parse(JSON.stringify(prep.request));
  req.options.temperature = 0;
  // Truncated output: retry once in compact mode (mandatory qualifications are never capped)
  if (a.res?.done_reason === 'length' || /Unterminated|Unexpected end/.test(a.error || '')) {
    req.format.properties.responsibilities.maxItems = 5;
    req.format.properties.preferred_qualifications.maxItems = 5;
    req.messages[0].content += '\nCOMPACT MODE: at most 5 responsibilities and 5 preferred qualifications, each quote max 15 words. Keep every mandatory qualification.';
  }
  try {
    const res2 = await this.helpers.httpRequest({ method: 'POST', url: config.ollama_url + '/api/chat', body: req, json: true, timeout: 300000 });
    seconds += res2?.total_duration ? res2.total_duration / 1e9 : 0;
    const b = evaluate(res2);
    if (b.ok && (!a.ok || b.support > a.support)) a = b;
  } catch (e) { a.retryError = e.message; }
}

const res = a.res || {};
const d = a.data;
const extracted = d ? {
  ...d,
  required_skills: d.mandatory_qualifications.map(q => q.text),
  preferred_skills: d.preferred_qualifications.map(q => q.text),
  minimum_experience_years: d.mandatory_experience?.years ?? null,
  required_languages: d.required_languages.map(l => l.language)
} : null;

return [{
  json: {
    jobId: job.id,
    jobLabel: job.label,
    requestOk: !!res.message,
    httpError: a.ok ? null : a.error,
    jsonValid: a.ok,
    parseError: a.ok ? null : a.error,
    retried,
    retryError: a.retryError || null,
    evidenceSupport: a.ok ? Math.round(a.support * 100) / 100 : 0,
    unsupportedFacts: a.ok ? a.unsupported : [],
    inconsistent: !a.ok || a.support < config.min_evidence_support,
    analysisIncomplete: !!job.analysisTruncated || res.done_reason === 'length' || (res.prompt_eval_count || 0) >= config.num_ctx - config.num_predict,
    promptTokens: res.prompt_eval_count ?? null,
    inferenceSeconds: Math.round(seconds * 100) / 100,
    outputTokens: res.eval_count ?? null,
    doneReason: res.done_reason ?? null,
    extracted
  }
}];