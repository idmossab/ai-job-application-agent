// Deterministic analysis of the ORIGINAL job text (independent of Ollama)
const config = $('Configuration').first().json;
const asObj = v => (typeof v === 'string' ? JSON.parse(v) : v);
const rules = asObj(config.matching_rules);
const T = rules.text_rules;

const NUM_WORDS = { ein: 1, eins: 1, einem: 1, einen: 1, zwei: 2, drei: 3, vier: 4, 'fünf': 5, fuenf: 5, sechs: 6, sieben: 7, acht: 8, zehn: 10,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, ten: 10 };
const NUM = '(\\d+|' + Object.keys(NUM_WORDS).join('|') + ')';
const YEARS = '(?:jahren|jahre|jahr|years|year|yrs)';
const toNum = s => (/^\d+$/.test(s) ? Number(s) : NUM_WORDS[s]);

const RX = {
  range: new RegExp(NUM + '\\s*(?:-|–|bis|to)\\s*' + NUM + '\\s*\\+?\\s*' + YEARS),
  plus: new RegExp(NUM + '\\s*\\+\\s*' + YEARS),
  atLeast: new RegExp('(?:mindestens|mind\\.|min\\.|wenigstens|at least|minimum of|minimum)\\s*' + NUM + '\\s*' + YEARS),
  plain: new RegExp(NUM + '\\s*' + YEARS)
};
const hasAny = (text, words) => words.some(w => text.includes(w));
const anyRegex = (text, patterns) => patterns.find(p => new RegExp(p, 'i').test(text));

function sentences(text) {
  return text.split(/\n+/)
    .flatMap(line => line.split(/(?<=[.!?])\s+(?=[A-ZÄÖÜ])/))
    .map(s => s.trim()).filter(Boolean);
}

// Experience wording without a number, judged per list item: a depth/duration word must qualify experience ("fundierte Kenntnisse" does
// not), a bare "Berufserfahrung" counts, and statements about the employer ("unsere langjährige Erfahrung") or pay never do.
const EXPERIENCE = /erfahrung|experience/, EMPLOYER = /(\bunser(e[nmrs]?)?|\bour)\s+(\S+\s+){0,2}$|\bwir\s+(haben|verfügen|blicken|bringen)\b.*$|\bwe\s+(have|bring)\b.*$/;
// Optional only when the marker belongs to this statement: just before it, or after it within the same phrase. "idealerweise als ..."
// after the statement qualifies something else.
const optionalAt = (low, i) => hasAny(low.slice(Math.max(0, i - 40), i), T.preferred_markers)
  || hasAny(low.slice(i, i + 80).split(/[,.;:]/)[0], T.preferred_markers.filter(m => !/^(idealerweise|ideally|gerne)$/.test(m)));
function vagueExperience(sentence) {
  const out = [];
  for (const c of sentence.split(/\s[-–*•]\s+|[•;]/)) {
    const low = c.toLowerCase();
    let at = T.ambiguous_experience_words.map(w => low.indexOf(w)).filter(i => i >= 0 && EXPERIENCE.test(low.slice(i, i + 80)) && !EMPLOYER.test(low.slice(0, i)));
    if (!at.length) at = [...low.matchAll(/berufserfahrung|(professional|work) experience/g)].map(m => m.index)
      .filter(i => !hasAny(low, T.entry_level_words) && !/\b(ohne|keine|nach|without|no)\s+(\S+\s+)?$/.test(low.slice(0, i)) && !EMPLOYER.test(low.slice(0, i)));
    if (at.length) out.push({ kind: at.every(i => optionalAt(low, i)) ? 'preferred_ambiguous' : 'ambiguous', years: null, sentence: c.trim() });
  }
  return out;
}

function parseExperience(text) {
  const evidence = [];
  for (const s of sentences(text)) {
    const low = s.toLowerCase();
    // Judge each number by its own neighbourhood, not by the whole (possibly long) sentence
    let years = null;
    let isPreferred = hasAny(low, T.preferred_markers);
    let mentionsExperience = false;
    let unrelatedContext = false;
    let ceiling = false;
    search:
    for (const [kind, rx] of [['range', RX.range], ['plus', RX.plus], ['atLeast', RX.atLeast], ['plain', RX.plain]]) {
      for (const m of low.matchAll(new RegExp(rx.source, 'g'))) {
        const win = low.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60);
        const exp = hasAny(win, T.experience_words);
        const unrelated = hasAny(win, T.unrelated_context_words);
        if (/\b(seit|since)\b/.test(low.slice(Math.max(0, m.index - 12), m.index))) continue;
        // "(maximal 2 Jahre)" is an upper bound for entry-level roles, never a minimum
        if (/(maximal|max\.?|höchstens|bis zu|up to|at most|no more than)\s*$/.test(low.slice(Math.max(0, m.index - 16), m.index))) { ceiling = true; break search; }
        if (kind === 'plain' && !exp) continue;
        if (unrelated && !exp) continue;
        years = toNum(m[1]);
        isPreferred = hasAny(win, T.preferred_markers);
        mentionsExperience = exp;
        unrelatedContext = unrelated;
        break search;
      }
    }

    if (ceiling) { evidence.push({ kind: 'entry_level', years: 0, sentence: s }); continue; }
    if (years !== null && years !== undefined) {
      // numbers about the company, contract length, age etc. are not requirements; > 15 years is company history ("über 70 Jahre Erfahrung"), never a personal minimum
      if ((unrelatedContext && !mentionsExperience) || years > 15) {
        evidence.push({ kind: 'ignored_number', years, sentence: s });
      } else {
        evidence.push({ kind: isPreferred ? 'preferred' : 'mandatory', years, sentence: s });
      }
      continue;
    }
    const vague = vagueExperience(s);
    if (vague.length) evidence.push(...vague);
    else if (hasAny(low, T.entry_level_words)) {
      evidence.push({ kind: 'entry_level', years: 0, sentence: s });
    }
  }

  const mandatory = evidence.filter(e => e.kind === 'mandatory');
  const preferred = evidence.filter(e => e.kind === 'preferred');
  let status = 'not_stated';
  if (mandatory.length) status = 'mandatory_min';
  else if (evidence.some(e => e.kind === 'ambiguous')) status = 'ambiguous';
  else if (evidence.some(e => e.kind === 'entry_level')) status = 'entry_level';
  else if (preferred.length || evidence.some(e => e.kind === 'preferred_ambiguous')) status = 'preferred_only';

  return {
    status,
    mandatoryMin: mandatory.length ? Math.max(...mandatory.map(e => e.years)) : (status === 'entry_level' ? 0 : null),
    preferredMin: preferred.length ? Math.max(...preferred.map(e => e.years)) : null,
    evidence: evidence.filter(e => e.kind !== 'ignored_number'),
    ignored: evidence.filter(e => e.kind === 'ignored_number')
  };
}

