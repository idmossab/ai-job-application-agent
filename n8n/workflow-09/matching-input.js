// Step 13: one Workflow 07 call per CV profile. Jobs are grouped by the discovery profile that kept them; an unknown or
// missing profile falls back to the default (email marketing) profile. Workflow 07 validates the profile itself.
const C = $('Configuration').first().json.rules;
const PROFILE_OF = j => /^[a-z0-9-]+$/.test(j && j.discovery_profile || '') ? j.discovery_profile : C.default_profile;
const data = $input.all()[0].json.data, groups = new Map();
for (const j of data.jobs) { const p = PROFILE_OF(j); if (!groups.has(p)) groups.set(p, []); groups.get(p).push(j); }
return [...groups].map(([profile, jobs]) => ({ json: { profile, data: { ...data, jobs } } }));
