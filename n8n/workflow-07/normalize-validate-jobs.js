// Validate pilot jobs and keep all original fields (description/title/company are untrusted data)
const c = $('Configuration').first().json;
// Jobs passed by a calling workflow take precedence over the dataset file
const data = (() => { try { const s = $('Sub-workflow Trigger').first().json; return s && s.data && Array.isArray(s.data.jobs) ? s.data : null; } catch (e) { return null; } })() || $input.first().json.data;
const jobs = Array.isArray(data?.jobs) ? data.jobs : null;
if (!jobs) throw new Error('pilot-jobs.json: "jobs" array missing');
const REQUIRED = ['application_id', 'job_id', 'status_label', 'source', 'company', 'title', 'description', 'job_url'];
const valid = [];
const invalid = [];
jobs.forEach((j, index) => {
  const problems = REQUIRED.filter(k => typeof j[k] !== 'string' || j[k].trim() === '').map(k => 'missing ' + k);
  if (j.job_url && !/^https:\/\//i.test(j.job_url)) problems.push('invalid URL');
  if (!['NEW', 'EXISTING_UNSENT'].includes(j.status_label)) problems.push('unknown status_label');
  if (problems.length) invalid.push({ index, application_id: j.application_id ?? null, company: j.company ?? null, title: j.title ?? null, problems });
  else valid.push({ ...j, id: j.application_id, label: j.title, inputIndex: index });
});
// Optional test selection (chooses which jobs run, never what they get)
const rx = c.job_filter_regex ? new RegExp(c.job_filter_regex, 'i') : null;
const selected = rx ? valid.filter(j => rx.test(j.company + ' ' + j.title)) : valid;
const filteredOut = valid.length - selected.length;
return selected.map((j, i) => ({ json: { ...j, ...(i === 0 ? { _inputTotal: jobs.length, _invalid: invalid, _filteredOut: filteredOut, _dataset: c.input_dataset, _discoveryDuplicates: data.duplicates || null } : {}) } }));