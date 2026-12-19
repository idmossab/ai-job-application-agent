// Deterministic job score /100 (no AI). Never changes the eligibility decision.
const config = $('Configuration').first().json;
const asObj = v => (typeof v === 'string' ? JSON.parse(v) : v);
const S = asObj(config.scoring);
const rules = asObj(config.matching_rules);
const prof = $('Verify CV & Build Profile').first().json;
const facts = prof.candidate_facts;
const jobsById = Object.fromEntries($('Detect Duplicates').all().map(i => [i.json.id, i.json]));

const lower = v => String(v ?? '').toLowerCase();
const normSkill = s => lower(s).replace(/e-mail/g, 'email').replace(/[-_/()]/g, ' ').replace(/\s+/g, ' ').trim();
const canon = s => Object.entries(rules.skill_aliases).filter(([, a]) => a.some(x => normSkill(s).includes(x))).map(([c]) => c);
const CEFR = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];

// Verified candidate concepts (skills + confirmed duties), each counted once
const confirmedDomains = new Set(facts.experience.jobs.filter(j => !j.pendingReview).flatMap(j => j.domains));
const cvTexts = [...Object.values(facts.skills).flat().map(s => s.name), ...facts.professional_experience.flatMap(e => e.responsibilities)];
const candConcepts = new Set(cvTexts.flatMap(canon));
if (confirmedDomains.has('Email Marketing')) candConcepts.add('email marketing');
const candLang = {};
for (const l of facts.languages) candLang[l.language] = l.cefr_level || (/native|muttersprache/i.test(l.level_text) ? 'C2' : null);

// Score a list of job skills: unique concepts, never-assumed tools count as missing
function skillShare(list) {
  const seen = new Map();
  for (const s of list || []) {
    const n = normSkill(s);
    if (rules.ignored_skill_keywords.some(k => n.includes(k))) continue;
    const tool = rules.never_assume_skills.find(t => n.includes(t));
    const c = canon(s);
    const key = tool ? 'tool:' + tool : (c[0] || n);
    const ok = !tool && c.some(x => candConcepts.has(x));
    seen.set(key, (seen.get(key) || false) || ok);
  }
  if (!seen.size) return null;
  return { score: [...seen.values()].filter(Boolean).length / seen.size, matched: [...seen].filter(([, v]) => v).map(([k]) => k), missing: [...seen].filter(([, v]) => !v).map(([k]) => k.replace('tool:', '')) };
}

function band(score) { return S.bands.find(b => score >= b.min).label; }

