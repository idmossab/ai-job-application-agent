// Final Summary (Workflow 11): what was (or, in DRY_RUN, would have been) exported. No job text, no notes.
const cfg = $('Configuration').first().json;
const g = $('Guard Export').first().json;
const dry = cfg.dry_run !== false;
return [{ json: {
  mode: dry ? 'DRY_RUN - nothing written' : 'WRITE - batches handed to the Claude Worker inbox',
  result: g.batches.length ? (dry ? 'would export ' : 'exported ') + g.batches.reduce((n, b) => n + b.application_ids.length, 0) + ' approval(s) in ' + g.batches.length + ' batch(es)' : 'nothing to export',
  captured_at: g.captured_at, profile_id: g.profile_id,
  batches: g.batches.map(b => ({ batch_id: b.batch_id, application_ids: b.application_ids, sha256: b.sha256 })),
  delivery: g.delivery, revocations: g.revocations.map(v => ({ application_id: v.application_id, revoked_at: v.revoked_at, reason: v.reason })),
  already_exported: g.already_exported, dropped_at_recheck: g.dropped_at_recheck,
  incomplete_exports_in_inbox: g.incomplete_exports_in_inbox.length ? { batch_ids: g.incomplete_exports_in_inbox, action: 'interrupted exports without .ready marker: delete these inbox files' } : [],
  rejected_approvals: g.rejected, stats: g.stats,
  files: dry ? { would_write: g.files1.length + g.files2.length } : { written: g.files1.length + g.files2.length },
  safety: 'Approve = prepare documents only. Nothing is sent. Generation is decided by the worker (REAL_GENERATION_ENABLED) and application-docs checks.'
} }];
