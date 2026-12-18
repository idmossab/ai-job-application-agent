
// Approval-file helpers (Workflow 14). document-approval.json uses exactly the Workflow 12 contract:
// { application_id, version, decision: 'APPROVED', reviewed_at: <UTC ISO>, documents_sha256: { every file of the version's document set } }.
// Legacy versions (no metadata.attachments) keep the 4-file set.
const DOC_FILES = ['cover-letter.pdf', 'cv.pdf', 'email.txt', 'email.html'];
const ISO_UTC_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;
// True when the existing document-approval.json is exactly the approval this row would produce (already written earlier).
function approvalFileMatches(d, reviewedAt) {
  const ex = d.existing_approval;
  if (!ex || ex.decision !== 'APPROVED' || !ISO_UTC_RE.test(String(reviewedAt || ''))) return false;
  const want = { application_id: d.id, version: d.ver, decision: 'APPROVED', reviewed_at: String(reviewedAt), documents_sha256: {} };
  for (const n of d.names || DOC_FILES) want.documents_sha256[n] = d.hashes[n];
  return JSON.stringify(ex) === JSON.stringify(want);
}
function approvalPlan(docs, rows, nowIso) {
  const byId = new Map(rows.filter(r => r && r['Application ID'] && !String(r['Application ID']).startsWith('AUDIT|')).map(r => [String(r['Application ID']), r]));
  const writes = [], kept = [];
  for (const d of docs) {
    const row = byId.get(d.id), ex = d.existing_approval, path = d.dir + '/document-approval.json';
    const ok = !!row && String(row['Review Decision'] || '').trim() === 'Approve' && d.valid && row['Document Fingerprint'] === d.fp &&
      ISO_UTC_RE.test(String(row['Decision Date'] || '')) && (d.names || DOC_FILES).every(n => d.hashes[n]);
    if (ok) {
      const want = { application_id: d.id, version: d.ver, decision: 'APPROVED', reviewed_at: String(row['Decision Date']), documents_sha256: {} };
      for (const n of d.names || DOC_FILES) want.documents_sha256[n] = d.hashes[n];
      if (ex && JSON.stringify(ex) === JSON.stringify(want)) kept.push(d.id);
      else writes.push({ kind: 'APPROVE', application_id: d.id, version: d.ver, path, json: want });
    } else if (ex && ex.decision === 'APPROVED') {
      const why = !row ? 'not in Document Review' : String(row['Review Decision'] || '').trim() !== 'Approve' ? 'Review Decision is ' + (row['Review Decision'] || 'empty')
        : !d.valid ? 'validation failed' : row['Document Fingerprint'] !== d.fp ? 'documents or delivery facts changed' : 'no confirmed Decision Date';
      writes.push({ kind: 'REVOKE', application_id: d.id, version: d.ver, path, json: Object.assign({}, ex, { decision: 'REVOKED', revoked_at: nowIso, revoked_reason: why }) });
    }
  }
  return { writes, kept };
}

// Approval File Plan (Workflow 14): decides which document-approval.json files to write (APPROVE) or revoke (REVOKE),
// from the Document Review sheet as read back after the sync. Writing happens only when approval_files_enabled = true.
const C = $('Configuration').first().json, E = $('Evaluate & Plan').first().json;
const rows = $('Read Back Document Review').all().map(i => i.json).filter(r => r && r['Application ID']);
const p = approvalPlan(E.docs, rows, new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
return [{ json: { enabled: C.approval_files_enabled === true, writes: p.writes, kept: p.kept } }];