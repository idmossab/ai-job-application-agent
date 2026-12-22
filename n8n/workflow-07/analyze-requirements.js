// Deterministic requirement analysis: sections, verified CV matching, role relevance, language conflicts
const config = $('Configuration').first().json;
const asObj = v => (typeof v === 'string' ? JSON.parse(v) : v);
const rules = asObj(config.matching_rules);
const M = asObj(config.matching_v2);
const facts = $('Verify CV & Build Profile').first().json.candidate_facts;
const jobs = Object.fromEntries($('Detect Duplicates').all().map(i => [i.json.id, i.json]));
// Step 13: role per CV profile (category label, core concepts, title pattern, experience domain); default = email marketing.
const PID = $('Verify CV & Build Profile').first().json.profileId;
const ROLE = (M.profile_roles || {})[PID] || { label: 'Email Marketing', adjacent: 'Email-adjacent', core_concepts: M.email_concepts, title_pattern: M.email_title_pattern, domain: 'Email Marketing' };

const lower = s => String(s ?? '').toLowerCase();
// Expand coordinated German compounds: "E-Mail-/Newsletter-Marketing" -> "E-Mail-Marketing / Newsletter-Marketing"
const expand = s => lower(s).replace(/([a-zäöüß]+(?:-[a-zäöüß]+)*)-\s*(\/|und|oder|bzw\.?|&)\s*([a-zäöüß]+(?:-[a-zäöüß]+)*)-([a-zäöüß]+)/g, '$1-$4 $2 $3-$4');
const normSkill = s => expand(s).replace(/e-mail/g, 'email').replace(/c\+\+/g, 'cpp').replace(/[-_/()+,.:;*]/g, ' ').replace(/\s+/g, ' ').replace(/github copilot/g, 'copilot').trim(); // Copilot is an AI tool, not Git
const esc = s => s.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
const hasAlias = (n, a) => (a.length <= 4 ? new RegExp('(^| )' + esc(a) + '($| )') : new RegExp('(^| )' + esc(a))).test(n);
const conceptsOf = s => { const n = normSkill(s); return Object.entries({ ...M.concepts, ...(M.profile_concepts || {})[PID] }).filter(([, al]) => al.some(a => hasAlias(n, a))).map(([c]) => c); };
const toolsOf = s => { const n = normSkill(s); return rules.never_assume_skills.filter(t => hasAlias(n, normSkill(t))); };
// Skills absent from the approved CV profile (matching_v2.profile_gaps, see gaps_not_in_cv): never covered by another skill of the same item, unless the item
// offers alternatives or only asks for interest.
const gapsOf = n => /(^| )(oder|or|interesse|interest|bereitschaft)( |$)/.test(n) ? [] : Object.entries((M.profile_gaps || {})[PID] || {}).filter(([, al]) => al.some(a => hasAlias(n, a))).map(([g]) => g);
const langRx = Object.values(rules.language_aliases).flat().map(a => new RegExp('(?<![a-zäöüß])' + a));
const canonLang = name => (Object.entries(rules.language_aliases).find(([, al]) => al.some(a => new RegExp('(?<![a-zäöüß])' + a).test(lower(name)))) || [name])[0];

// Verified candidate concepts: complete approved profile (skills, tools, confirmed duties)
const cvTexts = [...Object.values(facts.skills).flat().map(s => s.name), ...facts.professional_experience.flatMap(e => e.responsibilities)];
const cand = new Set(cvTexts.flatMap(conceptsOf));
const emailMonths = facts.experience.jobs.filter(j => !j.pendingReview && j.domains.includes('Email Marketing')).reduce((s, j) => s + (j.months || 0), 0);
if (emailMonths > 0) cand.add('email marketing');
// Relevant professional months for THIS role: only employment whose title is in the role's domain (e-mail marketing is never software experience).
const roleMonths = facts.experience.jobs.filter(j => !j.pendingReview && j.domains.includes(ROLE.domain)).reduce((s, j) => s + (j.months || 0), 0);
const creditOf = c => cand.has(c) ? 1 : (M.partial_credit[c] && cand.has(M.partial_credit[c].from) ? M.partial_credit[c].credit : 0);

// Section headings in the original posting
function headings(t) {
  const out = [];
  for (const [kind, list] of Object.entries(M.sections)) for (const h of list) {
    const strict = !h.includes(' ');
    const rx = new RegExp('(^|[\\s*#>|.:•-])' + esc(h) + (strict ? '(?=\\s*[:*])' : '(?=[\\s:*]|$)'), 'g');
    let m; while ((m = rx.exec(t))) out.push({ pos: m.index, kind });
  }
  return out.sort((a, b) => a.pos - b.pos);
}
const sectionAt = (hs, pos) => { let k = 'unknown'; for (const h of hs) { if (h.pos <= pos) k = h.kind; else break; } return k; };

