
// Drafts To Create: one item per planned draft. Stops if any self-test failed.
const B = $('Build Drafts').first().json, T = $('Test Oracle').first().json;
if (T.failed.length) throw new Error('Self-tests failed: no draft created.');
if (!B.plan.length) return [{ json: { none: true } }];
return B.plan.map(p => ({ json: p }));