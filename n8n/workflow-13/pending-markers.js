
// Pending Markers: written BEFORE the Gmail call. If the run stops after Gmail but before the ledger, the next run is blocked
// instead of creating a second draft.
const dir = String($('Configuration').first().json.draft_ledger_dir).replace(/\/$/, '');
return $input.all().map(i => {
  const p = i.json, path = dir + '/' + p.key + '.pending.json';
  const body = JSON.stringify({ schema: 'gmail-draft-pending/v1', key: p.key, source: p.source, application_id: p.application_id, version: p.version, to: p.to, subject: p.subject, attempted_at: new Date().toISOString() }, null, 2) + '\n';
  return { json: { path }, binary: { data: { data: Buffer.from(body, 'utf8').toString('base64'), mimeType: 'application/json', fileName: path.split('/').pop() } } };
});