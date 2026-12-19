// Offline checks for scripts/discovery.mjs: unit asserts, then the frozen 30-job baseline (if present).
// Usage: node scripts/discovery.test.mjs [baseline.json]
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { loadProfile, scoreJob, duplicateOf, companyKey } from './discovery.mjs';

const p = loadProfile('email-marketing');
const s = (title, description) => scoreJob(p, { title, description });

// Incidental mentions (contact, benefits) do not count as email duties.
assert.equal(s('Marketing Manager (m/w/d)', 'Ihre Aufgaben: Social Media und Messen. Bewerbung per E-Mail an jobs@x.de. Wir bieten Newsletter-Abo und E-Mail-Postfach.').keep, false);
// A direct email role stays even if it also mentions social media.
const direct = s('E-Mail Marketing Manager (m/w/d)', 'Ihre Aufgaben: Planung und Versand von E-Mail-Kampagnen mit Brevo. Pflege von HTML-Templates. Unterstützung Social Media.');
assert.equal(direct.keep, true); assert.equal(direct.match, 'direct'); assert.equal(direct.review, false); // individual contributor
assert.equal(s('E-Mail Marketing Manager (m/w/d)', 'Ihre Aufgaben: Versand von E-Mail-Kampagnen mit Brevo, HTML-Templates. Ihr Profil: erste Führungserfahrung.').review, true);
// Step 12C targets and exclusions.
assert.equal(s('Newsletter Marketing Specialist (m/w/d)', 'Newsletter erstellen und versenden, A/B-Tests.').match, 'direct');
assert.equal(s('Junior Marketing Automation Manager (m/w/d)', 'Aufbau automatisierter E-Mails und Newsletter-Strecken.').match, 'direct');
for (const t of ['Team Lead CRM', 'Teamlead E-Mail Marketing', 'Teamleitung Newsletter', 'Head of Email Marketing', 'Director CRM'])
  assert.equal(s(t, 'Versand von E-Mail-Kampagnen').keep, false, t);
// A design-focused generalist with one newsletter mention is excluded.
assert.equal(s('Creative Marketing Manager – Design, Grafik & Print', 'Gestaltung von Print, Grafik, Social Media und Newsletter.').keep, false);
// A related title needs substantial email work.
assert.equal(s('CRM Manager', 'Ihre Aufgaben: CRM-Pflege und Reporting.').keep, false);
assert.equal(s('CRM Campaign Specialist', 'Ihre Aufgaben: Aussteuerung von E-Mail-Kampagnen, Newsletter erstellen und versenden, Bounce-Management, A/B-Tests.').keep, true);
assert.equal(s('Senior Email Marketing Manager', 'E-Mail-Kampagnen').keep, false);
// Company aliases: name before the first legal form.
assert.equal(companyKey(p, 'DIS AG Germany'), companyKey(p, 'DIS AG FB Office & Management'));
assert.notEqual(companyKey(p, 'Arnulf Betzold GmbH'), companyKey(p, 'Betzold Logistik GmbH'));
const job = (company, desc, location = 'Berlin') => ({ company, title: 'Email Specialist (m/w/d)', location, description: desc });
const D = 'Ihre Aufgaben: Versand von E-Mail-Kampagnen, Pflege der Empfängerlisten, Monitoring der Zustellbarkeit und Reporting an das Team';
assert.equal(duplicateOf(p, job('X GmbH', D), job('X GmbH Süd', D))?.level, 'confirmed');
assert.equal(duplicateOf(p, job('X GmbH', D), job('Y GmbH', 'Ganz andere Aufgaben im Vertrieb'))?.level, undefined);
// Same company and text, other city and slightly other title: flagged for a human, never merged.
assert.equal(duplicateOf(p, job('X GmbH', D), { ...job('X GmbH', D, 'Köln'), title: 'Email Specialist Development' })?.level, 'potential');
// Step 13: CV selection between profiles; email marketing is never software experience and vice versa.
{
  const { bestProfile } = await import('./discovery.mjs');
  const P2 = [p, loadProfile('fullstack')];
  for (const [t, want] of [['Junior Full Stack Developer', true], ['Softwareentwickler (m/w/d) Berufseinsteiger', true], ['Entry-Level Web Developer', true], ['Full Stack Developer', false]]) assert.equal(P2[1].re.priority.test(t), want, t);
  assert.equal(p.re.priority.test('Junior Email Marketing Manager'), false, 'email-marketing ranking unchanged');
  const pick = (title, description) => { const b = bestProfile(P2, { title, description }); return b.rel.keep ? b.prof.profile : null; };
  assert.equal(pick('Junior Full Stack Developer (m/w/d)', 'Entwicklung mit React, TypeScript, Java Spring Boot, REST APIs, PostgreSQL.'), 'fullstack');
  assert.equal(pick('E-Mail Marketing Manager (m/w/d)', 'Versand von E-Mail-Kampagnen mit Brevo, HTML-Templates, Zustellbarkeit.'), 'email-marketing');
  assert.equal(pick('Go Developer (m/w/d)', 'Backend-Entwicklung in Go, Docker, PostgreSQL, REST API.'), 'fullstack');
  for (const t of ['Senior Backend Developer', 'Lead Java Engineer', 'Software Architect', 'Software Development Manager', 'Werkstudent Softwareentwicklung', 'Ausbildung Fachinformatiker'])
    assert.equal(pick(t, 'Java, Spring Boot, REST APIs, PostgreSQL, Go'), null, t);
  assert.equal(pick('Embedded Softwareentwickler (m/w/d)', 'C++ Firmware für Mikrocontroller, SPS'), null);
}
console.log('unit asserts ok');

