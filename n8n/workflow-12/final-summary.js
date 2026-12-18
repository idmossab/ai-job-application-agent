
// Final Summary (Workflow 12): what was discovered, validated and routed, with the reasons. E-mail bodies are not repeated here.
const cfg = $('Configuration').first().json, E = $('Evaluate & Route').first().json, T = $('Test Oracle').first().json;
const R = E.records, count = k => R.filter(r => r.route === k).length;
const docStatus = {};
for (const r of R) if (r.document_review_status) docStatus[r.document_review_status] = (docStatus[r.document_review_status] || 0) + 1;
return [{ json: {
  mode: cfg.dry_run !== false ? 'DRY_RUN - nothing written, no drafts, nothing sent' : 'LEDGER WRITE - prepared deliveries recorded; no drafts, nothing sent',
  config: { dry_run: cfg.dry_run, gmail_enabled: cfg.gmail_enabled, automatic_sending: cfg.automatic_sending, human_document_review_required: cfg.human_document_review_required, max_applications: cfg.max_applications },
  counts: { applications_discovered: R.length, validated_documents: R.filter(r => r.documents_valid).length, email_candidates: count('EMAIL_APPLICATION'), portal_candidates: count('PORTAL_APPLICATION'),
    manual_reviews: count('MANUAL_REVIEW'), rejected: count('REJECTED'), duplicates: count('DUPLICATE'), delivery_ready: R.filter(r => r.delivery_ready).length },
  document_review_status: docStatus,
  decisions: R.map(r => ({ application_id: r.application_id, version: r.version, company: r.company, title: r.title, route: r.route, documents_valid: r.documents_valid,
    document_review_status: r.document_review_status, delivery_ready: r.delivery_ready, reasons: r.reasons, warnings: r.warnings, next_action: r.next_action,
    delivery: r.delivery && (r.route === 'EMAIL_APPLICATION' ? { channel: r.delivery.channel, required_documents: r.delivery.required_documents, to: r.delivery.to, subject: r.delivery.subject, attachments: r.delivery.attachments } : r.delivery) })),
  synthetic_tests: T.passed + '/' + T.total, failed_tests: T.failed, unreadable_files: E.unreadable_files,
  safety: 'No Gmail, no drafts, no sending, no form submission. Portal applications are submitted manually by the user.'
} }];