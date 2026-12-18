// Offline checks for scripts/employer-verification.mjs. Fictional companies, pages and addresses only; no network.
// Usage: node scripts/employer-verification.test.mjs
import assert from 'node:assert/strict';
import {
  extractEmails, extractPortals, extractAttachments, classifyRoute, classifyClause, refusalText, matchVacancy, seedLinks, pageLinks, verifyJob, summarize, pageText,
} from './employer-verification.mjs';

const page = ({ h1, body, extra = '' }) => `<html><head><title>Karriere | ${h1}</title></head><body><nav><a href="/karriere/jobs/">Jobs</a></nav>
<h1>${h1}</h1>${body}${extra}<footer>Impressum: info@fiktiv-schulbedarf.de. Datenschutz: Fragen zum Datenschutz an datenschutz@fiktiv-schulbedarf.de.</footer></body></html>`;
const DESC = 'Du planst und versendest E-Mail-Kampagnen, pflegst HTML-Templates, überwachst Zustellbarkeit und Reputation, wertest Kampagnen aus und arbeitest eng mit dem Vertrieb in Musterstadt zusammen.';

// 1. Clause classification: application vs enquiry vs privacy vs refusal; German email-first phrases.
assert.equal(classifyClause('Bitte sende deine Bewerbung per E-Mail an'), 'APPLICATION');
assert.equal(classifyClause('Deine Bewerbungsunterlagen an'), 'APPLICATION');
assert.equal(classifyClause('Bewerbungen an'), 'APPLICATION');
assert.equal(classifyClause('Du kannst dich auch per Mail bewerben:'), 'APPLICATION');
assert.equal(classifyClause('Bei Rückfragen wende dich an'), 'ENQUIRY');
assert.equal(classifyClause('Fragen zur Bewerbung beantwortet dir'), 'ENQUIRY');
assert.equal(classifyClause('Hinweise zum Datenschutz für Bewerbende:'), 'PRIVACY');
assert.equal(classifyClause('Bewerbungen per E-Mail an x können leider nicht berücksichtigt werden'), 'REFUSED');
assert.equal(classifyClause('Impressum, Kontakt:'), 'ENQUIRY');

// 2. Two addresses in one sentence keep their own context; obfuscated [at] is normalized; nothing is invented.
const e2 = extractEmails('Bewerbungen bitte an karriere@fiktiv-a.de, bei Fragen hilft dir info@fiktiv-a.de gerne weiter. Kontakt: hallo (at) fiktiv-a.de');
const by = Object.fromEntries(e2.map((e) => [e.address, e.type]));
assert.deepEqual(by, { 'karriere@fiktiv-a.de': 'APPLICATION', 'info@fiktiv-a.de': 'ENQUIRY', 'hallo@fiktiv-a.de': 'ENQUIRY' });
assert.deepEqual(extractEmails('Bewerbe dich jetzt über unser Formular. Wir freuen uns auf dich!'), []);
assert.equal(extractEmails('Schick uns deine Bewerbung an noreply@fiktiv-a.de').length, 0);

// 3. BOTH case modelled on a two-PDF instruction (fictional employer): separate cover letter, combined CV + supporting docs.
const both = page({ h1: 'E-Mail-Marketing- Manager (m/w/d)', body: `<p>${DESC}</p><button>Jetzt online bewerben</button>
<p>Bitte bewirb Dich über unser Online-Bewerbungsformular. Alternativ kannst Du Deine vollständige Bewerbung per E-Mail in folgendem Format an
<a href="mailto:bewerbung@fiktiv-schulbedarf.de">bewerbung@fiktiv-schulbedarf.de</a> schicken: Anschreiben als einzelne PDF-Datei sowie Lebenslauf, Zeugnisse,
Referenzen etc. in einer weiteren PDF-Datei zusammengefasst.</p><p>Bei Rückfragen wende Dich bitte per E-Mail an bewerbung@fiktiv-schulbedarf.de .</p>` });
const tb = pageText(both);
const emB = extractEmails(tb, both), poB = extractPortals(both, 'https://karriere.fiktiv-schulbedarf.de/jobs/x/', tb);
assert.deepEqual(emB.filter((e) => e.type === 'APPLICATION').map((e) => e.address), ['bewerbung@fiktiv-schulbedarf.de']);
assert.equal(emB.find((e) => e.address === 'datenschutz@fiktiv-schulbedarf.de').type, 'PRIVACY');
assert.equal(emB.find((e) => e.address === 'info@fiktiv-schulbedarf.de').type, 'OTHER'); // imprint address: unrelated
assert.ok(poB.some((p) => p.kind === 'in_page_form') && poB.some((p) => p.kind === 'instruction'));
assert.equal(classifyRoute(emB, poB).route, 'BOTH');
assert.equal(classifyRoute(emB, poB).preferred_channel, 'EMAIL'); // email-first when both are explicitly allowed
const att = extractAttachments(tb);
assert.deepEqual(att.grouping.map((g) => g.rule).sort(), ['combined_supporting_pdf', 'separate_cover_letter_pdf']);
assert.deepEqual(att.documents.sort(), ['certificates', 'cover_letter', 'cv', 'references']);
assert.deepEqual(att.certificates.sort(), ['certificates', 'references']);
assert.ok(att.grouping.every((g) => tb.replace(/\s+/g, ' ').includes(g.text))); // evidence is exact page text

