
// Test Oracle (Workflow 14): the fictional self-tests must all pass before anything is written.
const T = $('Evaluate & Plan').first().json.self_tests;
const res = Object.entries(T.checks).map(([test, v]) => ({ test, pass: v === true }));
const failed = res.filter(r => !r.pass);
if (failed.length) throw new Error('Self-tests failed (' + failed.map(f => f.test).join(', ') + '): nothing written.');
return [{ json: { total: res.length, passed: res.length, failed: [] } }];