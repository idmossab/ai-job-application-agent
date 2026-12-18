// Validate ids/paths and list the two profile files to read
const c = $('Configuration').first().json;
const ID = /^[a-z0-9][a-z0-9-]{0,48}$/;
const DIR = /^\/files\/[a-z0-9_\/-]*\/$/i;
const sub = (() => { try { return $('Sub-workflow Trigger').first().json; } catch (e) { return null; } })();
// Step 13: the calling workflow (WF09) chooses the CV profile per call; default = active_profile.
const profileId = String((sub && sub.profile) || c.active_profile || '');
if (!ID.test(profileId) || profileId === 'personal') throw new Error('Invalid active_profile: "' + profileId + '"');
for (const d of [c.profiles_directory, c.cvs_directory]) {
  if (!DIR.test(String(d)) || String(d).includes('..')) throw new Error('Invalid directory: "' + d + '"');
}
return ['personal', profileId].map(name => ({ json: { expectedId: name, path: c.profiles_directory + name + '.json' } }));