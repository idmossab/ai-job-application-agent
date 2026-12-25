// Confirmation File (Workflow 16): the human confirmations for Workflow 09, and the jobs discovery must keep in its dataset; skipped jobs are stopped by Workflow 09.
const P = $('Build Plan').first().json, doc = { schema: 'manual-verification/v1', generated_at: new Date().toISOString(), records: P.records, open: P.open, skipped: P.skipped };
return [{ json: { path: $('Configuration').first().json.file }, binary: { data: { data: Buffer.from(JSON.stringify(doc, null, 2) + '\n', 'utf8').toString('base64'), mimeType: 'application/json', fileName: 'manual-verification.json' } } }];