// 4. Portal only (ATS link), refusal of email applications, enquiry-only address, and EMAIL only.
const portal = page({ h1: 'Newsletter Specialist (w/m/d)', body: `<p>${DESC}</p><a href="https://fiktiv.jobs.personio.de/job/1?apply">Jetzt bewerben</a>
<p>Bewerbungsunterlagen, die wir per Post oder E-Mail erhalten, können leider nicht berücksichtigt werden. Fragen? jobs@fiktiv-b.de</p>` });
const tp = pageText(portal), emP = extractEmails(tp, portal), poP = extractPortals(portal, 'https://fiktiv-b.de/jobs/1', tp);
const rP = classifyRoute(emP, poP, refusalText(tp));
assert.equal(rP.route, 'PORTAL'); assert.equal(rP.queue, 'portal'); assert.equal(rP.email_refused, true);
assert.equal(emP.find((e) => e.address === 'jobs@fiktiv-b.de').type, 'ENQUIRY'); // a contact address is not an application address
const mailOnly = 'Sende deine Bewerbungsunterlagen (Anschreiben, Lebenslauf, Zertifikate) bitte in einer PDF-Datei, maximal 5 MB, an talente@fiktiv-c.de.';
const emM = extractEmails(mailOnly);
assert.equal(classifyRoute(emM, []).route, 'EMAIL');
assert.deepEqual(extractAttachments(mailOnly).certificates, ['certifications']);
assert.ok(extractAttachments(mailOnly).grouping.some((g) => g.rule === 'max_size'));
assert.equal(classifyRoute([], []).route, 'UNKNOWN');

// 5. Vacancy matching: right posting verified; same title at another company or a list page is not.
const job = { application_id: 'APP-FIKTIV01', job_id: 'fixture:1', company: 'Fiktiv Schulbedarf GmbH', title: 'E-Mail-Marketing- Manager (m/w/d)',
  location: 'Musterstadt', description: DESC, source: 'fixture', relevance_score: 40, application_method: 'arbeitsagentur.de (Bewerben on the posting)' };
assert.equal(matchVacancy(job, both, 'https://karriere.fiktiv-schulbedarf.de/jobs/x/').level, 'VERIFIED');
assert.equal(matchVacancy({ ...job, company: 'Andere Firma AG' }, both, 'https://karriere.fiktiv-schulbedarf.de/jobs/x/').level, null);
assert.equal(matchVacancy(job, page({ h1: 'Stellenangebote', body: '<a href="/jobs/x/">E-Mail-Marketing- Manager (m/w/d)</a>' }), 'https://karriere.fiktiv-schulbedarf.de/jobs/').level, null);
assert.equal(matchVacancy({ ...job, description: 'Komplett anderer Text über Lagerlogistik, Staplerfahren und Kommissionierung.' }, both, 'https://karriere.fiktiv-schulbedarf.de/x').level, 'PROBABLE');

assert.equal(matchVacancy({ ...job, title: 'E-Mail-Marketing- Manager (m/w/d) - Marke X in Musterstadt' }, both.replace('<h1>E-Mail-Marketing- Manager (m/w/d)</h1>', '<h1>Bewerbung auf die Position: E-Mail-Marketing-Manager (m/w/d)</h1>'), 'https://karriere.fiktiv-schulbedarf.de/x').title_score, 1);
assert.equal(matchVacancy({ ...job, title: 'Marketing Manager (m/w/d)' }, both, 'https://karriere.fiktiv-schulbedarf.de/x').level, null); // a broader title is not the same job

// 6. Seeds: employer links only; aggregators dropped; profile-independent.
const seeds = seedLinks({ ...job, description: `Mehr: [www.fiktiv-schulbedarf.de](https://karriere.fiktiv-schulbedarf.de/ueber-uns#a) und https://www.stepstone.de/x`,
  application_method: 'external: www.finest-jobs.com' });
assert.deepEqual(seeds.map((s) => s.url), ['https://karriere.fiktiv-schulbedarf.de/ueber-uns', 'https://www.fiktiv-schulbedarf.de/']);

// 6b. Embedded JSON job lists yield (title, public URL) links; image URLs are skipped.
const json = '<script id="__NEXT_DATA__">{"jobs":[{"title":"E-Mail Marketing Manager (m/w/d)","creator":{"profile_image":"https://ats.fiktiv.de/a.png"},"apply_url":"https:\\/\\/fiktiv.concludis.de\\/bewerber\\/landingpage.php?prj=1\\u0026lang=de"}]}</script>';
assert.deepEqual(pageLinks(json, 'https://fiktiv.de/').filter((l) => /concludis/.test(l.url)), [{ url: 'https://fiktiv.concludis.de/bewerber/landingpage.php?prj=1&lang=de', text: 'E-Mail Marketing Manager (m/w/d)' }]);
assert.deepEqual(extractEmails(pageText('<p>Hallo</p><script>{"email":"intern@fiktiv.de"}</script>')), []); // script data is never an advertised address

