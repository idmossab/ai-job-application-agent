// Splits jobs BEFORE any Ollama call. Only duplicate classes listed in match_classes may reach workflow 07.
const C = $('Configuration').first().json.rules;
function selectForMatching(jobs, dups) {
  const toMatch = [], held = [];
  jobs.forEach((j, i) => {
    const d = dups[i];
    if (!d || d.application_id !== (j.application_id || null)) { held.push({ index: i, application_id: j.application_id || null, classification: 'MISSING_DUPLICATE_CHECK' }); return; }
    if (!C.match_classes.includes(d.classification)) { held.push({ index: i, application_id: j.application_id, classification: d.classification }); return; }
    const job = { ...j, _index: i };
    // Existing unsent records keep their historical ID
    if (d.classification === 'EXISTING_UNSENT' && d.matched_historical_id && d.matched_historical_id !== j.application_id) { job.discovery_application_id = j.application_id; job.application_id = d.matched_historical_id; }
    toMatch.push(job);
  });
  return { toMatch, held };
}
const D = $('Parse Discovery JSON').first().json.data;
const EV = $('Parse Employer Verification').all().map(i => i.json.data).find(d => d && Array.isArray(d.records) && d.schema !== 'manual-verification/v1');
if (!EV || !Array.isArray(EV.records)) throw new Error('Stopped safely: employer-verification.json missing or invalid; re-run the employer verification');
const r08 = $('Run Duplicate Check (Workflow 08)').first().json;
if (!r08.current || !Array.isArray(r08.current.jobs) || r08.current.jobs.length !== D.jobs.length) throw new Error('Stopped safely: workflow 08 did not classify every discovery job');
const real = selectForMatching(D.jobs, r08.current.jobs);
const fx = $('Synthetic Queue Fixtures').first().json;
const syn = selectForMatching(fx.jobs, fx.dups);
return [{ json: { data: { jobs: real.toMatch, duplicates: D.duplicates || { confirmed: [], potential: [] } }, held: real.held,
  synthetic_selection: { toMatch: syn.toMatch.map(j => ({ test_id: j.test_id, application_id: j.application_id, job_id: j.job_id, _index: j._index })), held: syn.held } } }];