// Ranked results and accounting of every input record (no accuracy claim without ground truth)
const c = $('Configuration').first().json;
const norm = $('Normalize & Validate Jobs').all().map(i => i.json);
const det = $('Detect Duplicates').all().map(i => i.json);
const inputTotal = norm[0]?._inputTotal ?? 0;
const invalid = norm[0]?._invalid ?? [];
const dups = det[0]?._duplicates ?? [];
const jobsById = Object.fromEntries(det.map(j => [j.id, j]));
const rows = $input.all().map(i => i.json);

const category = r => (!r.requestOk || !r.jsonValid) ? 'ANALYSIS ERROR' : r.decision.decision;
const fmt = r => {
  const j = jobsById[r.jobId] || {};
  return {
    company: j.company, title: j.title, score: r.score?.total ?? null, band: r.score?.band ?? null, decision: category(r),
    requiredExperience: r.decision.mandatoryRequirements.experience,
    matchedSkills: r.score?.matching ?? [],
    missingMandatorySkills: r.decision.missingSkills,
    languageRequirements: r.decision.mandatoryRequirements.languages.join(', ') || 'none stated',
    languageWarnings: r.decision.languageWarnings || [],
    applicationMethod: j.application_method, applicationEmailAdvertised: !!j.application_email,
    jobUrl: j.job_url, mainReason: category(r) === 'ANALYSIS ERROR' ? (r.httpError || r.parseError || 'invalid AI output') : r.decision.reason,
    recommendation: r.score?.recommendation ?? null,
    application_id: j.application_id, job_id: j.job_id, status_label: j.status_label, source: j.source, location: j.location,
    potentialDuplicates: j.potentialDuplicates || [], analysisIncomplete: !!r.analysisIncomplete, inferenceSeconds: r.inferenceSeconds,
    category: r.analysis?.category ?? null, emailShare: r.analysis?.emailShare ?? null, discoveryRelevance: { score: j.relevance_score ?? null, match: j.relevance_match ?? null },
    retried: !!r.retried, evidenceSupport: r.evidenceSupport ?? null, movedOutOfRequirements: r.analysis?.movedOutOfRequirements ?? []
  };
};
const out = { 'ELIGIBLE': [], 'MANUAL REVIEW': [], 'REJECT': [], 'ANALYSIS ERROR': [] };
for (const r of rows) out[category(r)].push(fmt(r));
// Rank by role relevance tier first (kept separate from the CV score), then by score
const TIER = { 'Email Marketing': 0, 'Email-adjacent': 1, 'Other': 2 };
for (const k of Object.keys(out)) out[k].sort((a, b) => (TIER[a.category] ?? 3) - (TIER[b.category] ?? 3) || (b.score ?? -1) - (a.score ?? -1));
for (const x of invalid) out['ANALYSIS ERROR'].push({ ...x, decision: 'ANALYSIS ERROR', mainReason: 'Invalid input record: ' + x.problems.join(', ') });
const DUPLICATE = dups.map(d => ({ company: d.company, title: d.title, decision: 'DUPLICATE', duplicateOf: d.duplicateOf, reasons: d.reasons, similarity: d.similarity,
  application_id: d.application_id, job_id: d.job_id, status_label: d.status_label, source: d.source, jobUrl: d.job_url, applicationMethod: d.application_method }));
const accounted = Object.values(out).reduce((s, a) => s + a.length, 0) + DUPLICATE.length;

return [{
  json: {
    testMode: c.test_mode,
    model: c.model,
    processingSeconds: Math.round((Date.now() - new Date(c.started_at).getTime()) / 1000),
    totals: { input: inputTotal, accounted, filteredOut: norm[0]?._filteredOut ?? 0, allAccounted: accounted + (norm[0]?._filteredOut ?? 0) === inputTotal, eligible: out['ELIGIBLE'].length, manualReview: out['MANUAL REVIEW'].length, reject: out['REJECT'].length, duplicate: DUPLICATE.length, analysisError: out['ANALYSIS ERROR'].length },
    dataset: norm[0]?._dataset ?? null,
    retries: rows.filter(r => r.retried).length,
    ollamaFailures: rows.filter(r => !r.requestOk).length,
    invalidAiJson: rows.filter(r => r.requestOk && !r.jsonValid).length,
    incompleteAnalyses: rows.filter(r => r.analysisIncomplete).length,
    potentialDuplicatePairs: det[0]?._potentialPairs ?? [],
    eligibleWithApplicationEmail: out['ELIGIBLE'].filter(r => r.applicationEmailAdvertised).map(r => r.company + ' - ' + r.title),
    profile: (() => { const lp = $('Load & Validate Profiles').first().json, vc = $('Verify CV & Build Profile').first().json; return { id: vc.profileId, status: lp.profile && lp.profile.meta ? lp.profile.meta.status : null, simulate: vc.simulate, cv_hash_verified: vc.cvHashVerified === true }; })(),
    input_source: (() => { try { const s = $('Sub-workflow Trigger').first().json; return s && s.data && Array.isArray(s.data.jobs) ? s.data : null; } catch (e) { return null; } })() ? 'sub-workflow' : 'dataset file',
    accuracyNote: 'No accuracy is claimed: there is no human-reviewed ground truth for these real jobs.',
    ELIGIBLE: out['ELIGIBLE'], MANUAL_REVIEW: out['MANUAL REVIEW'], REJECT: out['REJECT'], DUPLICATE, ANALYSIS_ERROR: out['ANALYSIS ERROR']
  }
}];