function parseLeadership(text) {
  const found = [];
  const OTHER = new RegExp(T.leadership_reference_pattern, 'i');
  for (const s of sentences(text)) {
    const low = s.toLowerCase();
    let hit = null;
    for (const p of T.leadership_patterns) {
      const rx = new RegExp(p, 'gi');
      let m;
      while ((m = rx.exec(low))) {
        // Skip references to someone else's role, e.g. "mit der Teamleitung", "reports to the team lead"
        if (OTHER.test(low.slice(Math.max(0, m.index - 30), m.index))) continue;
        hit = m; break;
      }
      if (hit) break;
    }
    if (hit) {
      const win = low.slice(Math.max(0, hit.index - 80), hit.index + hit[0].length + 80);
      found.push({ kind: hasAny(win, T.preferred_markers) ? 'preferred' : 'mandatory', sentence: s.slice(Math.max(0, hit.index - 120), hit.index + 160) });
    }
  }
  return found;
}

function parseLanguages(text) {
  const out = [];
  const clauses = sentences(text).flatMap(x => x.split(/;|,\s+|\s+-\s+|•/));
  for (const [canonical, aliases] of Object.entries(rules.language_aliases)) {
    for (const s of clauses) {
      const low = s.toLowerCase();
      let m = null;
      for (const a of aliases) { m = new RegExp('(?<![a-zäöüß])' + a).exec(low); if (m) break; }
      if (!m) continue;
      const before = low.slice(Math.max(0, m.index - 30), m.index);
      const after = low.slice(m.index, m.index + m[0].length + 40);
      const cefr = (after.match(/\b([abc][12])\b/) || before.match(/\b([abc][12])\b/) || [])[1];
      const word = T.language_level_words.find(w => before.includes(w) || after.includes(w));
      out.push({ language: canonical, cefr: cefr ? cefr.toUpperCase() : null, levelText: word || null, preferred: hasAny(low, T.preferred_markers), sentence: s.slice(0, 300) });
      break;
    }
  }
  return out;
}

function parseOther(text) {
  return sentences(text).filter(s => anyRegex(s, T.work_authorization_patterns)).map(s => ({ sentence: s }));
}

const jobsById = Object.fromEntries($('Detect Duplicates').all().map(i => [i.json.id, i.json]));

// Sample phrases (inputs only) so the parser itself can be checked
const PARSER_SAMPLES = [
  'mindestens 5 Jahre Berufserfahrung', 'mind. 3 Jahre Erfahrung', '3+ years of experience', 'at least 3 years',
  '2-4 years of experience', 'Berufseinsteiger', 'erste Berufserfahrung', 'mehrjährige Berufserfahrung',
  'Idealerweise 3 Jahre Erfahrung', 'Wir sind seit über 20 Jahren am Markt', 'Befristeter Vertrag für 2 Jahre', 'Wir blicken auf über 70 Jahre Erfahrung zurück', 'erste Berufserfahrung (maximal 2 Jahre)'
];

return $input.all().map((item, index) => {
  const job = jobsById[item.json.jobId];
  const text = job.title + '\n' + job.description;
  const ruleBased = {
    title: job.title,
    experience: parseExperience(text),
    leadership: parseLeadership(text),
    languages: parseLanguages(text),
    workAuthorizationOrRelocation: parseOther(text),
    seniorityInTitle: rules.rejected_seniority_keywords.find(k => new RegExp('\\b' + k + '\\b', 'i').test(job.title)) || null,
    managerTitle: rules.manager_title_keywords.some(k => new RegExp('\\b' + k + '\\b', 'i').test(job.title))
  };
  const extra = index === 0
    ? { parserSelfTest: PARSER_SAMPLES.map(p => ({ phrase: p, result: (({ status, mandatoryMin, preferredMin }) => ({ status, mandatoryMin, preferredMin }))(parseExperience(p)) })) }
    : {};
  return { json: { ...item.json, ruleBased, ...extra } };
});