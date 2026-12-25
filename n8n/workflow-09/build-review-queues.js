// Combines duplicate status (workflow 08) and matching results (workflow 07) into ranked review queues.
// Generic rules only; expected synthetic outcomes live in the Test Oracle node. Never promotes manual reviews.
const C = $('Configuration').first().json.rules;
const F = $('Filter Before Matching').first().json;
const D = $('Parse Discovery JSON').first().json.data;
const r08 = $('Run Duplicate Check (Workflow 08)').first().json;
const fx = $('Synthetic Queue Fixtures').first().json;
// Step 13: one Workflow 07 call per CV profile (Matching Input groups the jobs); results and failures stay per profile.
const PROFILE_OF = j => /^[a-z0-9-]+$/.test(j && j.discovery_profile || '') ? j.discovery_profile : C.default_profile;
let groups = []; try { groups = $('Matching Input').all().map(i => i.json); } catch (e) { groups = []; }
let m07s = []; try { m07s = $('Run Matching (Workflow 07)').all().map((it, k) => ({ ...it.json, _pid: (it.json.profile && it.json.profile.id) || (groups[it.pairedItem ? it.pairedItem.item : k] || {}).profile || null })); } catch (e) { m07s = []; }
const okRuns = m07s.filter(m => !m.error && m.profile), sum = k => okRuns.reduce((n, m) => n + (Number(k(m)) || 0), 0);
// Ollama statistics summed over the profile runs (null when Workflow 07 was not called or every run failed before Ollama).
const m07 = okRuns.length ? { totals: { input: sum(m => (m.totals || {}).input) }, retries: sum(m => m.retries), ollamaFailures: sum(m => m.ollamaFailures), invalidAiJson: sum(m => m.invalidAiJson),
  incompleteAnalyses: sum(m => m.incompleteAnalyses), model: okRuns[0].model || null, processingSeconds: sum(m => m.processingSeconds) } : null;
