// Validate both profiles (status, schema, ids, CV path, stored hash)
const c = $('Configuration').first().json;
const files = $('Profile File Paths').all().map(i => i.json);
const sub = (() => { try { return $('Sub-workflow Trigger').first().json; } catch (e) { return null; } })();
// Step 13: the calling workflow (WF09) chooses the CV profile per call; default = active_profile.
const profileId = String((sub && sub.profile) || c.active_profile || '');
const docs = $input.all().map(i => i.json.data);
if (docs.length !== 2 || docs.some(d => !d || typeof d !== 'object')) throw new Error('Profile files missing or not valid JSON');
const personal = docs[files.findIndex(f => f.expectedId === 'personal')];
const profile = docs[files.findIndex(f => f.expectedId === profileId)];

// Test-only simulations (in memory, never written to disk)
const SIM = ['none', 'approved_test', 'pending_test', 'changed_cv_test'];
if (!SIM.includes(c.simulate)) throw new Error('Unknown simulate value: ' + c.simulate);
if (c.simulate !== 'none' && c.test_mode !== true) throw new Error('Simulations are only allowed in test_mode');
if (c.simulate === 'approved_test' || c.simulate === 'changed_cv_test') profile.meta.status = 'approved';
if (c.simulate === 'pending_test') profile.meta.status = 'pending_review';

if (personal?.meta?.schema !== 'personal/v1') throw new Error('personal.json: unexpected schema');
if (profile?.meta?.schema !== 'cv-profile/v1') throw new Error(profileId + '.json: unexpected schema');
if (profile.meta.profile_id !== profileId) throw new Error('Profile id mismatch: file says "' + profile.meta.profile_id + '"');
for (const [name, doc] of [['personal', personal], [profileId, profile]]) {
  if (doc.meta.status !== 'approved') throw new Error('Profile "' + name + '" is "' + doc.meta.status + '", not approved: stopped');
}
const cvFile = String(profile.meta.source_cv || '').split('/').pop();
if (!/^[a-z0-9][a-z0-9-]*\.pdf$/i.test(cvFile)) throw new Error('Invalid source_cv: "' + profile.meta.source_cv + '"');
let expected = String(profile.meta.cv_sha256 || '').toLowerCase();
if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Missing or invalid stored cv_sha256');
if (c.simulate === 'changed_cv_test') expected = expected.slice(0, -1) + (expected.endsWith('0') ? '1' : '0');

return [{ json: { profileId, cvPath: c.cvs_directory + cvFile, expectedSha256: expected, simulate: c.simulate, personal, profile } }];