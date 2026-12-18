
// Final Summary (Workflow 13). No message bodies, no tokens.
const cfg = $('Configuration').first().json, B = $('Build Drafts').first().json, T = $('Test Oracle').first().json;
let created = [];
try { created = $('Verify Draft & Ledger').all().map(i => { const j = i.json; return { key: j.key, draft_id: j.draft_id, to: j.to, subject: j.subject, verified: j.verified, checks: j.checks, ledger: j.path }; }); } catch (e) { created = []; }
let guard = null; // live Applications check right before Gmail (only on the create path)
try { const g = $('Guard Submitted').first().json; guard = { checked_rows: g.checked_rows ?? (g._guard || {}).checked_rows, blocked_submitted: g.blocked || (g._guard || {}).blocked || [] }; } catch (e) { guard = null; }
const count = s => B.records.filter(r => r.status === s).length;
return [{ json: {
  mode: cfg.mode + (cfg.dry_run !== false ? ' / DRY_RUN - no draft created' : ' / CREATE DRAFTS - drafts only, never sent'),
  account: B.account, counts: { candidates: B.records.length, planned: count('PLANNED'), duplicates: count('DUPLICATE'), blocked: count('BLOCKED'), rejected: count('REJECTED'), over_limit: count('OVER_LIMIT'), blocked_submitted: guard ? guard.blocked_submitted.length : 0, drafts_created: created.length },
  applications_check: guard,
  records: B.records, drafts: created, self_tests: T.passed + '/' + T.total, failed_tests: T.failed,
  safety: 'users.drafts.create only. No messages.send, no drafts.send. automatic_sending = ' + cfg.automatic_sending
} }];