const file = process.argv[2] || 'local-files/jobs/baseline/pilot-jobs-v1.json';
if (existsSync(file)) {
  const jobs = JSON.parse(readFileSync(file, 'utf8')).jobs;
  let kept = 0;
  for (const j of jobs) {
    const r = scoreJob(p, j);
    kept += r.keep;
    console.log(`${r.keep ? 'KEEP   ' : 'EXCLUDE'} ${String(r.score).padStart(3)} ${r.match.padEnd(8)} ${j.company} | ${j.title}\n        ${r.reasons.join(' | ')}`);
  }
  const dups = [];
  for (let i = 0; i < jobs.length; i++) for (let k = i + 1; k < jobs.length; k++) {
    const d = duplicateOf(p, jobs[i], jobs[k]);
    if (d) dups.push(`${d.level} (${d.similarity}): ${jobs[i].application_id} ${jobs[i].company} <-> ${jobs[k].application_id} ${jobs[k].company} | ${jobs[i].title}`);
  }
  console.log(`\nbaseline: ${kept} kept, ${jobs.length - kept} excluded\nduplicates:\n${dups.join('\n') || 'none'}`);
}
// robots.txt: a temporary lookup failure is retried once per site; a refusal or an unknown host is not.
{
  const { patientRobots } = await import('./discovery.mjs');
  const run = async (verdicts) => { let n = 0; const ask = patientRobots(async (u, { cache }) => { const o = new URL(u).origin; if (!cache.has(o)) cache.set(o, verdicts[Math.min(n++, verdicts.length - 1)]); return cache.get(o); }, async () => {});
    const a = await ask('https://a.example/1'); await ask('https://a.example/2'); return [a.allowed, n]; };
  const slow = { allowed: false, code: 'robots_timeout', reason: '' }, yes = { allowed: true, code: 'robots_allowed' };
  assert.deepEqual(await run([slow, yes]), [true, 2]); assert.deepEqual(await run([slow, slow, yes]), [false, 2]);
  assert.deepEqual(await run([{ allowed: false, code: 'robots_disallowed' }, yes]), [false, 1]);
  assert.deepEqual(await run([{ allowed: false, code: 'robots_unresolvable', reason: 'did not resolve (ENOTFOUND)' }, yes]), [false, 1]);
}
