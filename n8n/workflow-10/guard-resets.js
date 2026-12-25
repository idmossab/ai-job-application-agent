// Guard Resets (Workflow 10): runs after "Re-read Before Write". Drops each planned reset whose Human Decision changed
// since the first read, so an invalidation never overwrites a decision the human made during the run (Sheets has no
// compare-and-set: the remaining window is this re-read to the upsert, seconds). Strips _seen_*. The same applies
// to an approval taken from a confirmation in Email Verification, also when the notes changed.
const plan = $('Build Sync Plan').first().json;
const current = new Map($input.all().map(i => i.json).filter(r => r && r['Application ID']).map(r => [String(r['Application ID']), r]));
const kept = [];
const rows = plan.rows.map(r => {
  if (!('_seen_decision' in r)) return r;
  const { _seen_decision, _seen_notes, ...row } = r, now = current.get(row['Application ID']) || {};
  if (String(now['Human Decision'] || '') === _seen_decision && (_seen_notes === undefined || String(now['User Notes'] || '').trim() === _seen_notes)) return row;
  delete row['Human Decision'];
  if (_seen_notes !== undefined) { delete row['User Notes']; delete row['Decision Date']; } // approval from a confirmation
  row['Preparation Status'] = 'Decision changed during sync - left as set by the reviewer; re-checked next run';
  kept.push(row['Application ID']);
  return row;
});
return [{ json: { ...plan, rows, resets_skipped_for_concurrent_edit: kept } }];