// Step 13: education requirement vs verified completed education. No field named = any completed qualification; a named field must
// match; Master/Diplom needs more than a Bachelor; a German credential (IHK, Fachinformatiker) without "vergleichbar" is only partial.
function evalEducation(q, n) {
  const base = { text: q.text, evidence: q.evidence, status: 'education', credit: 0 };
  const done = (facts.education || []).filter(e => e.completed === true);
  if (!done.length || (/(master|diplom|promotion|phd|doktor)/.test(n) && !/(bachelor|ausbildung|vergleichbar)/.test(n))) return base;
  const fields = Object.entries(M.education_fields || {}).filter(([, rx]) => new RegExp(rx).test(n)).map(([f]) => f);
  const specific = fields.length > 0 || /(im bereich|fachrichtung|schwerpunkt|studium der|studium in|degree in|ausbildung (als|zum|zur))/.test(n);
  const hit = fields.length ? done.find(e => e.fields.some(f => fields.includes(f))) : specific ? null : done[0];
  if (!hit) return base;
  const german = /(fachinformatiker|ihk|staatlich anerkannt)/.test(n) && !/(vergleichbar|ähnlich|similar|equivalent|oder)/.test(n);
  // Grades are not in the verified facts: a grade condition is never assumed met.
  const grade = /(sehr gut|überdurchschnittlich|ausgezeichnet|hervorragend|excellent|above.average|first.class|\bnote\b|\bgpa\b)/.test(n);
  const partial = german || grade;
  return { ...base, status: partial ? 'partial' : 'education_met', credit: partial ? 0.5 : 1, matched: hit.program + (hit.zab_evaluation ? ' (ZAB evaluation)' : ' (foreign qualification)') + (grade ? '; grade not verifiable' : '') };
}

function evalItem(q) {
  const n = normSkill(q.text);
  const words = n.split(' ').length;
  if (words <= M.soft_max_words && M.soft_skill_words.some(w => n.includes(w)) && !M.hard_markers.some(h => n.includes(h))) return { text: q.text, status: 'soft', credit: null };
  if (words <= M.language_item_max_words && langRx.some(r => r.test(n)) && /(kenntnis|sprach|level|niveau|fließend|fluent|spoken|written|wort und schrift|[abc][12])/.test(n)) return { text: q.text, status: 'language', credit: null };
  if (M.education_keywords.some(k => n.includes(k))) return evalEducation(q, n);
  const concepts = conceptsOf(q.text);
  const tools = [...toolsOf(q.text), ...gapsOf(n)];
  if (!concepts.length && !tools.length && /(berufserfahrung|erfahrung|experience)/.test(n)) return { text: q.text, status: 'experience', credit: null };
  if (!concepts.length && !tools.length) return { text: q.text, evidence: q.evidence, status: 'unrecognized', credit: 0 };
  const parts = [...concepts.map(creditOf), ...tools.map(() => 0)];
  // Use in production is professional experience: without months in this role a listed skill only counts half.
  const prod = !roleMonths && /(^| )(produktiv(e[nmr]?)? (im )?(eingesetzt|genutzt|einsatz|betrieb|umgebung|umfeld|system|(web ?)?anwendung)|in production|production environment)/.test(n);
  const credit = Math.min(prod ? 0.5 : 1, Math.round(parts.reduce((s, x) => s + x, 0) / parts.length * 100) / 100);
  return { text: q.text, evidence: q.evidence, concepts, tools, credit, status: credit >= 1 ? 'met' : credit > 0 ? 'partial' : 'missing' };
}

