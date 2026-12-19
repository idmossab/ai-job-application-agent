// Decision engine: combines rule-based facts (original text) with AI extraction.
// All thresholds and candidate data come from the configuration.
const config = $('Configuration').first().json;
const asObj = v => (typeof v === 'string' ? JSON.parse(v) : v);
// Candidate profile = actual output of workflow 04 (verified CV facts only)
const cvOut = $('Verify CV & Build Profile').first().json;
const cvFacts = cvOut.candidate_facts;
const jobCategories = asObj(config.job_categories);
const cvJobs = (cvFacts.experience && cvFacts.experience.jobs) || [];
const confirmedJobs = (cvFacts.professional_experience || []).filter(e => !e.recovered);
const cvSkills = [
  ...Object.values(cvFacts.skills || {}).flat().map(s => s.name),
  ...confirmedJobs.flatMap(e => e.responsibilities || [])
];
const ambiguousCv = (cvOut.review_flags || []).filter(f => /two-column|not found in CV|check manually/i.test(f));
const profile = { verified_skills_canonical: [] };
const jobIndex = Object.fromEntries($('Detect Duplicates').all().map(i => [i.json.id, i.json]));
// Step 13: related-role words of the CV profile in use (default: the global email-marketing list).
const relatedKw = ((asObj(config.matching_v2).profile_roles || {})[cvOut.profileId] || {}).related_keywords || asObj(config.related_role_keywords);
const rules = asObj(config.matching_rules);

const lower = v => String(v ?? '').toLowerCase();
const normSkill = s => lower(s).replace(/e-mail/g, 'email').replace(/[-_/()]/g, ' ').replace(/\s+/g, ' ').trim();
const hasAny = (text, words) => words.some(w => text.includes(w));
const CEFR = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
// Level words -> the HIGHEST CEFR they usually mean (never in the candidate's favour). Unknown words map to null (manual review).
const LEVEL_CEFR = [[/muttersprach|native|mother tongue/, 'C2'], [/verhandlungssicher|fließend|fluent|sehr gut|excellent|wort und schrift|written and spoken|business/, 'C1'],
  [/\bgute?\b|\bgood\b|solide/, 'B2'], [/grundkenntnis|basic/, 'A2']];
const levelCefr = t => (LEVEL_CEFR.find(([rx]) => rx.test(String(t || '').toLowerCase())) || [])[1] || null;

function canonicalSkills(skill) {
  const n = normSkill(skill);
  return Object.entries(rules.skill_aliases)
    .filter(([, aliases]) => aliases.some(a => new RegExp('(?<![a-zäöüß])' + a).test(n)))
    .map(([canonical]) => canonical);
}
function canonicalLanguage(name) {
  const n = lower(name);
  const hit = Object.entries(rules.language_aliases).find(([, aliases]) => aliases.some(a => new RegExp('(?<![a-zäöüß])' + a).test(n)));
  return hit ? hit[0] : name;
}

