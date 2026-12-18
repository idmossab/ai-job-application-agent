// Validate Sync (Workflow 14, adapted from Workflow 10): read-back checks against the sync plan. Plan rows for existing ids are partial,
// so each written cell is compared only where the plan wrote it. Human edits made during the run stay untouched.
const plan = $('Guard Resets').first().json;
const sheet = $input.all().map(i => i.json).filter(r => r && r['Application ID']);
const ids = sheet.map(r => String(r['Application ID']));
const live = sheet.filter(r => !String(r['Application ID']).startsWith('AUDIT|'));
const byId = new Map(sheet.map(r => [String(r['Application ID']), r]));
const written = plan.rows;
const createdIds = written.filter(r => !String(r['Application ID']).startsWith('AUDIT|') && !plan.existing_ids.includes(r['Application ID'])).map(r => r['Application ID']);
const same = (a, b) => String(a === undefined ? '' : a) === String(b === undefined ? '' : b);
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;
const checks = {
  zero_duplicate_ids: new Set(ids).size === ids.length,
  all_written_rows_present: written.every(r => byId.has(String(r['Application ID']))),
  new_rows_pending: createdIds.every(id => byId.get(id)['Review Decision'] === 'Pending'),
  written_cells_match_plan: written.every(r => {
    const s = byId.get(String(r['Application ID'])) || {};
    return Object.keys(r).every(c => same(s[c], r[c]));
  }),
  resets_are_pending: written.filter(r => 'Review Decision' in r).every(r => r['Review Decision'] === 'Pending' || String(r['Application ID']).startsWith('AUDIT|')),
  decision_dates_iso_or_empty: written.filter(r => 'Decision Date' in r && !String(r['Application ID']).startsWith('AUDIT|')).every(r => r['Decision Date'] === '' || ISO_UTC.test(r['Decision Date'])),
  scores_numeric: live.every(r => r['Match Score'] === '' || r['Match Score'] === undefined || Number.isFinite(Number(r['Match Score']))),
  decisions_valid: sheet.every(r => ['Pending', 'Approve', 'Regenerate', 'Skip'].includes(r['Review Decision']))
};
const failed = Object.keys(checks).filter(k => !checks[k]);
return [{ json: {
  result: failed.length ? 'FAILED' : 'PASSED',
  failed_checks: failed,
  checks,
  counts: {
    sheet_rows_total: sheet.length, live_rows: live.length, audit_rows: sheet.length - live.length,
    written_this_run: written.length, created_this_run: createdIds.length,
    pending: live.filter(r => r['Review Decision'] === 'Pending').length,
    approved: live.filter(r => r['Review Decision'] === 'Approve').length
  },
  sync_stats: plan.stats,
  safety: 'Approve = final document approval only. Nothing is sent. No Gmail. Only the Document Review tab is written.'
} }];