return $input.all().map(item => {
  const r = item.json;
  const ai = r.extracted;
  if (!ai || !r.jsonValid) return { json: { ...r, analysis: { available: false } } };
  const job = jobs[r.jobId] || {};
  const t = lower(job.description).replace(/\s+/g, ' ');
  const hs = headings(t);
  const where = q => { const k = lower(q).replace(/\s+/g, ' ').slice(0, 40); const i = k ? t.indexOf(k) : -1; return i < 0 ? 'unknown' : sectionAt(hs, i); };
  const isOptional = q => rules.text_rules.preferred_markers.some(m => lower(q).includes(m));

  const PEOPLE = new RegExp(M.leadership_people_pattern, 'i');
  const tNorm = t.replace(/[^\p{L}\p{N}]+/gu, ' ');
  const leadership = [];
  const leadershipWarnings = [];
  for (const l of (ai.leadership_requirements || [])) {
    const q = lower(l.evidence || l.text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (q && tNorm.includes(q) && PEOPLE.test(q)) leadership.push(l);
    else leadershipWarnings.push('Leadership item ignored (not a people-leadership statement in the posting): ' + String(l.text).slice(0, 80));
  }
  const mandatory = [], preferred = [], moved = [], flags = [];
  const responsibilities = [...ai.responsibilities];
  for (const q of ai.mandatory_qualifications) {
    const s = where(q.evidence);
    if (s === 'responsibilities') { responsibilities.push(q); moved.push(q.text); continue; }
    if (s === 'offer') { moved.push(q.text + ' (offer section)'); continue; }
    (isOptional(q.evidence) ? preferred : mandatory).push(q);
  }
  for (const q of ai.preferred_qualifications) {
    const s = where(q.evidence);
    if (s === 'responsibilities' || s === 'offer') { moved.push(q.text); continue; }
    if (s === 'requirements' && !isOptional(q.evidence)) { mandatory.push(q); flags.push('Marked optional by AI but not optional in the posting: ' + q.text); }
    else preferred.push(q);
  }

  // Role relevance from duties, mandatory requirements and title (bare newsletter mentions are not core email work)
  const core = ROLE.core_concepts.filter(x => x !== 'newsletter');
  const emailWeight = cs => cs.length ? cs.filter(x => ROLE.core_concepts.includes(x)).length / cs.length : 0;
  const respEval = responsibilities.map(q => {
    const cs = conceptsOf(q.text);
    return { text: q.text, concepts: cs, credit: cs.length ? cs.reduce((s, x) => s + creditOf(x), 0) / cs.length : null, emailWeight: emailWeight(cs), coreEmail: cs.some(x => core.includes(x)) };
  });
  const mandEval = mandatory.map(evalItem);
  const reqItems = mandEval.filter(q => q.credit !== null);
  const dutyShare = respEval.length ? respEval.reduce((s, x) => s + x.emailWeight, 0) / respEval.length : 0;
  const reqShare = reqItems.length ? reqItems.reduce((s, q) => s + emailWeight(q.concepts || []), 0) / reqItems.length : 0;
  const titleEmail = new RegExp(ROLE.title_pattern, 'i').test(job.title || '') ? 1 : 0;
  const emailShare = Math.round((M.relevance_weights.duties * dutyShare + M.relevance_weights.requirements * reqShare + M.relevance_weights.title * titleEmail) * 100) / 100;
  const coreItems = respEval.filter(x => x.coreEmail).length + reqItems.filter(q => (q.concepts || []).some(x => core.includes(x))).length;
  const overlaps = coreItems >= M.adjacent_min_core_items;
  const category = emailShare >= M.email_role_min_relevance ? ROLE.label : overlaps ? ROLE.adjacent : 'Other';
  const emailDuties = respEval.filter(x => x.coreEmail).length;

  // Languages: AI-only or conflicting classifications need a human
  const ruleReq = r.ruleBased.languages.filter(l => !l.preferred).map(l => l.language);
  const rulePref = r.ruleBased.languages.filter(l => l.preferred).map(l => l.language);
  const languageConflicts = [];
  const languageWarnings = [];
  const keptLangs = [];
  for (const l of (ai.required_languages || [])) {
    const c = canonLang(l);
    const named = (rules.language_aliases[c] || [esc(lower(c))]).some(a => new RegExp('(?<![a-zäöüß])' + a).test(t));
    if (!named) { languageWarnings.push(c + ': assumed by AI, not named in the posting (ignored)'); continue; }
    keptLangs.push(l);
    if (rulePref.includes(c)) languageConflicts.push(c + ': required per AI, optional per text');
    else if (!ruleReq.includes(c)) languageConflicts.push(c + ': named in the posting but requirement unclear');
  }

  return {
    json: {
      ...r,
      extracted: { ...ai, required_skills: mandatory.map(q => q.text), preferred_skills: preferred.map(q => q.text), required_languages: keptLangs, leadership_requirements: leadership },
      analysis: {
        available: true, category, emailShare, emailDuties, emailMonthsCredited: category !== 'Other' ? roleMonths : 0, coreEmailItems: coreItems, relevanceParts: { dutyShare: Math.round(dutyShare * 100) / 100, reqShare: Math.round(reqShare * 100) / 100, titleEmail },
        mandatory: mandEval, preferred: preferred.map(evalItem), responsibilities: respEval,
        movedOutOfRequirements: moved, classificationFlags: flags, languageConflicts, languageWarnings: [...languageWarnings, ...leadershipWarnings],
        unsupportedFacts: r.unsupportedFacts || [],
        sectionsFound: [...new Set(hs.map(h => h.kind))],
        discoveryRelevance: { score: job.relevance_score ?? null, match: job.relevance_match ?? null, emailShare }
      }
    }
  };
});