// Guard Changes (Workflow 16): runs on a fresh read just before writing. Rows the human changed or moved meanwhile wait for the next
// run; an existing Application ID is never added again. Only system cells are written.
const P = $('Build Plan').first().json, values = $input.first().json.values || [], head = (values[0] || []).map(String), data = [], written = [], skipped = [];
const HUMAN = ['Manual Email', 'Evidence URL', 'Application Instructions'], letter = i => String.fromCharCode(65 + i), ids = values.map(r => String(r[head.indexOf('Application ID')] ?? '').trim());
let next = values.length;
for (const p of P.patches) {
  if (Object.keys(p.set).some(c => !head.includes(c) || (!p.create && (HUMAN.includes(c) || c === 'Verification Decision')))) throw new Error('Plan touches a human column: nothing written.');
  if (p.create ? ids.includes(p.id) : JSON.stringify((values[p.row] || []).slice(0, head.indexOf('Status'))) !== p.expect) { skipped.push(p.id); continue; }
  const row = p.create ? next++ : p.row;
  for (const [c, v] of Object.entries(p.set)) data.push({ range: "'Email Verification'!" + letter(head.indexOf(c)) + (row + 1), values: [[v]] });
  written.push({ id: p.id, row, set: p.set });
}
return [{ json: { any: data.length > 0, written, skipped, body: { valueInputOption: 'RAW', data } } }];