return $input.all().map(item => {
  const r = item.json;
  const ai = r.extracted;
  const rb = r.ruleBased;
  const maxYears = rules.max_mandatory_experience_years;
  const reject = [];
  const manual = [];
  const flags = [];

  if (!ai) manual.push('No valid AI output');
  if (r.analysisIncomplete) manual.push('Analysis incomplete (long description or output cut off)');
  const srcJob = jobIndex[r.jobId] || {};
  if ((srcJob.potentialDuplicates || []).length) manual.push('Potential duplicate of ' + srcJob.potentialDuplicates.map(p => p.other + ' (similarity ' + p.similarity + ')').join(', '));
  if (!relatedKw.some(k => lower(srcJob.title + ' ' + srcJob.description).includes(k))) reject.push('Clearly unrelated role');
  const aiExp = ai ? ai.minimum_experience_years : null;
  const exp = rb.experience;

  // Relevant experience: credited only when the duties genuinely overlap with email marketing
  const an = r.analysis || {};
  const category = an.category || 'Other';
  const relevant = { category, confirmedMonths: an.emailMonthsCredited || 0, pendingReviewMonths: 0, emailShare: an.emailShare ?? null };
  const relevantYears = Math.round(relevant.confirmedMonths / 12 * 10) / 10;

  // 1. Seniority
  if (rb.seniorityInTitle) reject.push('Seniority in title: "' + rb.seniorityInTitle + '"');
  else if (ai && ai.seniority_level && rules.rejected_seniority_keywords.some(k => lower(ai.seniority_level).includes(k))) {
    manual.push('AI reports seniority "' + ai.seniority_level + '" not confirmed by the title');
  }

  // 2. Team leadership
  const mandatoryLead = rb.leadership.filter(l => l.kind === 'mandatory');
  if (mandatoryLead.length && rules.reject_mandatory_team_leadership) reject.push('Mandatory team leadership');
  else if (rb.leadership.some(l => l.kind === 'preferred')) manual.push('Leadership mentioned as preferred');
  const aiLead = ai && (ai.leadership_requirements || []).some(l => l.mandatory);
  if (aiLead && !mandatoryLead.length) manual.push('AI lists leadership as required but rules did not confirm it');

  // 3. Experience (rule-based text is the reference, AI must agree)
  if (exp.status === 'mandatory_min') {
    if (exp.mandatoryMin > maxYears) {
      reject.push('Mandatory minimum ' + exp.mandatoryMin + ' years > allowed ' + maxYears);
      if (aiExp !== exp.mandatoryMin) flags.push('AI experience (' + aiExp + ') differs, exclusion confirmed by text');
    } else if (aiExp === null) flags.push('AI returned no experience value; verified rule-based minimum of ' + exp.mandatoryMin + ' years used');
    else if (aiExp !== exp.mandatoryMin) manual.push('AI (' + aiExp + ') and rules (' + exp.mandatoryMin + ') disagree on experience');
  } else if (exp.status === 'entry_level') {
    if (aiExp !== null && aiExp > maxYears) manual.push('Entry-level text but AI found ' + aiExp + ' years');
  } else if (exp.status === 'preferred_only') {
    if (aiExp !== null) manual.push('AI treated preferred experience (' + aiExp + ' years) as mandatory');
    if (exp.preferredMin !== null && exp.preferredMin > relevantYears && rules.preferred_experience_above_candidate_action === 'manual_review') {
      manual.push('Preferred experience ' + exp.preferredMin + ' years > relevant ' + relevantYears);
    }
  } else if (exp.status === 'ambiguous') {
    manual.push('Ambiguous experience requirement');
  } else {
    // Step 12D: no stated requirement is not a gap by itself; an AI-only number still needs a human.
    if (aiExp !== null) manual.push('AI found ' + aiExp + ' years but the text states none');
    else flags.push('No experience requirement stated');
  }

  if (exp.status === 'mandatory_min' && exp.mandatoryMin <= maxYears && exp.mandatoryMin > relevantYears) {
    manual.push('Relevant ' + category + ' experience ' + relevantYears + 'y < required ' + exp.mandatoryMin + 'y');
  }
  if (relevant.pendingReviewMonths) flags.push('Self-employment pending review not counted (' + relevant.pendingReviewMonths + ' months)');

  // 4. Manager title (Step 12C): judged by duties. Leadership (mandatory/preferred, rules or AI) is handled in 2; without any it is an individual-contributor role.
  if (rb.managerTitle && !rb.leadership.length && !aiLead) flags.push('Manager title judged by duties: no leadership stated (individual contributor)');
  else if (rb.managerTitle && !mandatoryLead.length) manual.push('Manager title with leadership mentioned');

  // 5. Requirements (each requirement counted once, from the deterministic analysis)
  const required = (an.mandatory || []).filter(q => q.credit !== null).map(q => q.text);
  const matchedSkills = (an.mandatory || []).filter(q => q.credit > 0).map(q => q.text + ' -> ' + q.status);
  const missingSkills = (an.mandatory || []).filter(q => q.credit !== null && q.credit < 1).map(q => q.text
    + (q.status === 'education' ? ' (education: human check)' : q.status === 'unrecognized' ? ' (not verifiable)' : q.status === 'partial' ? ' (partial)' : '')
    + (q.tools && q.tools.length ? ' (never assumed: ' + q.tools.join(', ') + ')' : ''));
  if (missingSkills.length && rules.missing_required_skill_action === 'manual_review') manual.push('Mandatory requirements not fully met: ' + missingSkills.join('; '));
  // Nothing to check the CV against is not a match (the AI can miss a whole requirements section).
  if (an.available && !required.length) manual.push('No checkable mandatory requirement extracted: match not verified');
  // Unsupported AI quotes only block when they could be a requirement; duties/preferred quotes are ignored (never credited).
  const unsupported = an.unsupportedFacts || [], critical = unsupported.filter(f => !/^(responsibilities|preferred_|required_languages)/.test(String(f.field)) && !(f.field === 'leadership_requirements' && !String(f.text || f.evidence || '').trim())); // languages are advisory; an empty leadership object states nothing
  if (critical.length) manual.push('AI requirement facts without supporting evidence: ' + critical.length);
  else if (unsupported.length) flags.push('AI duty/preferred facts without evidence ignored: ' + unsupported.length);
  // Items the AI called optional but the posting lists as required are evaluated as mandatory above; the move itself is a note.
  if ((an.classificationFlags || []).length) flags.push(...an.classificationFlags);
  // Languages are advisory for every profile (policy change after Step 13): shown as warnings, never a blocker or manual review.
  const languageWarnings = [];
  if ((an.languageConflicts || []).length) languageWarnings.push('Language conflict: ' + an.languageConflicts.join('; '));
  if ((an.languageWarnings || []).length) flags.push(...an.languageWarnings);
  if (r.inconsistent) manual.push('Extraction unresolved after one retry');

  // 6. Languages (rule-based levels + AI names, normalized)
  const langMap = {};
  for (const l of rb.languages) if (!l.preferred) langMap[l.language] = { language: l.language, cefr: l.cefr, levelText: l.levelText, evidence: l.sentence };
  for (const name of (ai ? ai.required_languages || [] : [])) {
    const c = canonicalLanguage(name);
    if (!langMap[c] && !rb.languages.some(l => l.language === c && l.preferred)) langMap[c] = { language: c, cefr: null, levelText: null, evidence: 'AI only' };
  }
  const requiredLanguages = Object.values(langMap);
  const cvLang = {};
  for (const l of cvFacts.languages || []) cvLang[canonicalLanguage(l.language)] = l;
  const NATIVE = ['muttersprache', 'native', 'mother tongue'];
  for (const l of requiredLanguages) {
    const have = cvLang[l.language];
    const need = l.cefr || l.levelText || 'level not stated';
    const mapped = l.cefr || levelCefr(l.levelText); // conservative CEFR for "sehr gute", "fließend", "gute", ...
    if (!have) { languageWarnings.push(l.language + ' required (' + need + '), not in CV'); continue; }
    const haveLevel = have.cefr_level || (NATIVE.some(n => lower(have.level_text).includes(n)) ? 'C2' : null);
    if (!haveLevel) languageWarnings.push(l.language + ' required (' + need + '), CV level unknown ("' + have.level_text + '")');
    else if (mapped && CEFR.indexOf(haveLevel) < CEFR.indexOf(mapped)) languageWarnings.push(l.language + ' ' + mapped + (l.cefr ? '' : ' (from "' + l.levelText + '")') + ' required, profile has ' + haveLevel);
    else if (mapped && !l.cefr) flags.push(l.language + ' "' + l.levelText + '" read as ' + mapped + ', profile has ' + haveLevel);
    else if (!mapped && l.levelText) languageWarnings.push(l.language + ' required as "' + l.levelText + '" (level not mappable), profile has ' + haveLevel);
    else if (!mapped) languageWarnings.push(l.language + ' required, level not stated');
  }
  flags.push(...languageWarnings.map(w => 'Language (advisory): ' + w));

  // 7. Work authorization / relocation
  if (rb.workAuthorizationOrRelocation.length) manual.push('Work authorization / relocation requirement found');

  flags.push('Work authorization / visa not stated in CV: never assumed');
  if (ambiguousCv.length) flags.push('CV evidence needs review (' + ambiguousCv.length + ' flag(s) from workflow 04)');

  // 8. Never approve on AI alone
  const ruleConfirmed = (exp.status === 'mandatory_min' && exp.mandatoryMin <= maxYears) || exp.status === 'entry_level' || (['not_stated', 'preferred_only'].includes(exp.status) && exp.preferredMin === null && aiExp === null);
  if (!reject.length && !manual.length && !ruleConfirmed) manual.push('Not confirmed by rule-based checks (AI alone cannot approve)');

  const decision = reject.length ? 'REJECT' : manual.length ? 'MANUAL REVIEW' : 'ELIGIBLE';
  const reason = decision === 'REJECT' ? reject.join('; ') : decision === 'MANUAL REVIEW' ? manual.join('; ') : 'All mandatory rules passed';

  return {
    json: {
      ...r,
      decision: {
        decision,
        reason,
        relevantExperience: relevant,
        rejectReasons: reject,
        manualReviewReasons: manual,
        flags,
        languageWarnings,
        mandatoryRequirements: {
          experience: exp.status === 'mandatory_min' ? exp.mandatoryMin + '+ years' : exp.status,
          leadership: mandatoryLead.length > 0,
          skills: required,
          languages: requiredLanguages.map(l => l.language + (l.cefr ? ' ' + l.cefr : l.levelText ? ' (' + l.levelText + ')' : ''))
        },
        matchedSkills,
        missingSkills,
        evidence: [
          ...exp.evidence.map(e => e.kind + ': ' + e.sentence),
          ...rb.leadership.map(l => 'leadership (' + l.kind + '): ' + l.sentence),
          ...(rb.seniorityInTitle || rb.managerTitle ? ['title: ' + rb.title] : [])
        ]
      }
    }
  };
});