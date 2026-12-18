// Expected outcomes for synthetic tests only. Kept separate from the queue logic.
const S = $('Build Review Queues').first().json.synthetic;
const Q = { Q01: 'READY_FOR_APPROVAL', Q02: 'READY_FOR_APPROVAL', Q03: 'STANDARD_REVIEW', Q04: 'STANDARD_REVIEW', Q05: 'READY_FOR_APPROVAL', Q06: 'STANDARD_REVIEW', Q07: 'HIGH_PRIORITY_REVIEW', Q08: 'STANDARD_REVIEW', Q09: 'STANDARD_REVIEW', Q10: 'EXCLUDED',
  Q11: 'EXCLUDED', Q12: 'EXCLUDED', Q13: 'EXCLUDED', Q14: 'EXCLUDED', Q15: 'ANALYSIS_ERROR', Q16: 'ANALYSIS_ERROR', Q17: 'EXCLUDED', Q18: 'ANALYSIS_ERROR', Q19: 'STANDARD_REVIEW', Q20: 'STANDARD_REVIEW' };
const notSent = ['Q11', 'Q12', 'Q13', 'Q14'];
const CAP = { C1: [3, 3], C2: [0, 0], C3: [0, 0], C4: [5, 1], C5: [3, 0], C6: [0, 0], C7: [4, 4] };
const results = [];
for (const r of S.records) results.push({ test: r.test_id + ' queue', expected: Q[r.test_id], actual: r.queue, pass: r.queue === Q[r.test_id] });
for (const r of S.records) results.push({ test: r.test_id + ' sent to matching', expected: !notSent.includes(r.test_id), actual: r.sent, pass: r.sent === !notSent.includes(r.test_id) });
const q06 = S.records.find(r => r.test_id === 'Q06');
results.push({ test: 'Q06 keeps historical ID', expected: 'APP-SYNH06', actual: q06.application_id, pass: q06.application_id === 'APP-SYNH06' });
results.push({ test: 'READY ranking by score', expected: 'Q01,Q05,Q02', actual: S.ready_ranks.join(','), pass: S.ready_ranks.join(',') === 'Q01,Q05,Q02' });
results.push({ test: 'Unverified CV profile blocks READY', expected: 'STANDARD_REVIEW', actual: S.profile_unverified_queue, pass: S.profile_unverified_queue === 'STANDARD_REVIEW' });
results.push({ test: 'Empty READY queue handled', expected: 0, actual: S.empty_ready_count, pass: S.empty_ready_count === 0 });
for (const c of S.capacity) results.push({ test: c.id + ' capacity remaining/slots', expected: CAP[c.id].join('/'), actual: c.remaining + '/' + c.approval_slots, pass: c.remaining === CAP[c.id][0] && c.approval_slots === CAP[c.id][1] });
const PORTAL = 'VERIFIED | PORTAL | -', BOTH = 'VERIFIED | EMAIL+PORTAL | jobs@synthetic.example';
const V = { V01: 'VERIFIED | EMAIL | jobs@synthetic.example', V02: BOTH, V03: PORTAL, V04: PORTAL, V05: PORTAL, V06: PORTAL, V07: PORTAL, V08: 'PROBABLE | - | -', V09: 'IDENTITY MISMATCH | - | -', V10: PORTAL, V11: 'CONFLICT | - | -', V12: PORTAL, V13: 'NOT CHECKED | - | -' };
for (const v of S.verification) results.push({ test: v.id + ' verification', expected: V[v.id], actual: v.actual, pass: v.actual === V[v.id] });
results.push({ test: 'E-mail first only within a score band', expected: 'DBAC', actual: S.email_first, pass: S.email_first === 'DBAC' });
return [{ json: { total: results.length, passed: results.filter(r => r.pass).length, failed: results.filter(r => !r.pass) } }];