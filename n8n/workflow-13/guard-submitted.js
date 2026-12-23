// Guard Submitted (Workflow 13): reads the live Applications and Blocklist sheets immediately before any Gmail draft and drops every
// planned draft whose application is already submitted, answered or closed, whose company is blocklisted, or whose vacancy (same job URL,
// or same company + title) was already submitted under another Application ID. Independent of document-approval.json
// (approval_files_enabled) and of the draft ledger. Fails closed: if the sheets cannot be verified, nothing is created.
const res = $('Read Applications Status').first().json || {}, ranges = Array.isArray(res.valueRanges) ? res.valueRanges : [];
const tab = n => ranges.find(v => String(v.range || '').replace(/'/g, '').startsWith(n + '!'));
const apps = tab('Applications'), values = apps && Array.isArray(apps.values) ? apps.values : null, bl = tab('Blocklist');
if (!bl) throw new Error('Blocklist sheet could not be verified: no draft created.');
if (!values || !values.length) throw new Error('Applications sheet could not be verified (no rows returned): no draft created.');
const head = values[0].map(h => String(h ?? '').trim()), col = n => head.indexOf(n);
const need = ['Application ID', 'Application Status', 'Applied Date'];
const lacking = need.filter(n => col(n) < 0);
if (lacking.length) throw new Error('Applications sheet could not be verified (missing column: ' + lacking.join(', ') + '): no draft created.');
const cell = (r, n) => (col(n) < 0 ? '' : String(r[col(n)] ?? '').trim());
// Same vocabulary as Workflows 12/14/15: any of these means the application left the "unsent" state.
const DONE = /applied|sent|submitted|response received|interview|rejected|offer|follow|closed|withdrawn/i;
const done = new Map(), sentVacancy = new Map(), norm = v => String(v ?? '').trim().toLowerCase().replace(/\/+$/, '');
for (const r of values.slice(1)) {
  const id = cell(r, 'Application ID');
  if (!id) continue;
  const why = DONE.test(cell(r, 'Application Status')) ? 'Application Status is ' + cell(r, 'Application Status')
    : cell(r, 'Applied Date') ? 'Applied Date is set' : cell(r, 'Submission Confirmation') ? 'Submission Confirmation is ' + cell(r, 'Submission Confirmation')
    : DONE.test(cell(r, 'Tracking Status')) ? 'Tracking Status is ' + cell(r, 'Tracking Status') : '';
  if (why && !done.has(id)) done.set(id, why);
  if (why) for (const k of [cell(r, 'Job URL') && 'url|' + norm(cell(r, 'Job URL')), cell(r, 'Company') && cell(r, 'Job Title') && 'ct|' + norm(cell(r, 'Company')) + '|' + norm(cell(r, 'Job Title'))])
    if (k && !sentVacancy.has(k)) sentVacancy.set(k, id);
}
const blocked = new Set(((bl && bl.values) || []).slice(1).flat().map(norm).filter(Boolean));
const why = p => {
  if (done.has(p.application_id)) return 'already submitted: ' + done.get(p.application_id);
  const j = p.job || {};
  if (j.company && blocked.has(norm(j.company))) return 'company is on the Blocklist';
  const dup = [j.job_url && 'url|' + norm(j.job_url), j.company && j.title && 'ct|' + norm(j.company) + '|' + norm(j.title)].map(k => k && sentVacancy.get(k)).find(x => x && x !== p.application_id);
  return dup ? 'same vacancy already submitted as ' + dup : '';
};
const planned = $('Drafts To Create').all().map(i => i.json).filter(p => p && !p.none);
const dropped = planned.filter(p => why(p)).map(p => ({ key: p.key, application_id: p.application_id, reason: why(p) }));
const keep = planned.filter(p => !why(p));
if (!keep.length) return [{ json: { none: true, blocked: dropped, checked_rows: values.length - 1 } }];
return keep.map(p => ({ json: { ...p, _guard: { blocked: dropped, checked_rows: values.length - 1 } } }));