// 7. End to end with a fake transport: crawl seed -> job list -> vacancy; robots block and 429 are respected.
const site = {
  'https://karriere.fiktiv-schulbedarf.de/ueber-uns': page({ h1: 'Über uns', body: '<a href="/karriere/jobs/">Offene Stellen</a>' }),
  'https://karriere.fiktiv-schulbedarf.de/': page({ h1: 'Willkommen', body: '' }),
  'https://karriere.fiktiv-schulbedarf.de/karriere/jobs/': page({ h1: 'Stellenangebote', body: '<a href="/karriere/jobs/e-mail-marketing-manager-m-w-d/">E-Mail-Marketing- Manager (m/w/d)</a><a href="/karriere/jobs/lager/">Lager</a>' }),
  'https://karriere.fiktiv-schulbedarf.de/karriere/jobs/e-mail-marketing-manager-m-w-d/': both,
};
const calls = [];
const fetchPage = async (url) => { calls.push(url); return site[url] ? { ok: true, status: 200, html: site[url], url } : { ok: false, status: 404 }; };
const seq = (() => { let i = 0; return () => `2026-01-01T00:00:${String(i++).padStart(2, '0')}Z`; })();
const rec = await verifyJob({ ...job, description: `${DESC} [Über uns](https://karriere.fiktiv-schulbedarf.de/ueber-uns)` }, { fetchPage, now: seq });
assert.equal(rec.status, 'VERIFIED'); assert.equal(rec.route, 'BOTH'); assert.equal(rec.preferred_channel, 'EMAIL'); assert.equal(rec.queue, 'email');
assert.equal(rec.vacancy.url, 'https://karriere.fiktiv-schulbedarf.de/karriere/jobs/e-mail-marketing-manager-m-w-d/');
assert.equal(rec.discovered_via, 'description_link');
assert.match(rec.vacancy.page_sha256, /^[0-9a-f]{64}$/);
assert.deepEqual(rec.application_emails.map((e) => [e.address, e.domain_matches_employer]), [['bewerbung@fiktiv-schulbedarf.de', true]]);
assert.ok(rec.application_emails[0].evidence.some((x) => x.type === 'APPLICATION' && /per E-Mail/.test(x.text)));
assert.ok(!calls.includes('https://karriere.fiktiv-schulbedarf.de/karriere/jobs/lager/')); // stops once verified
const blocked = await verifyJob({ ...job, description: 'https://karriere.fiktiv-schulbedarf.de/ueber-uns' },
  { fetchPage: async () => ({ ok: false, reason: 'robots_disallowed' }), now: seq });
assert.equal(blocked.status, 'BLOCKED'); assert.equal(blocked.fetch_log.length, 1);
const down = await verifyJob({ ...job, description: 'https://karriere.fiktiv-schulbedarf.de/ueber-uns' }, { fetchPage: async () => ({ ok: false, reason: 'robots_unresolvable' }), now: seq });
assert.equal(down.status, 'UNREACHABLE'); // host skipped after the first refusal
const none = await verifyJob({ ...job, description: 'kein Link' }, { fetchPage, now: seq, confirm: async () => ({ verdict: 'no_board' }) });
assert.equal(none.status, 'NOT_FOUND'); assert.equal(none.application_emails.length, 0); assert.ok(none.notes.some((n) => /nothing guessed/.test(n)));

// 8. Summary: per-source email rates and separate queues; already-applied jobs never re-enter a queue.
const s = summarize([{ ...rec, channel_guard: { already_applied: false } }, { ...rec, application_id: 'APP-FIKTIV02', channel_guard: { already_applied: true } },
  { ...none, discovered_via: null }]);
assert.deepEqual(s.email_queue, ['APP-FIKTIV01']);
assert.equal(s.per_source['job_source:fixture'].email_rate, 0.667);
assert.deepEqual(s.unverified, ['APP-FIKTIV01']);

console.log('employer-verification tests: PASS');

// 9. Noise: privacy/cookie text never yields document requests; ATS privacy links are not portals.
const noise = '<p>Hierbei werden alle mitgesendeten Dokumente (Anschreiben, Lebenslauf, Zeugnisse) gemäß Datenschutz gespeichert. Cookies sind kleine Textdateien.</p><a href="https://x.jobs.personio.de/privacy-policy">Datenschutzerklärung</a>';
assert.deepEqual(extractAttachments(pageText(noise)), { documents: [], certificates: [], grouping: [], instructions: [] });
assert.deepEqual(extractPortals(noise, 'https://x.jobs.personio.de/job/1'), []);
const tedi = await verifyJob({ ...job, description: 'Bewerbungsunterlagen, die wir per Post oder E-Mail erhalten, können leider nicht berücksichtigt werden.' }, { fetchPage, now: seq });
assert.equal(tedi.posting_email_refused_text.length, 1);
console.log('employer-verification noise tests: PASS');
