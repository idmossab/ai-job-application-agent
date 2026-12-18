// Guard Resets (Workflow 14, adapted from Workflow 10): runs after "Re-read Before Write". Drops each planned reset whose Human Decision changed
// since the first read, so an invalidation never overwrites a decision the human made during the run (Sheets has no
// compare-and-set: the remaining window is this re-read to the upsert, seconds). Strips _seen_decision.
const plan = $('Evaluate & Plan').first().json;
const current = new Map($input.all().map(i => i.json).filter(r => r && r['Application ID']).map(r => [String(r['Application ID']), String(r['Review Decision'] || '')]));
const kept = [];
const rows = plan.rows.map(r => {
  if (!('_seen_decision' in r)) return r;
  const { _seen_decision, ...row } = r;
  if (current.get(row['Application ID']) === _seen_decision) return row;
  delete row['Review Decision'];
  row['Preparation Status'] = 'Decision changed during sync - left as set by the reviewer; re-checked next run';
  kept.push(row['Application ID']);
  return row;
});
return [{ json: { ...plan, rows, resets_skipped_for_concurrent_edit: kept } }];
