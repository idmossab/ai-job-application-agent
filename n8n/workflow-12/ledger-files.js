
// Ledger Files (Workflow 12, dry_run=false only): one manifest per prepared delivery, so the same version is never prepared twice.
// No e-mail text, no sending. Returns a marker item when there is nothing to write.
const cfg = $('Configuration').first().json, E = $('Evaluate & Route').first().json;
const dir = String(cfg.delivery_ledger_dir).replace(/\/$/, '');
const ready = E.records.filter(r => r.delivery_ready);
if (!ready.length) return [{ json: { none: true } }];
return ready.map(r => {
  const delivery = r.route === 'EMAIL_APPLICATION' ? { channel: r.delivery.channel, required_documents: r.delivery.required_documents, verified_on: r.delivery.verified_on, to: r.delivery.to, subject: r.delivery.subject, attachments: r.delivery.attachments } : r.delivery;
  const body = JSON.stringify({ schema: 'delivery-prepared/v1', application_id: r.application_id, version: r.version, route: r.route, prepared_at: E.evaluated_at,
    document_review_status: r.document_review_status, delivery }, null, 2) + '\n';
  const path = dir + '/' + r.application_id + '-' + r.version + '.json';
  return { json: { path }, binary: { data: { data: Buffer.from(body, 'utf8').toString('base64'), mimeType: 'application/json', fileName: path.split('/').pop() } } };
});