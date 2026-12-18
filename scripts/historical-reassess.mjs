#!/usr/bin/env node
// Step 12C: explicit historical reassessment of unsent Applications rows. Read-only towards Sheets, n8n, Gmail and approvals.
//
//   node scripts/historical-reassess.mjs build  <sheets.json> [out]   live sheet snapshot -> open vacancies as EXISTING_UNSENT jobs
//   node scripts/historical-reassess.mjs report <sheets.json> <jobs.json> <wf09-final-summary.json>
//
// sheets.json: { Applications: [rows], "Review Queue": [rows], "Document Review": [rows], Blocklist: [rows] } (read-only batchGet).
// Historical IDs are kept; a record is never relabelled NEW. Matching (WF07) and duplicates (WF08) come from a WF09 run on the
// built file. The live automatic policy stays NEW-only: this report only says which rows WOULD qualify under the explicit policy.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const UNSENT = 'Ready - awaiting approval';
const norm = s => String(s || '').trim().toLowerCase();

// Rows that must not be touched: submitted, drafted, skipped, blocked, already in document review, or decided by a human.
export function exclusion(row, { review = new Map(), docs = new Set(), blocked = [] } = {}) {
  if (row['Application Status'] !== UNSENT) return 'submitted or not unsent (' + row['Application Status'] + ')';
  if (/draft|sent|submi|skip|block|portal/i.test(row['Tracking Status'] || '')) return 'tracking: ' + row['Tracking Status'];
  if (docs.has(row['Application ID'])) return 'in document review (approved earlier)';
  const hd = review.get(row['Application ID']);
  if (hd && hd !== 'Pending') return 'human decision: ' + hd;
  if (blocked.some(b => b && norm(row.Company).includes(b))) return 'blocklisted company';
  return null;
}

// Explicit historical policy: same bar as the live NEW policy (score >= 85, ELIGIBLE, READY, no gaps/warnings, verified e-mail),
// plus: still unsent, no human decision, open now, WF08 says EXISTING_UNSENT with the SAME historical ID.
export const HIST_MIN_SCORE = 85;
// q = WF09 record (verification included); warnings as WF11 derives them from review_reasons.
export function historicalBlockers(q, ver = q.verification) {
  const why = [];
  if (q.duplicate_check !== 'EXISTING_UNSENT') why.push('duplicate check ' + q.duplicate_check);
  if (q.application_id !== q.discovery_application_id) why.push('historical ID mismatch');
  if (q.queue !== 'READY_FOR_APPROVAL') why.push('queue ' + q.queue);
  if (q.matching_decision !== 'ELIGIBLE') why.push('matching ' + q.matching_decision);
  if (!(Number(q.cv_match_score) >= HIST_MIN_SCORE)) why.push('score ' + q.cv_match_score + ' < ' + HIST_MIN_SCORE);
  if ((q.missing_mandatory_qualifications || []).length) why.push('mandatory gaps');
  if ((q.review_reasons || []).some(x => !/^ELIGIBLE with score \d+$/.test(String(x)))) why.push('warnings');
  if (!ver || !(ver.channels || []).includes('EMAIL')) why.push(ver && (ver.channels || []).includes('PORTAL') ? 'portal only' : 'no verified e-mail');
  return why;
}

