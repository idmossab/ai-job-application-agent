// Synthetic queue fixtures: in memory only, isolated from real data, never sent to workflow 07 or Ollama.
const job = (test_id, id) => ({ test_id, application_id: id, job_id: 'syn:' + test_id, company: 'Synthetic ' + test_id, title: 'Synthetic role ' + test_id, location: 'Berlin', job_url: 'https://synthetic.example/' + test_id, application_method: 'synthetic', relevance_score: 50 });
const dup = (id, cls, x = {}) => ({ application_id: id, classification: cls, reason: 'synthetic ' + cls, matched_historical_id: x.hid || null, historical_status: x.hs || null, warnings: x.w || [] });
const row = (t, id, score, x = {}) => ({ application_id: id, job_id: 'syn:' + t, score, category: x.cat || 'Email Marketing', matchedSkills: ['email campaign sending'], missingMandatorySkills: x.miss || [], mainReason: 'synthetic', potentialDuplicates: [], analysisIncomplete: !!x.inc });
const cases = [
  ['Q01', 'NEW', 'ELIGIBLE', 88], ['Q02', 'NEW', 'ELIGIBLE', 82], ['Q03', 'NEW', 'ELIGIBLE', 70], ['Q04', 'POSSIBLE_DUPLICATE', 'ELIGIBLE', 90],
  ['Q05', 'EXISTING_UNSENT', 'ELIGIBLE', 86, { hid: 'APP-SYNQ05', hs: 'Ready - awaiting approval' }],
  ['Q06', 'EXISTING_UNSENT', 'ELIGIBLE', 92, { hid: 'APP-SYNH06', hs: 'Ready - awaiting approval', w: ['Discovery ID APP-SYNQ06 differs; original ID APP-SYNH06 must be kept'] }],
  ['Q07', 'NEW', 'MANUAL_REVIEW', 80], ['Q08', 'NEW', 'MANUAL_REVIEW', 80, { cat: 'Other' }], ['Q09', 'NEW', 'MANUAL_REVIEW', 60], ['Q10', 'NEW', 'REJECT', 95],
  ['Q11', 'ALREADY_APPLIED', 'ELIGIBLE', 99, { hid: 'APP-SYNH11', hs: 'Applied' }], ['Q12', 'BLOCKLISTED', 'ELIGIBLE', 99], ['Q13', 'EXISTING_DRAFT', 'ELIGIBLE', 99, { hid: 'APP-SYNH13', hs: 'Draft' }],
  ['Q14', 'CLOSED_OR_SKIPPED', 'ELIGIBLE', 99, { hid: 'APP-SYNH14', hs: 'Skipped' }], ['Q15', 'NEW', 'ANALYSIS_ERROR', null], ['Q16', 'NEW', 'ELIGIBLE', 90, { inc: true }],
  ['Q17', 'NEW', 'DUPLICATE', null], ['Q18', 'NEW', null, null], ['Q19', 'NEW', 'ELIGIBLE', 95, { miss: ['Mandatory synthetic requirement'] }],
  ['Q20', 'POSSIBLE_DUPLICATE', 'MANUAL_REVIEW', 85]
];
const jobs = [], dups = [], matches = { ELIGIBLE: [], MANUAL_REVIEW: [], REJECT: [], DUPLICATE: [], ANALYSIS_ERROR: [] };
for (const [t, cls, dec, score, x = {}] of cases) {
  const id = 'APP-SYN' + t;
  jobs.push(job(t, id)); dups.push(dup(id, cls, x));
  if (dec) matches[dec].push(row(t, x.hid || id, score, x)); // a match row exists even for filtered jobs, to prove filtering wins
}
const capacity_cases = [
  { id: 'C1', limit: 5, dates: { '2026-12-16': 2, '2026-12-15': 4 }, ready: 3 },
  { id: 'C2', limit: 5, dates: { '2026-12-16': 5 }, ready: 2 },
  { id: 'C3', limit: 5, dates: { '2026-12-16': 7 }, ready: 1 },
  { id: 'C4', limit: 5, dates: { '15.12.2026': 3 }, ready: 1 },
  { id: 'C5', limit: 5, dates: { '16.12.2026': 1, '2026-12-16T10:00:00Z': 1 }, ready: 0 },
  { id: 'C6', limit: 'abc', dates: {}, ready: 2 },
  { id: 'C7', limit: '5', dates: { 'unknown date': 1 }, ready: 5 }
];
// Employer verification cases (fictional).
const vJob = x => ({ application_id: 'APP-SYNV', job_id: 'syn:V', company: 'Synthetic V', title: 'Synthetic role V', ...x });
const mail = (a = 'jobs@synthetic.example', x = {}) => ({ address: a, type: 'APPLICATION', domain_matches_employer: true, ...x });
const vRec = x => ({ ...vJob(), status: 'VERIFIED', verified_at: '2026-12-15T10:00:00Z', vacancy: { url: 'https://synthetic.example/jobs/v', match: { level: 'VERIFIED' } }, route: 'BOTH', preferred_channel: 'EMAIL',
  application_emails: [mail()], portals: [{ url: 'https://synthetic.example/apply' }], attachments: { documents: ['cover_letter', 'cv'], grouping: [] }, conflicts: [], email_refused: false, email_refused_text: [], posting_email_refused_text: [], channel_guard: {}, ...x });
const vc = (id, recs, jobX) => ({ id, job: vJob(jobX), recs });
const verification_cases = [
  vc('V01', [vRec({ route: 'EMAIL', portals: [] })]), vc('V02', [vRec()]), vc('V03', [vRec({ route: 'PORTAL', preferred_channel: 'PORTAL', application_emails: [] })]),
  vc('V04', [vRec({ email_refused: true })]), vc('V05', [vRec({ conflicts: ['x'] })]), vc('V06', [vRec({ application_emails: [mail(), mail('hr@synthetic.example')] })]),
  vc('V07', [vRec({ verified_at: '2026-11-20T10:00:00Z' })]), vc('V08', [vRec({ status: 'PROBABLE' })]), vc('V09', [vRec({ job_id: 'syn:OTHER' })]),
  vc('V10', [vRec({ application_emails: [mail(undefined, { domain_matches_employer: false })] })]), vc('V11', [vRec(), vRec()]), vc('V12', [vRec()], { application_email: 'other@synthetic.example' }), vc('V13', [])
];
return [{ json: { today: '2026-12-16', jobs, dups, matches, capacity_cases, verification_cases, verification_now: Date.parse('2026-12-16T10:00:00Z') } }];