// Validate Sync (Workflow 16): every planned cell is stored, every other cell of the tab is unchanged.
const G = $('Guard Changes').first().json, before = $('Re-read Before Write').first().json.values, after = $input.first().json.values, head = after[0], at = (v, r, c) => (v[r] || [])[c] ?? '';
const set = new Map(G.written.map(w => [w.row, w.set])), failed = [];
for (let r = 0; r < after.length; r++) head.forEach((h, c) => { const s = set.get(r); if (at(after, r, c) !== (s && h in s ? s[h] : at(before, r, c))) failed.push((r + 1) + ' ' + h); });
if (after.length < before.length) failed.push('rows missing');
return [{ json: { result: failed.length ? 'FAILED' : 'PASSED', failed_cells: failed.slice(0, 20), rows: after.length - 1 } }];
