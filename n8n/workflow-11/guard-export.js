// Guard Export (Workflow 11): runs after "Re-read Review Queue", immediately before any file is written. Drops each
// planned export whose sheet row changed since the first read, then forms batches (max 5) and the files to write:
// stage 1 = revocations + batch .json files, stage 2 = .ready markers (sha256 of each batch file), written last.
// Prepended at build time: contract-lib.js.
const cfg = $('Configuration').first().json;
const plan = $('Build Export Plan').first().json;
const cur = new Map($input.all().map(i => i.json).filter(r => r && r['Application ID'] && !String(r['Application ID']).startsWith('AUDIT|')).map(r => [String(r['Application ID']), r]));
const maxBatch = Math.min(Math.max(1, Number(cfg.max_batch) || 5), 5);
const revocations = plan.revocations.slice(), dropped = [], keep = [];
for (const rec of plan.exports) {
  const r = cur.get(rec.application_id);
  const same = r && r['Human Decision'] === 'Approve' && r['Review Fingerprint'] === rec.approval.review_fingerprint &&
    r['Decision Date'] === rec.approval.approved_at && (!rec.manual_review || String(r['User Notes'] || '').trim() === rec.manual_review_ack);
  if (same) { keep.push(rec); continue; }
  dropped.push({ application_id: rec.application_id, reason: 'approval changed during export; re-checked next run' });
  // Its planned "superseded" revocation must not stand alone: revoke the exported approval outright.
  const i = revocations.findIndex(v => v.application_id === rec.application_id);
  if (i >= 0) revocations[i] = { application_id: rec.application_id, revoked_at: plan.captured_at, reason: 'approval changed during export' };
}
const stamp = plan.captured_at.replace(/[-:]/g, '').replace(/\.\d+/, '');
const batches = [];
for (let i = 0; i < keep.length; i += maxBatch) {
  const batch_id = 'wf11-' + stamp + '-' + (batches.length + 1);
  const body = JSON.stringify({ schema: 'worker-batch/v1', batch_id, submitted_at: plan.captured_at,
    queue: { schema: 'approved-jobs/v1', exported_at: plan.captured_at, exported_by: 'n8n workflow 11', jobs: keep.slice(i, i + maxBatch) } }, null, 2) + '\n';
  batches.push({ batch_id, application_ids: keep.slice(i, i + maxBatch).map(r => r.application_id), body, sha256: sha256(body) });
}
const W = String(cfg.worker_dir).replace(/\/$/, ''), R = String(cfg.revoked_dir).replace(/\/$/, '');
const files1 = revocations.map(v => ({ path: R + '/' + v.application_id + '.json', content: JSON.stringify({ application_id: v.application_id, revoked_at: v.revoked_at, reason: v.reason }) + '\n' }))
  .concat(batches.map(b => ({ path: W + '/inbox/' + b.batch_id + '.json', content: b.body })));
const files2 = batches.map(b => ({ path: W + '/inbox/' + b.batch_id + '.ready', content: b.sha256 }));
return [{ json: { ...plan, revocations, dropped_at_recheck: dropped, batches: batches.map(({ body, ...b }) => b), files1, files2 } }];
