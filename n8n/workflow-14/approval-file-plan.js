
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
// Automatic policy (Step 12): policy-approval.json, never document-approval.json. Written only for a policy-approved (d.auto = policy id) e-mail application
// whose documents passed every check without warnings, while its Document Review row (synced, same fingerprint) is still undecided.
function policyPlan(d, row, nowIso, autoPolicy) {
  const ex = d.existing_policy, path = d.dir + '/policy-approval.json', hd = row ? String(row['Review Decision'] || '').trim() : null;
  const ok = autoPolicy === true && d.auto && !d.submitted && d.valid && d.route === 'EMAIL_APPLICATION' && !d.warnings && !!d.approval_fp && !!row &&
    ['', 'Pending'].includes(hd) && row['Document Fingerprint'] === d.fp && (d.names || DOC_FILES).every(n => d.hashes[n]);
  if (ok) {
    const want = { schema: 'policy-approval/v1', application_id: d.id, version: d.ver, decision: 'AUTO_APPROVED', policy: d.auto,
      approval_fingerprint: d.approval_fp, decided_at: nowIso, checks: 'documents, hashes, recipient, attachments, validation, approval, sheets', documents_sha256: {} };
    for (const n of d.names || DOC_FILES) want.documents_sha256[n] = d.hashes[n];
    const same = ex && ex.decision === 'AUTO_APPROVED' && JSON.stringify(Object.assign({}, ex, { decided_at: nowIso })) === JSON.stringify(want);
    return same ? null : { kind: 'POLICY', application_id: d.id, version: d.ver, path, json: want };
  }
  if (!ex || ex.decision !== 'AUTO_APPROVED') return null;
  if (d.submitted) return { kind: 'SUBMITTED', application_id: d.id, version: d.ver, path, json: Object.assign({}, ex, { decision: 'SUBMITTED', submitted_recorded_at: nowIso }) };
  const why = autoPolicy !== true ? 'automatic policy disabled' : !row ? 'not in Document Review' : !['', 'Pending'].includes(hd) ? 'Review Decision is ' + hd
    : !d.valid ? 'validation failed' : d.warnings ? 'warnings' : 'documents or delivery facts changed';
  return { kind: 'REVOKE', application_id: d.id, version: d.ver, path, json: Object.assign({}, ex, { decision: 'REVOKED', revoked_at: nowIso, revoked_reason: why }) };
}
function approvalPlan(docs, rows, nowIso, autoPolicy) {
  const byId = new Map(rows.filter(r => r && r['Application ID'] && !String(r['Application ID']).startsWith('AUDIT|')).map(r => [String(r['Application ID']), r]));
  const writes = [], kept = [];
  for (const d of docs) {
    const row = byId.get(d.id), ex = d.existing_approval, path = d.dir + '/document-approval.json';
    const pw = d.auto ? policyPlan(d, row, nowIso, autoPolicy) : null;
    if (pw) writes.push(pw);
    const ok = !d.submitted && !!row && String(row['Review Decision'] || '').trim() === 'Approve' && d.valid && row['Document Fingerprint'] === d.fp &&
      ISO_UTC_RE.test(String(row['Decision Date'] || '')) && (d.names || DOC_FILES).every(n => d.hashes[n]);
    if (ok) {
      const want = { application_id: d.id, version: d.ver, decision: 'APPROVED', reviewed_at: String(row['Decision Date']), documents_sha256: {} };
      for (const n of d.names || DOC_FILES) want.documents_sha256[n] = d.hashes[n];
      if (ex && JSON.stringify(ex) === JSON.stringify(want)) kept.push(d.id);
      else writes.push({ kind: 'APPROVE', application_id: d.id, version: d.ver, path, json: want });
    } else if (d.submitted && ex && ex.decision === 'APPROVED') {
      // Submitted: the approval stays as history, but the file no longer authorizes a delivery (Workflows 12 and 13 accept only APPROVED).
      writes.push({ kind: 'SUBMITTED', application_id: d.id, version: d.ver, path, json: Object.assign({}, ex, { decision: 'SUBMITTED', approved_decision: 'APPROVED', submitted_recorded_at: nowIso }) });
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
const p = approvalPlan(E.docs, rows, new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), C.auto_policy_enabled === true);
return [{ json: { enabled: C.approval_files_enabled === true, writes: p.writes, kept: p.kept } }];