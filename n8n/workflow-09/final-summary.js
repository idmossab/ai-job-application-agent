// Final read-only summary. No approval, drafts or sending in this step.
const C = $('Configuration').first().json;
const B = $('Build Review Queues').first().json;
const O = $('Expected Outcomes (Test Oracle)').first().json;
const r08 = $('Run Duplicate Check (Workflow 08)').first().json;
const counts = Object.fromEntries(Object.entries(B.queues).map(([k, v]) => [k, v.length]));
return [{ json: { mode: 'READ-ONLY', note: 'may_apply is false for every record. No approval, drafts or sending performed.', execution_seconds: Math.round((Date.now() - new Date(C.started_at).getTime()) / 100) / 10,
  settings: r08.settings, today: B.today, timezone: B.timezone, capacity: B.capacity, profile: B.profile, profiles: B.profiles, matching_runs: B.matching_runs, counts, total: Object.values(counts).reduce((a, b) => a + b, 0),
  ollama: B.ollama, checks: B.checks, duplicate_check_tests: r08.synthetic_tests ? r08.synthetic_tests.passed + '/' + r08.synthetic_tests.total : null,
  queue_tests: O.passed + '/' + O.total, failed_tests: O.failed, held_before_matching: B.held_before_matching, queues: B.queues } }];