const arg = process.argv.slice(2);
if (arg[0] === 'build') {
  const sh = JSON.parse(readFileSync(arg[1], 'utf8'));
  const CO = process.env.CAREER_OPS_DIR || join(process.env.HOME, 'Desktop/career-ops');
  const { makeHttpCtx, sleep } = await import(join(CO, 'providers/_http.mjs'));
  const { htmlToText } = await import(join(CO, 'providers/_html-to-text.mjs'));
  const { isJobPosting, flattenJsonLd } = await import(join(CO, 'providers/_json-ld.mjs'));
  const ctx = makeHttpCtx(), text = s => (s ? htmlToText(String(s), { cap: Infinity }) : '');
  const ctxs = { review: new Map(sh['Review Queue'].map(r => [r['Application ID'], r['Human Decision'] || 'Pending'])),
    docs: new Set(sh['Document Review'].map(r => r['Application ID'])), blocked: (sh.Blocklist || []).map(r => norm(r.Company)).filter(Boolean) };
  const excluded = {}, jobs = [];
  for (const row of sh.Applications) {
    const ex = exclusion(row, ctxs);
    if (ex) { (excluded[ex] ??= []).push(row['Application ID']); continue; }
    const url = row['Job URL'], base = { application_id: row['Application ID'], status_label: 'EXISTING_UNSENT', company: row.Company,
      title: row['Job Title'], location: row.Location || null, country: row.Country || 'Germany', job_url: url, application_email: null,
      published_date: null, contract_type: null, working_time: null, discovery_profile: 'email-marketing', historical_reassessment: true };
    let job = null, why = 'not open';
    if (/arbeitsagentur\.de/.test(url)) {
      const refnr = decodeURIComponent(url.split('/').pop().split('?')[0]);
      await sleep(250, ctx);
      const d = await ctx.fetchJson(`https://rest.arbeitsagentur.de/jobboerse/jobsuche-service/pc/v4/jobdetails/${Buffer.from(refnr).toString('base64url')}`,
        { headers: { 'X-API-Key': 'jobboerse-jobsuche', accept: 'application/json' }, redirect: 'error', timeoutMs: 12_000 }).catch(() => null);
      if (d?.referenznummer === refnr && d?.stellenangebotsTitel) job = { ...base, job_id: `arbeitsagentur:${refnr}`, source: 'arbeitsagentur',
        company: d.firma || row.Company, title: d.stellenangebotsTitel, description: text(d.stellenangebotsBeschreibung), description_complete: true,
        published_date: d.datumErsteVeroeffentlichung || null, application_method: 'arbeitsagentur.de (Bewerben on the posting)',
        working_time: d.arbeitszeitVollzeit === true ? 'full-time' : d.arbeitszeitVollzeit === false ? 'part-time' : null };
    } else {
      const html = await ctx.fetchText(url, { redirect: 'error', timeoutMs: 15_000 }).catch(() => null);
      let p = null;
      for (const m of String(html || '').matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) { try { p ||= flattenJsonLd(JSON.parse(m[1])).find(isJobPosting); } catch {} }
      if (!html) why = 'page unavailable (closed or not checkable)';
      else if (!p) why = 'no JobPosting on page (not verifiable as open)';
      else if (p.validThrough && new Date(p.validThrough) < new Date()) why = 'expired (validThrough)';
      else job = { ...base, job_id: `${new URL(url).hostname}:${url.split('/').filter(Boolean).pop()}`, source: new URL(url).hostname,
        description: text(p.description), description_complete: !!p.description, application_method: 'employer posting' };
    }
    if (job) jobs.push(job); else (excluded['vacancy ' + why] ??= []).push(row['Application ID']);
  }
  const out = arg[2] || join(ROOT, 'local-files/jobs/historical-reassess.json');
  writeFileSync(out, JSON.stringify({ generated_at: new Date().toISOString(), discovery_profile: 'email-marketing', untrusted_fields: ['description', 'title', 'company'], excluded, jobs }, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ open: jobs.length, excluded: Object.fromEntries(Object.entries(excluded).map(([k, v]) => [k, v.length])) }, null, 1));
} else if (arg[0] === 'report') {
  const [sh, built, fs] = arg.slice(1).map(f => JSON.parse(readFileSync(f, 'utf8')));
  const all = Object.values(fs.queues || {}).flat();
  const rows = all.map(q => ({ id: q.application_id, company: q.company, title: q.title, score: q.cv_match_score, decision: q.matching_decision,
    channels: (q.verification || {}).channels || [], blockers: historicalBlockers(q) }));
  const count = (xs, f) => xs.reduce((m, x) => { for (const k of [].concat(f(x))) m[k] = (m[k] || 0) + 1; return m; }, {});
  console.log(JSON.stringify({ unsent_live: sh.Applications.filter(r => r['Application Status'] === UNSENT).length,
    excluded_before_matching: Object.fromEntries(Object.entries(built.excluded).map(([k, v]) => [k, v.length])), matched: rows.length,
    decisions: count(rows, r => r.decision), blockers: count(rows, r => r.blockers.length ? r.blockers.map(b => b.replace(/^score .*/, 'score < ' + HIST_MIN_SCORE)) : ['QUALIFIES']),
    verified_email: rows.filter(r => r.channels.includes('EMAIL')).length, portal_only: rows.filter(r => r.channels.length && !r.channels.includes('EMAIL')).length,
    qualifying: rows.filter(r => !r.blockers.length), eligible: rows.filter(r => r.decision === 'ELIGIBLE') }, null, 1));
} else if (arg[0]) { console.error('usage: historical-reassess.mjs build <sheets.json> [out] | report <sheets.json> <jobs.json> <wf09-summary.json>'); process.exitCode = 2; }
