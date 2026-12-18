// Validate structure and compare extracted facts with the expected answers
const SCHEMA = {
  company: 'stringOrNull', job_title: 'stringOrNull', location: 'stringOrNull',
  required_skills: 'stringArray', preferred_skills: 'stringArray',
  minimum_experience_years: 'integerOrNull', required_languages: 'stringArray',
  seniority_level: 'stringOrNull', remote_policy: 'stringOrNull', contract_type: 'stringOrNull'
};

// category: 'error' = missing/wrong extraction, 'invented' = invented or misclassified fact
const EXPECTED = {};

const lower = v => String(v ?? '').toLowerCase();
const list = v => (Array.isArray(v) ? v : []).map(lower);

function checkSchema(obj) {
  const problems = [];
  for (const [key, kind] of Object.entries(SCHEMA)) {
    if (!(key in obj)) { problems.push('missing ' + key); continue; }
    const v = obj[key];
    if (kind === 'stringOrNull' && !(v === null || typeof v === 'string')) problems.push(key + ' must be string or null');
    if (kind === 'integerOrNull' && !(v === null || Number.isInteger(v))) problems.push(key + ' must be integer or null');
    if (kind === 'stringArray' && !(Array.isArray(v) && v.every(x => typeof x === 'string'))) problems.push(key + ' must be an array of strings');
  }
  const extra = Object.keys(obj).filter(k => !(k in SCHEMA));
  if (extra.length) problems.push('unexpected keys: ' + extra.join(', '));
  return problems;
}

function runCheck(c, obj) {
  const v = obj[c.field];
  switch (c.type) {
    case 'contains': return v !== null && c.any.some(s => lower(v).includes(s));
    case 'notContains': return !c.any.some(s => lower(v).includes(s));
    case 'equals': return v === c.value;
    case 'null': return v === null || v === undefined;
    case 'nullOrZero': return v === null || v === undefined || v === 0;
    case 'includesAll': return c.groups.every(g => list(v).some(item => g.some(s => item.includes(s))));
    case 'excludes': return !list(v).some(item => c.any.some(s => item.includes(s)));
  }
  return false;
}

return $input.all().map(item => {
  const r = item.json;
  const out = { ...r, schemaProblems: [], checks: [], extractionErrors: 0, inventedOrIncorrect: 0 };
  if (!r.jsonValid) return { json: out };

  out.schemaProblems = checkSchema(r.extracted);
  for (const c of EXPECTED[r.jobId] || []) {
    const pass = runCheck(c, r.extracted);
    out.checks.push({ field: c.field, rule: c.type, category: c.category, pass, got: r.extracted[c.field] });
    if (!pass && c.category === 'error') out.extractionErrors++;
    if (!pass && c.category === 'invented') out.inventedOrIncorrect++;
  }
  return { json: out };
});