const CATS = { ELIGIBLE: 'ELIGIBLE', MANUAL_REVIEW: 'MANUAL REVIEW', REJECT: 'REJECT', DUPLICATE: 'DUPLICATE', ANALYSIS_ERROR: 'ANALYSIS ERROR' };
const key = (id, jobId) => String(id || '') + '|' + String(jobId || '');
const arr = x => Array.isArray(x) ? x : x ? [x] : [];
function matchIndex(s) { const m = new Map(); if (!s || s.error) return m; for (const [k, dec] of Object.entries(CATS)) for (const r of s[k] || []) m.set(key(r.application_id, r.job_id), { ...r, _decision: dec }); return m; }
function classifyQueue(d, m, sent, profileOk, techError) {
  if (!d) return ['ANALYSIS_ERROR', ['No duplicate check result'], 'Re-run the duplicate check'];
  const reasons = [...(d.warnings || [])];
  if (C.excluded_classes.includes(d.classification)) return ['EXCLUDED', [d.classification + ': ' + d.reason, ...reasons], 'No action'];
  if (!sent) return ['ANALYSIS_ERROR', ['Not sent to matching'], 'Investigate the pipeline'];
  if (!m) return ['ANALYSIS_ERROR', [techError ? 'Technical failure: ' + techError : 'No matching result returned'], 'Re-run matching; do not decide on missing data'];
  const dec = m._decision;
  if (dec === 'DUPLICATE') return ['EXCLUDED', ['Confirmed duplicate copy: ' + (m.mainReason || '')], 'No action'];
  if (dec === 'ANALYSIS ERROR' || m.analysisIncomplete) return ['ANALYSIS_ERROR', [m.mainReason || 'Incomplete or invalid AI analysis'], 'Re-run analysis; do not decide on incomplete data'];
  if (dec === 'REJECT') return ['EXCLUDED', ['REJECT: ' + (m.mainReason || '')], 'No action'];
  const dupFlag = ['POSSIBLE_DUPLICATE', 'MANUAL_REVIEW'].includes(d.classification) || reasons.length > 0 || arr(m.potentialDuplicates).length > 0;
  if (['POSSIBLE_DUPLICATE', 'MANUAL_REVIEW'].includes(d.classification)) reasons.unshift(d.classification + ': ' + d.reason);
  if (arr(m.potentialDuplicates).length) reasons.push('Potential duplicate within this batch');
  const score = Number(m.score), missing = arr(m.missingMandatorySkills);
  const lang = arr(m.languageWarnings).map(w => 'Language warning (advisory, profile levels unchanged): ' + w);
  const dupAction = 'Resolve the duplicate or history warning before review';
  if (dec === 'ELIGIBLE') {
    if (score >= C.approval_min_score && !dupFlag && !missing.length && profileOk) return ['READY_FOR_APPROVAL', ['ELIGIBLE with score ' + score, ...lang], 'Human approval required before any draft or application'];
    if (score < C.approval_min_score) reasons.push('Eligible but score ' + score + ' is below ' + C.approval_min_score);
    if (missing.length) reasons.push('Unresolved mandatory requirements');
    if (!profileOk) reasons.push('CV profile not verified as approved and current');
    reasons.push(...lang);
    return ['STANDARD_REVIEW', reasons, dupFlag ? dupAction : 'Review manually'];
  }
  reasons.push(m.mainReason);
  if (!dupFlag && score >= C.high_priority_min_score && C.email_relevant_categories.includes(m.category)) return ['HIGH_PRIORITY_REVIEW', reasons, 'Review manually first and verify the flagged requirements'];
  return ['STANDARD_REVIEW', reasons, dupFlag ? dupAction : 'Review manually when capacity allows'];
}
// Employer verification (Step 10H): usable delivery facts for one job. Identity = application_id + job_id + company + title.
// fact_* ignore age (they feed the approval fingerprint); channels / email are what may be used now. Fails closed.
function verifiedDelivery(j, ids, recs, now) {
  const none = (status, detail) => ({ status, detail: detail || '', channels: [], fact_channels: [], email: null, fact_email: null, preferred_channel: null, vacancy_url: null, attachments: null, verified_on: null });
  const norm = s => String(s ?? '').trim().toLowerCase(), list = x => Array.isArray(x) ? x : [];
  const hits = recs.filter(r => r && ids.includes(r.application_id));
  if (!hits.length) return none('NOT CHECKED');
  if (hits.length > 1) return none('CONFLICT', 'several verification records');
  const r = hits[0], match = (r.vacancy || {}).match || {}, url = String((r.vacancy || {}).url || '');
  if (norm(r.job_id) !== norm(j.job_id) || norm(r.company) !== norm(j.company) || norm(r.title) !== norm(j.title)) return none('IDENTITY MISMATCH', 'record belongs to another vacancy');
  if (r.status !== 'VERIFIED') return none(String(r.status || 'UNKNOWN'), 'vacancy not verified');
  if (match.level !== 'VERIFIED' || !/^https:\/\/\S+$/.test(url)) return none('UNVERIFIED', 'vacancy identity not verified');
  if ((r.channel_guard || {}).already_applied) return none('ALREADY APPLIED');
  const age = (now - Date.parse(r.verified_at)) / 864e5;
  if (!Number.isFinite(age) || age < -1) return none('UNVERIFIED', 'invalid verification date');
  const outdated = age > C.verification_max_age_days;
  const apps = list(r.application_emails).filter(e => e && e.type === 'APPLICATION'), addr = new Set(apps.map(e => norm(e.address)));
  const wantsEmail = ['EMAIL', 'BOTH'].includes(r.route), posting = norm(j.application_email);
  let email = null, detail = '';
  if (r.email_refused || list(r.email_refused_text).length || list(r.posting_email_refused_text).length) detail = 'e-mail refused by the employer';
  else if (list(r.conflicts).length || addr.size > 1 || (posting && addr.size && !addr.has(posting))) detail = 'conflicting e-mail information';
  else if (wantsEmail && addr.size === 1) {
    if (apps.some(e => e.domain_matches_employer === true || e.trusted_platform === true) && /^[^\s@<>()",;:]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test([...addr][0])) email = String(apps[0].address).trim();
    else detail = 'e-mail address not verified';
  }
  const fact = [];
  if (email) fact.push('EMAIL');
  if (['PORTAL', 'BOTH'].includes(r.route) && list(r.portals).length) fact.push('PORTAL');
  const channels = fact.filter(c => c !== 'EMAIL' || !outdated);
  if (email && outdated) detail = 'verified e-mail is outdated';
  const at = r.attachments || {}, names = x => [...new Set(list(x).map(v => String(v).toLowerCase().replace(/[^a-z0-9_]/g, '_')))].sort();
  return { status: 'VERIFIED', detail, channels, fact_channels: fact, email: channels.includes('EMAIL') ? email : null, fact_email: email,
    preferred_channel: channels.includes(r.preferred_channel) ? r.preferred_channel : channels[0] || null, vacancy_url: url,
    attachments: { documents: names(at.documents), grouping: names(list(at.grouping).map(g => g && (g.rule === 'max_size' && Number.isInteger(g.max_kb) && g.max_kb > 0 ? 'max_size_' + g.max_kb + 'kb' : g.rule))) }, verified_on: new Date(r.verified_at).toISOString().slice(0, 10) };
}
// A human looked the address up and confirmed it in the Email Verification tab (Workflow 16): it becomes the e-mail route of this
// vacancy. Same age limit; a refusal, a submission or a different automatically verified address still wins.
function manualDelivery(j, ids, manual, auto, now) {
  // Skip in that tab stops the vacancy, also when its address was verified automatically.
  if (manual.some(m => m && m.skip && ids.includes(m.application_id))) return { ...auto, detail: 'skipped in Email Verification', channels: [], fact_channels: ['EMAIL'], email: null, fact_email: null, preferred_channel: null };
  const norm = s => String(s ?? '').trim().toLowerCase(), hits = manual.filter(m => m && ids.includes(m.application_id) && norm(m.company) === norm(j.company) && norm(m.title) === norm(j.title)), m = hits[0];
  if (hits.length !== 1 || auto.status === 'ALREADY APPLIED' || auto.detail === 'e-mail refused by the employer') return auto;
  if (auto.fact_email && norm(auto.fact_email) !== norm(m.email)) return { ...auto, detail: 'confirmed e-mail differs from the automatically verified one', channels: [], email: null, preferred_channel: null };
  const age = (now - Date.parse(m.confirmed_at)) / 864e5;
  if (!(age >= -1) || !/^[^\s@<>()",;:]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(m.email || '') || !/^https?:\/\/\S+$/.test(m.evidence_url || '')) return auto;
  const ok = age <= C.verification_max_age_days;
  return { status: 'VERIFIED', detail: ok ? 'confirmed by hand' : 'confirmed e-mail is outdated', channels: ok ? ['EMAIL'] : [], fact_channels: ['EMAIL'], email: ok ? m.email : null, fact_email: m.email,
    preferred_channel: ok ? 'EMAIL' : null, vacancy_url: m.evidence_url, attachments: auto.attachments || { documents: [], grouping: [] }, verified_on: new Date(m.confirmed_at).toISOString().slice(0, 10), confirmed_at: ok ? m.confirmed_at : null };
}
// profileOk / techError: a value for all jobs, or a function of the job's CV profile id.
function build(jobs, dups, toMatch, matches, profileOk, techError, recs = [], now = Date.now(), manual = []) {
  const per = (v, pid) => typeof v === 'function' ? v(pid) : v;
  const sent = new Map(toMatch.map(t => [t._index, t]));
  return jobs.map((j, i) => {
    const d = dups[i], t = sent.get(i), m = t ? matches.get(key(t.application_id, t.job_id)) : null;
    const pid = PROFILE_OF(t || j);
    const [queue, reasons, next] = classifyQueue(d, m, !!t, per(profileOk, pid), per(techError, pid));
    const hid = d && d.classification === 'EXISTING_UNSENT' ? d.matched_historical_id : null;
    const ids = [j.application_id, t && t.application_id, hid].filter(Boolean);
    return { test_id: j.test_id, profile_id: pid, application_id: (t ? t.application_id : hid || j.application_id) || null, discovery_application_id: j.application_id || null,
      job_id: j.job_id || null, company: j.company || null, title: j.title || null, location: j.location || null, job_url: j.job_url || null, application_method: j.application_method || null,
      application_email: j.application_email || null, verification: manualDelivery(j, ids, manual, verifiedDelivery(j, ids, recs, now), now), description: j.description ?? null, description_complete: j.description_complete === true,
      historical_status: d ? d.historical_status || null : null, duplicate_check: d ? d.classification : null,
      discovery_relevance: { score: j.relevance_score ?? null, match: j.relevance_match ?? null }, sent_to_matching: !!t,
      cv_match_score: m ? m.score : null, matching_decision: m ? m._decision : t ? 'NO RESULT' : 'NOT MATCHED (filtered before Ollama)', match_category: m ? m.category || null : null,
      queue, language_warnings: m ? arr(m.languageWarnings) : [], matched_skills: m ? arr(m.matchedSkills) : [], missing_mandatory_qualifications: m ? arr(m.missingMandatorySkills) : [],
      review_reasons: reasons.filter(Boolean), recommended_next_action: next, may_apply: false };
  });
}
function rank(records) {
  const q = Object.fromEntries(C.queue_order.map(k => [k, []]));
  // Similarly relevant = same score band; inside a band a usable verified e-mail route (EMAIL or BOTH) comes first. Thresholds are unchanged.
  const band = r => r.cv_match_score == null ? -1 : Math.floor(Number(r.cv_match_score) / C.similar_score_band), mail = r => ((r.verification || {}).channels || []).includes('EMAIL') ? 1 : 0;
  const entry = r => { const t = (C.entry_level_titles || {})[r.profile_id]; return t && new RegExp(t, 'i').test(r.title || '') ? 1 : 0; }; // junior titles first inside a band
  for (const r of records) q[r.queue].push(r);
  for (const k of C.queue_order) { q[k].sort((a, b) => band(b) - band(a) || entry(b) - entry(a) || mail(b) - mail(a) || (b.cv_match_score ?? -1) - (a.cv_match_score ?? -1) || (b.discovery_relevance.score ?? -1) - (a.discovery_relevance.score ?? -1) || String(a.company).localeCompare(String(b.company))); q[k].forEach((r, i) => { r.rank = i + 1; }); }
  return q;
}
function dayIn(v, tz) {
  const s = String(v ?? '').trim(); let m;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if ((m = s.match(/^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})$/))) return m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0');
  const d = new Date(s); if (!s || isNaN(d)) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
// Daily limit is a maximum, never a quota. Only applied records with an Applied Date count as sent.
function capacity(limitRaw, appliedDates, today, readyCount) {
  const warnings = []; let sentToday = 0;
  for (const [k, n] of Object.entries(appliedDates || {})) { const d = dayIn(k, C.timezone); if (d === null) { sentToday += n; warnings.push(n + ' applied date(s) not parseable; counted as today to stay within the limit'); } else if (d === today) sentToday += n; }
  const limit = Number.parseInt(limitRaw, 10);
  if (!Number.isFinite(limit) || limit < 0) return { limit: null, sent_today: sentToday, remaining: 0, approval_slots: 0, ready_over_capacity: readyCount, warnings: [...warnings, 'Invalid Daily Application Limit; capacity set to 0'] };
  const remaining = Math.max(0, limit - sentToday);
  return { limit, sent_today: sentToday, remaining, approval_slots: Math.min(remaining, readyCount), ready_over_capacity: Math.max(0, readyCount - remaining), warnings };
}
const applyCapacity = (q, cap) => q.READY_FOR_APPROVAL.forEach(r => { r.within_daily_capacity = r.rank <= cap.approval_slots; if (!r.within_daily_capacity) r.review_reasons.push('Exceeds remaining daily capacity; wait for a later day'); });

// Real jobs
const okRun = m => m && !m.error && m.profile;
const profiles = Object.fromEntries(m07s.filter(okRun).map(m => [m.profile.id, m.profile]));
const runOf = pid => m07s.find(m => m._pid === pid) || (m07s.length === 1 && !m07s[0]._pid ? m07s[0] : null);
const techError = pid => { const m = runOf(pid); return m && m.error ? String(m.error.message || m.error).slice(0, 200) : null; };
const profileOk = pid => { const p = profiles[pid]; return !!p && p.status === 'approved' && p.cv_hash_verified === true && p.simulate === 'none'; };
// Legacy single-profile field for callers (default profile first); per-record truth is profile_id + profiles.
const profile = profiles[C.default_profile] || Object.values(profiles)[0] || null;
const matches = new Map(m07s.flatMap(m => [...matchIndex(m)]));
const evs = $('Parse Employer Verification').all().map(i => i.json.data).filter(Boolean), isManual = d => d.schema === 'manual-verification/v1', man = evs.find(isManual);
const records = build(D.jobs, r08.current.jobs, F.data.jobs, matches, profileOk, techError, evs.find(d => !isManual(d)).records, Date.now(), man && [...(man.records || []), ...(man.skipped || []).map(id => ({ application_id: id, skip: true }))]);
const queues = rank(records);
const today = new Intl.DateTimeFormat('en-CA', { timeZone: C.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const cap = capacity(r08.settings['Daily Application Limit'], r08.history.applied_dates, today, queues.READY_FOR_APPROVAL.length);
applyCapacity(queues, cap);
const sentIds = new Set(F.data.jobs.map(j => j._index));
const checks = {
  every_record_accounted_once: records.length === D.jobs.length && C.queue_order.reduce((n, k) => n + queues[k].length, 0) === D.jobs.length,
  blocked_never_sent_to_ollama: r08.current.jobs.every((d, i) => C.match_classes.includes(d.classification) || !sentIds.has(i)),
  workflow_07_received_only_filtered_jobs: m07s.length ? m07s.filter(okRun).reduce((n, m) => n + ((m.totals || {}).input || 0), 0) + F.data.jobs.filter(j => { const m = runOf(PROFILE_OF(j)); return !okRun(m); }).length === F.data.jobs.length : F.data.jobs.length === 0,
  existing_unsent_keep_historical_ids: records.filter(r => r.duplicate_check === 'EXISTING_UNSENT').every((r, _, a) => { const d = r08.current.jobs[records.indexOf(r)]; return r.application_id === d.matched_historical_id; }),
  rejected_never_ready: !queues.READY_FOR_APPROVAL.some(r => r.matching_decision !== 'ELIGIBLE'),
  manual_reviews_never_ready: !queues.READY_FOR_APPROVAL.some(r => r.matching_decision === 'MANUAL REVIEW'),
  empty_ready_queue_handled: Array.isArray(queues.READY_FOR_APPROVAL),
  all_may_apply_false: records.every(r => r.may_apply === false),
  email_only_from_verified_vacancy: records.every(r => !r.verification.email || (r.verification.status === 'VERIFIED' && r.verification.channels.includes('EMAIL')))
};
const ollama = m07 ? { jobs_analyzed: (m07.totals || {}).input ?? null, retries: m07.retries ?? null, requests: ((m07.totals || {}).input || 0) + (m07.retries || 0), failures: m07.ollamaFailures ?? null, invalid_json: m07.invalidAiJson ?? null, incomplete: m07.incompleteAnalyses ?? null, model: m07.model || null, seconds: m07.processingSeconds ?? null } : { jobs_analyzed: 0, requests: 0, note: 'Workflow 07 not called (no jobs passed filtering)' };

// Synthetic tests (isolated; matches come from fixtures, never from Ollama)
const synMatches = matchIndex(fx.matches);
const synRecords = build(fx.jobs, fx.dups, F.synthetic_selection.toMatch, synMatches, true, null);
const synQueues = rank(synRecords.map(r => ({ ...r })));
const profileTest = build([fx.jobs[0]], [fx.dups[0]], [{ ...F.synthetic_selection.toMatch.find(t => t.test_id === 'Q01'), _index: 0 }], synMatches, false, null)[0].queue;
const emptyIdx = ['Q10', 'Q11'].map(t => fx.jobs.findIndex(j => j.test_id === t));
const emptyTest = rank(build(emptyIdx.map(i => fx.jobs[i]), emptyIdx.map(i => fx.dups[i]), F.synthetic_selection.toMatch.filter(t => emptyIdx.includes(t._index)).map(t => ({ ...t, _index: emptyIdx.indexOf(t._index) })), synMatches, true, null)).READY_FOR_APPROVAL.length;
const capResults = fx.capacity_cases.map(c => ({ id: c.id, ...capacity(c.limit, c.dates, fx.today, c.ready) }));
return [{ json: { today, timezone: C.timezone, profile, profiles, matching_runs: m07s.map(m => ({ profile: m._pid, error: m.error ? String(m.error.message || m.error).slice(0, 200) : null, jobs: (m.totals || {}).input ?? null })), capacity: cap, queues, checks, ollama, held_before_matching: F.held,
  synthetic: { records: synRecords.map(r => ({ test_id: r.test_id, queue: r.queue, application_id: r.application_id, sent: r.sent_to_matching })), ready_ranks: synQueues.READY_FOR_APPROVAL.map(r => r.test_id), profile_unverified_queue: profileTest, empty_ready_count: emptyTest, capacity: capResults,
  verification: fx.verification_cases.map(c => { const v = verifiedDelivery(c.job, [c.job.application_id], c.recs, fx.verification_now); return { id: c.id, actual: [v.status, v.channels.join('+') || '-', v.email || '-'].join(' | ') }; }),
  email_first: rank([['A', 88, 0], ['B', 85, 1], ['C', 84, 1], ['D', 91, 0]].map(([company, s, m]) => ({ company, queue: 'READY_FOR_APPROVAL', cv_match_score: s, discovery_relevance: {}, verification: { channels: m ? ['EMAIL'] : [] } }))).READY_FOR_APPROVAL.map(r => r.company).join('') } } }];