function scoreJob(r) {
  const ai = r.extracted || {};
  const d = r.decision;
  const job = jobsById[r.jobId] || {};
  const text = lower(job.title + ' ' + job.description);
  const parts = {};

  // 1. Responsibilities: job category in confirmed experience + concepts in the job text covered by the CV
  const rel = d.relevantExperience;
  const an = r.analysis || {};
  const respList = an.responsibilities || [];
  const withC = respList.filter(x => x.credit !== null);
  parts.responsibilities = respList.length ? withC.reduce((s, x) => s + x.credit, 0) / (withC.length + 0.5 * (respList.length - withC.length)) : null;

  // 2. Required skills (unique concepts)
  const itemsScore = list => { const xs = (list || []).filter(q => q.credit !== null); if (!xs.length) return null; return { score: xs.reduce((s, q) => s + q.credit, 0) / xs.length, matched: xs.filter(q => q.credit > 0).map(q => q.text + (q.status === 'partial' ? ' (partial)' : '')), missing: xs.filter(q => q.credit < 1).map(q => q.text) }; };
  const req = itemsScore(an.mandatory);
  parts.required_skills = req ? req.score : 0; // no checkable requirement = no evidence: never normalized away (100 from one duty)

  // 3. Relevant experience
  const exp = r.ruleBased.experience;
  const years = rel.confirmedMonths / 12;
  if (exp.status === 'mandatory_min') parts.experience = exp.mandatoryMin === 0 ? 1 : Math.min(1, years / exp.mandatoryMin);
  else if (exp.status === 'entry_level') parts.experience = 1;
  else if (exp.status === 'preferred_only' && exp.preferredMin) parts.experience = Math.min(1, years / exp.preferredMin);
  else parts.experience = null;

  // 4. Languages: unknown candidate level gets no credit, unknown job level gets half
  const reqLangs = r.ruleBased.languages.filter(l => !l.preferred);
  // Advisory only: a language gap never lowers the score (shown as a warning instead).
  if (reqLangs.length && S.languages_advisory !== true) {
    parts.languages = reqLangs.reduce((sum, l) => {
      const have = candLang[l.language];
      if (!have) return sum;
      if (!l.cefr) return sum + 0.5;
      const gap = CEFR.indexOf(l.cefr) - CEFR.indexOf(have);
      return sum + (gap <= 0 ? 1 : gap === 1 ? 0.5 : 0);
    }, 0) / reqLangs.length;
  } else parts.languages = null;

  // 5. Preferred skills
  const pref = itemsScore(an.preferred);
  parts.preferred_skills = pref ? pref.score : null;

  // 6. Contract and location preferences
  const sub = [];
  if (ai.contract_type) sub.push(S.preferences.contract_keywords.some(k => lower(ai.contract_type).includes(k)) && !S.preferences.avoid_contract_keywords.some(k => lower(ai.contract_type).includes(k)) ? 1 : 0);
  if (S.preferences.country_keywords.some(k => text.includes(k))) sub.push(1);
  parts.contract_location = sub.length ? sub.reduce((a, b) => a + b, 0) / sub.length : null;

  // Normalize over the criteria that exist in this job
  const present = Object.keys(S.weights).filter(k => parts[k] !== null && parts[k] !== undefined);
  const wSum = present.reduce((s, k) => s + S.weights[k], 0);
  const total = wSum ? Math.round(present.reduce((s, k) => s + S.weights[k] * parts[k], 0) / wSum * 100) : 0;
  const breakdown = Object.fromEntries(Object.keys(S.weights).map(k => [k, parts[k] === null || parts[k] === undefined ? 'n/a' : Math.round(parts[k] * S.weights[k] * 10) / 10 + '/' + S.weights[k]]));
  return { total, band: band(total), breakdown, normalizedOver: wSum, matching: [...(req?.matched || []), ...(pref?.matched || []).map(s => s + ' (preferred)')], missing: [...(req?.missing || []), ...(pref?.missing || []).map(s => s + ' (preferred)')] };
}

function recommend(decision, sc) {
  if (decision === 'REJECT') return 'Rejected (mandatory rule, score ignored)';
  if (decision === 'MANUAL REVIEW') return 'Manual review (score for information only)';
  if (S.queue_bands.includes(sc.band)) return sc.band + ': may enter the preparation queue after human approval';
  return sc.band + ': not queued';
}

// Self-test of the scoring helpers (boundaries and override)
const selfTest = {
  bands: [[85, 'Strong Match'], [84, 'Good Match'], [75, 'Good Match'], [74, 'Manual Review'], [60, 'Manual Review'], [59, 'Low Match'], [0, 'Low Match']].every(([s, b]) => band(s) === b),
  rejectOverride: recommend('REJECT', { band: 'Strong Match' }).startsWith('Rejected'),
  manualOverride: recommend('MANUAL REVIEW', { band: 'Strong Match' }).startsWith('Manual review'),
  weightsSum100: Object.values(S.weights).reduce((a, b) => a + b, 0) === 100
};

return $input.all().map((i, n) => {
  const r = i.json;
  const sc = scoreJob(r);
  return { json: { ...r, score: { ...sc, recommendation: recommend(r.decision.decision, sc) }, ...(n === 0 ? { scoringSelfTest: selfTest } : {}) } };
});