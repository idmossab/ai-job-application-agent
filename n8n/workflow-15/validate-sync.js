// Validate Sync (Workflow 15): every planned cell is stored, every other cell and every earlier record is unchanged.
const G = $('Guard Changes').first().json, P = $('Build Tracking Plan').first().json, before = $('Re-read Applications').first().json.values, after = $input.first().json.values;
const byId = v => new Map(v.slice(1).filter(r => r[0]).map(r => [String(r[0]), r])), b = byId(before), a = byId(after), H = after[0], cell = (r, i) => r && r[i] !== undefined ? r[i] : '';
const set = new Map(P.patches.filter(p => G.written.includes(p.id)).map(p => [p.id, p.set])), created = P.patches.filter(p => p.create && G.written.includes(p.id)).length;
const checks = {
  no_duplicate_ids: a.size === after.slice(1).filter(r => r[0]).length,
  all_records_kept: [...b.keys()].every(id => a.has(id)) && a.size === b.size + created,
  written_cells_match: [...set].every(([id, s]) => Object.entries(s).every(([c, v]) => cell(a.get(id), H.indexOf(c)) === v)),
  other_cells_unchanged: [...b].every(([id, r]) => H.every((c, i) => (set.get(id) && c in set.get(id)) || cell(a.get(id), i) === cell(r, i)))
};
const failed = Object.keys(checks).filter(k => !checks[k]);
return [{ json: { result: failed.length ? 'FAILED' : 'PASSED', failed_checks: failed, records: a.size } }];