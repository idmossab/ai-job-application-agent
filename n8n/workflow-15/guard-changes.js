// Guard Changes (Workflow 15): runs on a fresh read just before writing. Skips every row that changed since the plan, finds rows by
// Application ID, never adds an existing ID, and stops if a self-test failed.
const plan = $('Build Tracking Plan').first().json, values = $input.first().json.values || [], header = values[0] || [];
if (plan.self_tests.failed.length) throw new Error('Self-tests failed (' + plan.self_tests.failed.join(', ') + '): nothing written.');
const tidy = x => { const a = x.slice(); while (a.length && a[a.length - 1] === '') a.pop(); return a; };
const letter = i => (i >= 26 ? String.fromCharCode(64 + Math.floor(i / 26)) : '') + String.fromCharCode(65 + i % 26);
const idCol = header.indexOf('Application ID'), ids = values.map(r => String(r[idCol] || '').trim()), data = [], written = [], skipped = [];
let next = values.length;
for (const p of plan.patches) {
  const missing = Object.keys(p.set).filter(c => !header.includes(c)), at = ids.indexOf(p.id);
  if (missing.length) throw new Error('Columns missing: ' + missing.join(', '));
  if (p.create ? at >= 0 : at < 1 || ids.lastIndexOf(p.id) !== at || JSON.stringify(tidy(values[at])) !== p.expect) { skipped.push(p.id); continue; }
  const row = p.create ? next++ : at;
  for (const [c, v] of Object.entries(p.set)) data.push({ range: 'Applications!' + letter(header.indexOf(c)) + (row + 1), values: [[v]] });
  written.push(p.id);
}
return [{ json: { any: data.length > 0, written, skipped, body: { valueInputOption: 'RAW', data } } }];