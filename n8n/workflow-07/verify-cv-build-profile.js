// Compare the CV hash, then build the candidate profile for matching (no contact details)
const c = $('Configuration').first().json;
const loaded = $('Load & Validate Profiles').first().json;
const actual = String($input.first().json.cvSha256 || '').toLowerCase();
if (!/^[a-f0-9]{64}$/.test(actual)) throw new Error('CV hash could not be calculated: stopped');
if (actual !== loaded.expectedSha256) throw new Error('CV changed: SHA-256 does not match the approved profile (' + loaded.cvPath + '): stopped');

const p = loaded.profile;
const per = loaded.personal;
const asObj = v => (typeof v === 'string' ? JSON.parse(v) : v);
const domains = asObj(c.profile_domain_keywords);
const now = new Date();
const idx = s => {
  if (s === null || s === undefined || /heute|present|today/i.test(String(s))) return now.getFullYear() * 12 + now.getMonth();
  const m = String(s).match(/(\d{4})-(\d{1,2})/);
  return m ? +m[1] * 12 + (+m[2] - 1) : null;
};
const domainsOf = t => Object.entries(domains).filter(([, k]) => k.some(w => String(t).toLowerCase().includes(w))).map(([d]) => d);
const toJob = (e, pending) => {
  const s = idx(e.start), en = idx(e.end);
  return { label: e.title, months: s !== null && en !== null && en >= s ? en - s : null, domains: domainsOf(e.title), pendingReview: pending };
};
const jobs = [...(p.employment || []).map(e => toJob(e, false)), ...(p.self_employment || []).map(e => toJob(e, true))];
const byProfile = Object.fromEntries(Object.keys(domains).map(d => [d, { confirmedMonths: jobs.filter(j => !j.pendingReview && j.domains.includes(d)).reduce((s, j) => s + (j.months || 0), 0) }]));

const LANG = { de: 'German', en: 'English', fr: 'French', ar: 'Arabic' };
const languages = Object.entries(per.languages || {}).filter(([k]) => LANG[k]).map(([k, v]) => ({
  language: LANG[k],
  cefr_level: /^[ABC][12]$/.test(v.level) ? v.level : null,
  level_text: v.level + (v.basis ? ' (' + v.basis + ')' : '')
}));
const { soft_skills, ...hardSkills } = p.skills || {};
const skills = Object.fromEntries(Object.entries(hardSkills).map(([k, v]) => [k, v.map(name => ({ name }))]));
skills.tools = (p.tools || []).map(name => ({ name }));
const uncertain = [...(p.employment || []), ...(p.self_employment || []), ...(p.education || []), ...(p.certifications || [])]
  .flatMap(e => (e.uncertain || []).map(u => 'Profile uncertainty, check manually: ' + u));

return [{
  json: {
    profileId: loaded.profileId,
    simulate: loaded.simulate,
    cvHashVerified: true,
    review_flags: [...uncertain, 'Work authorization: ' + per.work_authorization + ', visa: ' + per.visa_status],
    candidate_facts: {
      professional_experience: (p.employment || []).map(e => ({ responsibilities: e.duties || [], recovered: false })),
      experience: { jobs, byProfile },
      skills,
      languages,
      // Step 13: shared, verified education (personal.json); completed only counts, never assumed equivalent to a German credential.
      education: (per.education || []).map(e => ({ program: e.program, level: e.level || null, completed: e.completed === true, fields: e.fields || [], zab_evaluation: !!e.zab_evaluation })),
      gaps: p.gaps_not_in_cv || []
    }
  }
}];