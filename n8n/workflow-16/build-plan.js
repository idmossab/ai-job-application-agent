// Build Plan (Workflow 16): which jobs need a human to look up the application e-mail, and which rows the human confirmed.
// Source: the latest cached matching results in the Review Queue tab (no new matching). Human cells are only read here.
const COLS = ['Application ID', 'Company', 'Job Title', 'Score', 'Job URL', 'Manual Email', 'Evidence URL', 'Application Instructions', 'Verification Decision', 'Status'];
const CONFIRMED = 'Confirmed - email application allowed', MAX_AGE_DAYS = 14; // same age limit as automatic verification (Workflow 09)
// Tracking Status values of a finished application (Workflow 15): its confirmation is never handed on again.
const FINISHED = ['Draft Created', 'Applied', 'Response Received', 'Interview', 'Rejected', 'Offer Received', 'Follow-up Required'];
const POLICY_VIA = 'auto-policy/v1', POLICY_MIN_SCORE = { default: 75, fullstack: 75 };
const str = v => String(v ?? '').trim(), norm = v => str(v).toLowerCase();
const toRows = v => { const [h, ...b] = v && v.length ? v : [[]]; return b.map(x => Object.fromEntries(h.map((c, i) => [c, x[i] ?? '']))); };
const gone = q => /^(Stale|Unavailable)/.test(str(q['Preparation Status']));
const HARMLESS = /^(ELIGIBLE with score \d+$|Language warning|Exceeds remaining daily capacity)/;
// The queue cell alone proves nothing: an address typed there by hand has no VERIFIED status. It is taken over as Manual Email, unconfirmed.
const verifiedMail = q => /^VERIFIED/.test(str(q['Verification Status'])) && !!str(q['Verified Application Email']);
const undecided = q => ['', 'Pending'].includes(str(q['Human Decision']));

// Passes every automatic check except the verified address (same rules as policyBlockers), or a human already approved the job.
function suitable(q) {
  if (!/^APP-[A-Z0-9]{8,}$/.test(str(q['Application ID'])) || gone(q)) return false;
  if (str(q['Human Decision']) === 'Approve') return true;
  return undecided(q) && str(q['Matching Decision']) === 'ELIGIBLE' && !str(q['Missing Requirements']) && !str(q['Historical Status']) &&
    Number(q['Match Score']) >= (POLICY_MIN_SCORE[q['CV Profile']] || POLICY_MIN_SCORE.default) && str(q['Review Reasons']).split('\n').filter(Boolean).every(x => HARMLESS.test(x));
}
function problem(row) {
  const mail = str(row['Manual Email']);
  if (!mail) return 'enter the Manual Email';
  if (!/^[^\s@<>()",;:]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(mail)) return 'Manual Email must be one plain e-mail address';
  if (/^(no-?reply|do-?not-?reply)/i.test(mail)) return 'a no-reply address cannot receive applications';
  if (!/^https?:\/\/[^\s]+\.[^\s]+$/i.test(str(row['Evidence URL']))) return 'enter the Evidence URL (the page that shows the address)';
  return null;
}
function plan(tab, queue, apps, previous, nowIso) {
  const head = (tab[0] || []).map(str), missing = COLS.filter(c => !head.includes(c));
  if (missing.length) throw new Error('Email Verification header missing: ' + missing.join(', '));
  const rows = toRows(tab), rq = new Map(toRows(queue).map(q => [str(q['Application ID']), q])), tracked = new Map(toRows(apps).map(a => [str(a['Application ID']), str(a['Tracking Status'])]));
  const old = new Map(((previous && previous.records) || []).map(r => [r.application_id, r])), count = new Map(), patches = [], records = [], open = [];
  for (const r of rows) count.set(str(r['Application ID']), (count.get(str(r['Application ID'])) || 0) + 1);
  rows.forEach((row, i) => {
    const id = str(row['Application ID']), q = rq.get(id), decision = str(row['Verification Decision']), set = {};
    if (!id) return;
    let status;
    if (count.get(id) > 1) status = 'Two rows have this Application ID: delete one';
    else {
      const why = decision === CONFIRMED ? problem(row) : null, done = tracked.get(id);
      if (decision === CONFIRMED && !why && !FINISHED.includes(done)) {
        const rec = { application_id: id, company: str(row.Company), title: str(row['Job Title']), email: str(row['Manual Email']), evidence_url: str(row['Evidence URL']), instructions: str(row['Application Instructions']) };
        const was = old.get(id), same = was && Object.keys(rec).every(k => was[k] === rec[k]);
        records.push({ ...rec, confirmed_at: same ? was.confirmed_at : nowIso });
      }
      const at = (records.find(x => x.application_id === id) || {}).confirmed_at;
      if (done) status = done;
      else if (decision === 'Skip') status = 'Skipped by you';
      else if (decision === 'No email application') status = 'No e-mail application: apply on the employer page';
      else if (decision === CONFIRMED) {
        open.push(id);
        status = why ? 'Incomplete: ' + why : Date.parse(nowIso) - Date.parse(at) > MAX_AGE_DAYS * 864e5 ? 'Confirmation is older than ' + MAX_AGE_DAYS + ' days: set Pending, check again, then confirm after the next sync'
          : !q || gone(q) ? 'Confirmed - the job is not in the latest analysis' : !undecided(q) && str(q['Human Decision']) !== 'Approve' ? 'Confirmed - but decided otherwise in Review Queue'
          : suitable(q) ? 'Confirmed - being processed' : 'Confirmed - also needs your Approve in Review Queue';
      } else {
        open.push(id);
        status = q && !gone(q) && verifiedMail(q) ? 'E-mail verified automatically: nothing to do' : !q || gone(q) ? 'No longer in the latest analysis' : !suitable(q) ? 'No longer eligible: see Review Queue'
          : str(row['Manual Email']) ? 'E-mail entered: choose the Verification Decision' : 'Waiting for your check';
      }
      if (q && !gone(q) && !done && row.Score !== q['Match Score']) set.Score = q['Match Score'];
    }
    if (str(row.Status) !== status) set.Status = status;
    if (Object.keys(set).length) patches.push({ id, row: i + 1, set, expect: JSON.stringify(tab[i + 1].slice(0, head.indexOf('Status'))) });
  });
  for (const [id, q] of rq) if (!count.has(id) && suitable(q) && !verifiedMail(q) && !tracked.get(id)) {
    open.push(id);
    const typed = str(q['Verified Application Email']);
    patches.push({ id, create: true, set: { 'Application ID': id, Company: q.Company, 'Job Title': q['Job Title'], Score: q['Match Score'], 'Job URL': q['Job URL'], ...(typed ? { 'Manual Email': typed } : {}),
      'Verification Decision': 'Pending', Status: typed ? 'E-mail entered: choose the Verification Decision' : 'Waiting for your check' } });
  }
  return { patches, records, open, confirmed_key: records.map(r => r.application_id + '@' + r.confirmed_at).sort().join(',') || 'none' };
}
const V = $('Read Sheets').first().json.valueRanges || [], sheet = n => (V.find(v => String(v.range).replace(/'/g, '').startsWith(n + '!')) || {}).values || [];
if (!sheet('Review Queue').length || !sheet('Applications').length) throw new Error('Review Queue or Applications could not be read: nothing changed.');
const prev = $('Parse Previous Confirmations').all().map(i => i.json && i.json.data).find(d => d && d.schema === 'manual-verification/v1');
return [{ json: plan(sheet('Email Verification'), sheet('Review Queue'), sheet('Applications'), prev, new Date().toISOString()) }];
