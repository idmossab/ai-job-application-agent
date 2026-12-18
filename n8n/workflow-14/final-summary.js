
// Final Summary (Workflow 14). No document contents.
const C = $('Configuration').first().json, E = $('Evaluate & Plan').first().json, T = $('Test Oracle').first().json, V = $('Validate Sync').first().json, A = $('Approval File Plan').first().json;
let written = 0;
try { written = $('Write Approval Files').all().length; } catch (e) { written = 0; }
return [{ json: {
  sheet: { tab: C.review_tab, result: V.result, failed_checks: V.failed_checks, counts: V.counts, sync: E.stats, resets_skipped_for_concurrent_edit: $('Guard Resets').first().json.resets_skipped_for_concurrent_edit },
  documents: E.docs.map(d => ({ application_id: d.id, version: d.ver, company: d.company, route: d.route, valid: d.valid, validation: d.validation, fingerprint: d.fp })),
  approval_files: { enabled: A.enabled, planned: A.writes.map(w => ({ application_id: w.application_id, kind: w.kind, path: w.path, reason: w.json.revoked_reason || null })), unchanged: A.kept, written },
  self_tests: T.passed + '/' + T.total,
  safety: 'Only the Document Review tab is written. No Gmail, no drafts, no sending. Approval files only when approval_files_enabled = true.'
} }];