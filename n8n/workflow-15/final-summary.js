// Final Summary (Workflow 15). No document contents, no Gmail.
const cfg = $('Configuration').first().json, P = $('Build Tracking Plan').first().json, Y = $('Layout Plan').first().json;
const opt = n => { try { return $(n).first().json; } catch (e) { return null; } }, G = opt('Guard Changes'), V = opt('Validate Sync');
const iso = v => typeof v === 'number' ? new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10) : v, shown = s => Object.fromEntries(Object.entries(s).map(([c, v]) => [c, / Date$/.test(c) ? iso(v) : v]));
return [{ json: { mode: cfg.dry_run !== false ? 'DRY_RUN - nothing written' : 'WRITE', today: P.today, follow_up_days: P.follow_up_days, records: P.records, self_tests: P.self_tests,
  layout: { needed: Y.needed, columns: Y.add_columns, dashboard_block: Y.add_dashboard_block }, planned: P.patches.length, changes: P.patches.map(p => ({ application_id: p.id, company: p.company, create: p.create, set: shown(p.set) })),
  conflicts: P.conflicts, gmail: P.gmail, dashboard: P.stats, written: G ? G.written.length : 0, skipped_changed_during_run: G ? G.skipped : [], validation: V,
  safety: 'Applied requires Submission Confirmation or a verified SENT message in the draft thread (gmail.metadata, read-only). Follow-ups are flagged, never sent.' } }];