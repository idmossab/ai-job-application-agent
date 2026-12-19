// Offline checks for scripts/employer-verification.mjs. Fictional companies, pages and addresses only; no network.
// Usage: node scripts/employer-verification.test.mjs
import assert from 'node:assert/strict';
import {
  extractEmails, extractPortals, extractAttachments, classifyRoute, classifyClause, refusalText, matchVacancy, seedLinks, pageLinks, sitemapLocs, verifyJob, summarize, pageText, deriveFacts, sameVacancy,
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

// 7b. Step 12D: employer-published posting (BA) states the address; accepted only on the answered official employer domain.
{
  const ba = { ...job, source: 'arbeitsagentur', job_url: 'https://www.arbeitsagentur.de/jobsuche/jobdetail/10000-1-S', description_complete: true };
  const home = { 'https://www.fiktiv-schulbedarf.de/': page({ h1: 'Fiktiv Schulbedarf', body: '' }) };
  const fp = async (url) => (home[url] ? { ok: true, status: 200, html: home[url], url } : { ok: false, status: 404 });
  const txt = (x) => `Ihre Aufgaben: E-Mail-Kampagnen. Mehr unter https://www.fiktiv-schulbedarf.de/ ${x}`;
  const ok = await verifyJob({ ...ba, description: txt('Bitte senden Sie Ihre Bewerbung per E-Mail an bewerbung@fiktiv-schulbedarf.de.') }, { fetchPage: fp, now: seq });
  assert.equal(ok.status, 'VERIFIED'); assert.equal(ok.discovered_via, 'authoritative_posting'); assert.equal(ok.route, 'EMAIL'); assert.equal(ok.queue, 'email');
  assert.equal(ok.vacancy.match.level, 'VERIFIED'); assert.equal(ok.vacancy.url, ba.job_url); assert.equal(ok.application_emails[0].domain_matches_employer, true);
  const foreign = await verifyJob({ ...ba, description: txt('Bitte senden Sie Ihre Bewerbung per E-Mail an jobs@anderer-betrieb.de.') }, { fetchPage: fp, now: seq });
  assert.equal(foreign.status, 'NOT_FOUND'); // never a guessed or foreign domain
  const agency = await verifyJob({ ...ba, description: txt('Für unseren Kunden suchen wir. Bitte senden Sie Ihre Bewerbung per E-Mail an bewerbung@fiktiv-schulbedarf.de.') }, { fetchPage: fp, now: seq });
  assert.equal(agency.status, 'NOT_FOUND');
  assert.equal((await verifyJob({ ...ba, agency: true, description: txt('Bitte senden Sie Ihre Bewerbung per E-Mail an bewerbung@fiktiv-schulbedarf.de.') }, { fetchPage: fp, now: seq })).status, 'NOT_FOUND'); // BA flag: staffing agency
  const refusedTxt = await verifyJob({ ...ba, description: txt('Bitte senden Sie Ihre Bewerbung per E-Mail an bewerbung@fiktiv-schulbedarf.de. Bewerbungen per E-Mail können wir leider nicht berücksichtigen, bitte nur über unser Portal.') }, { fetchPage: fp, now: seq });
  assert.notEqual(refusedTxt.preferred_channel, 'EMAIL'); // portal-only instruction is never overridden
  const aggregator = await verifyJob({ ...ba, source: 'arbeitnow', job_url: 'https://www.arbeitnow.com/jobs/x', description: txt('Bitte senden Sie Ihre Bewerbung per E-Mail an bewerbung@fiktiv-schulbedarf.de.') }, { fetchPage: fp, now: seq });
  assert.equal(aggregator.status, 'NOT_FOUND');
  const down2 = await verifyJob({ ...ba, description: txt('Bitte senden Sie Ihre Bewerbung per E-Mail an bewerbung@fiktiv-schulbedarf.de.') }, { fetchPage: async () => ({ ok: false, status: 503 }), now: seq });
  assert.notEqual(down2.status, 'VERIFIED'); // official site must answer
}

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

// 10. Step 10G.2: conflicts block email selection; English instructions; recruitment domains; sitemaps; JS render fallback.
const conflictRoute = classifyRoute(extractEmails('Bitte sende deine Bewerbung per E-Mail an jobs@fiktiv-d.de.'), [], ['Bewerbungen per E-Mail können leider nicht berücksichtigt werden.']);
assert.equal(conflictRoute.preferred_channel, null); assert.equal(conflictRoute.queue, 'review'); assert.equal(conflictRoute.conflicts.length, 1);
const two = classifyRoute(extractEmails('Bewerbungen bitte an a@fiktiv-d.de. Alternativ sende deine Bewerbung an b@fiktiv-d.de.'), [{ kind: 'link' }]);
assert.equal(two.preferred_channel, null); assert.equal(two.queue, 'review');
assert.equal(classifyClause('Please send your application to'), 'APPLICATION');
assert.equal(classifyClause('Applications should be sent to'), 'APPLICATION');
assert.equal(classifyClause('If you have any questions, feel free to contact'), 'ENQUIRY');
assert.equal(classifyClause('We do not accept applications by e-mail, write to'), 'REFUSED');
assert.equal(classifyClause('Bewerbungen werden nur online über unser Portal berücksichtigt, nicht an'), 'REFUSED');
assert.ok(extractPortals('<p>Please apply online via our application portal.</p>', 'https://x.de/').some((p) => p.kind === 'instruction'));

const spa = '<html><head><title>Fiktiv</title></head><body><app-root></app-root><script src="main.js"></script></body></html>';
const jsSite = {
  'https://www.fiktiv-e.de/': page({ h1: 'Fiktiv E', body: '<a href="https://www.fiktiv-e-jobs.de/de">Karriere</a><a href="https://www.unrelated-jobs.de/">Jobs</a>' }),
  'https://www.fiktiv-e-jobs.de/de': spa,
};
const rendered = { 'https://www.fiktiv-e-jobs.de/de': page({ h1: 'Stellen', body: '<a href="/de/stelle/42">E-Mail-Marketing- Manager (m/w/d)</a>' }),
  'https://www.fiktiv-e-jobs.de/de/stelle/42': both };
const visits = [];
const jsRec = await verifyJob({ ...job, company: 'Fiktiv E GmbH', description: `${DESC} https://www.fiktiv-e.de/` }, {
  now: seq,
  fetchPage: async (u) => { visits.push(u); return jsSite[u] ? { ok: true, status: 200, html: jsSite[u], url: u } : u.endsWith('/stelle/42') ? { ok: true, status: 200, html: spa, url: u } : { ok: false, status: 404 }; },
  render: async (u) => (rendered[u] ? { ok: true, status: 200, html: rendered[u], url: u } : { ok: false, reason: 'anti_bot' }),
});
assert.equal(jsRec.status, 'VERIFIED'); assert.equal(jsRec.vacancy.url, 'https://www.fiktiv-e-jobs.de/de/stelle/42');
assert.ok(jsRec.fetch_log.some((f) => f.mode === 'browser' && f.ok));
assert.ok(!visits.includes('https://www.unrelated-jobs.de/')); // recruiting domain must name the company

const smRec = await verifyJob({ ...job, description: 'https://karriere.fiktiv-schulbedarf.de/' }, {
  now: seq, fetchPage,
  sitemap: async () => ({ urls: ['https://karriere.fiktiv-schulbedarf.de/karriere/jobs/e-mail-marketing-manager-m-w-d/'], log: [{ url: 'https://karriere.fiktiv-schulbedarf.de/sitemap.xml', ok: true, status: 200 }] }),
});
assert.equal(smRec.status, 'VERIFIED'); assert.ok(smRec.fetch_log.some((f) => f.mode === 'sitemap'));
assert.equal(smRec.fetch_log.filter((f) => f.mode === 'http').length, 1); // sitemap hit fetched first
const botRec = await verifyJob({ ...job, description: 'https://www.fiktiv-e-jobs.de/de' }, { now: seq, fetchPage: async (u) => ({ ok: true, status: 200, html: spa, url: u }), render: async () => ({ ok: false, reason: 'anti_bot' }) });
assert.equal(botRec.status, 'NOT_FOUND'); assert.ok(botRec.notes.some((n) => /restricted/.test(n)));
assert.deepEqual(sitemapLocs('<urlset><url><loc> https://a.de/x?a=1&amp;b=2 </loc></url></urlset>'), ['https://a.de/x?a=1&b=2']);
console.log('employer-verification 10G.2 tests: PASS');
// A text-rich career page whose job list loads by script is rendered once; its rendered links lead to the vacancy.
const listShell = page({ h1: 'Aktuelle Jobs', body: `<p>${'Karriere bei uns. '.repeat(40)}</p><script src="jobs.js"></script>` });
const lr = await verifyJob({ ...job, description: 'https://karriere.fiktiv-schulbedarf.de/jobs' }, { now: seq,
  fetchPage: async (u) => (u.endsWith('/jobs') ? { ok: true, status: 200, html: listShell, url: u } : site[u] ? { ok: true, status: 200, html: site[u], url: u } : { ok: false, status: 404 }),
  render: async (u) => ({ ok: true, status: 200, url: u, html: page({ h1: 'Aktuelle Jobs', body: '<a href="/karriere/jobs/e-mail-marketing-manager-m-w-d/">E-Mail-Marketing- Manager (m/w/d)</a>' }) }) });
assert.equal(lr.status, 'VERIFIED'); assert.equal(lr.fetch_log.filter((f) => f.mode === 'browser').length, 1);
console.log('employer-verification render-on-list test: PASS');
// Card layout: empty stretched link after the title; the previous card's text is not attributed to it.
const cards = '<div class="card"><div class="t">Lagerhelfer (m/w/d)</div><a href="/rx/1"></a></div><div class="card"><div>München</div><div class="t">E-Mail-Marketing- Manager (m/w/d)</div><div>Offen seit 1.12.</div><a class="stretched" href="/rx/2"></a></div>';
const cl = pageLinks(cards, 'https://jobs.fiktiv.de/');
assert.match(cl[1].text, /E-Mail-Marketing- Manager/); assert.doesNotMatch(cl[1].text, /Lagerhelfer/); assert.doesNotMatch(cl[0].text, /E-Mail/);
console.log('employer-verification card-link test: PASS');

// Recruitment platform page (Personio): the explicit application address counts only when its own domain names the employer.
{
  const url = 'https://fiktiv-germany.jobs.personio.de/job/1';
  const ats = (address, over = {}, e = {}) => deriveFacts({ company: 'Fiktiv Germany AG', status: 'VERIFIED', vacancy: { url, match: { level: 'VERIFIED', company: true } },
    application_emails: [{ address, type: 'APPLICATION', scope: 'vacancy', source_url: url, ...e }], ...over }).application_emails[0].trusted_platform;
  assert.equal(ats('bewerbung@fiktiv.de'), true); assert.equal(ats('jobs@fiktiv-germany.com'), true);
  for (const a of ['bewerbung@personio.de', 'x@gmail.com', 'jobs@germany.de', 'hr@fiktiv-recruiting.de', 'a@fiktivo.de']) assert.equal(ats(a), false, a);
  assert.equal(ats('bewerbung@fiktiv.de', { status: 'PROBABLE' }), false);
  assert.equal(ats('bewerbung@fiktiv.de', { vacancy: { url, match: { level: 'VERIFIED', company: false } } }), false, 'employer not confirmed');
  assert.equal(ats('bewerbung@fiktiv.de', { vacancy: { url: 'https://jobs-blog.example/1', match: { level: 'VERIFIED', company: true } } }), false, 'unknown platform');
  assert.equal(ats('bewerbung@fiktiv.de', {}, { type: 'ENQUIRY' }), false); assert.equal(ats('bewerbung@fiktiv.de', {}, { scope: 'site' }), false);
  // The stated size limit is read, also from cached records; an unreadable one stays null (blocks later).
  const kb = (text) => deriveFacts({ attachments: { grouping: [{ rule: 'max_size', text }] } }).attachments.grouping[0].max_kb;
  assert.equal(kb('Bewerben (Dateigröße max. 35 MB).'), 35000); assert.equal(kb('höchstens 7,5 MB'), 7500); assert.equal(kb('kleine Dateien'), null);
  // Cache: same id, job id, company and title only.
  const r = { application_id: 'APP-1', job_id: 'x:1', company: 'Fiktiv AG', title: 'E-Mail-Marketing Manager' };
  assert.ok(sameVacancy(r, { ...r, title: ' e-mail-marketing manager ' }));
  for (const k of ['job_id', 'company', 'title']) assert.ok(!sameVacancy(r, { ...r, [k]: 'changed' }), k);
  console.log('employer-verification platform/size/cache tests: PASS');
}

// 12. More ways to the employer's own site; an address is still only used on proof.
{
  const { companyDomains } = await import('./employer-verification.mjs');
  assert.deepEqual(companyDomains('Müßig Schulbedarf GmbH'), ['https://www.muessig-schulbedarf.de/', 'https://www.muessig-schulbedarf.com/', 'https://www.muessigschulbedarf.de/', 'https://www.muessigschulbedarf.com/']);
  assert.deepEqual(companyDomains('Amt für sehr lange Namen der Stadt Musterhausen'), []);
  const src = (x) => Object.fromEntries(seedLinks({ ...job, description: 'kein Link', ...x }).map((s) => [s.url, s.source]));
  assert.deepEqual(src({ employer_url: 'https://fiktiv-schulbedarf.de', employer_links: ['https://fiktiv.jobs.personio.de/job/1', 'https://www.goodjobs.eu/x'] }),
    { 'https://fiktiv.jobs.personio.de/job/1': 'posting_employer_link', 'https://fiktiv-schulbedarf.de/': 'posting_employer_link' }, 'a job board is never an employer site');
  assert.deepEqual(src({ description: 'Bewerbung an jobs@fiktiv-schulbedarf.de oder fiktiv@gmail.com' }), { 'https://www.fiktiv-schulbedarf.de/': 'posting_email_domain' });

  // Vacancy on the employer's own ATS; the address of an unrelated firm (also named in the posting) stays unproven, the employer's is accepted.
  const run = (addr) => { const url = 'https://fiktiv.jobs.personio.de/job/1', html = page({ h1: job.title, body: `<p>Fiktiv Schulbedarf GmbH</p><p>${DESC}</p><p>Bitte sende deine Bewerbung per E-Mail an ${addr}.</p>` });
    return verifyJob({ ...job, source: 'personio', job_url: url, description: `${DESC} Bitte sende deine Bewerbung per E-Mail an ${addr}.` }, { now: seq, fetchPage: async (u) => (u === url ? { ok: true, status: 200, html, url } : { ok: true, status: 200, html: '<p>Startseite</p>', url: u }) }); };
  const own = await run('jobs@fiktiv-schulbedarf.de'), foreign = await run('jobs@andere-firma.de');
  assert.equal(own.status, 'VERIFIED'); assert.equal(own.application_emails[0].domain_matches_employer, true);
  assert.equal(foreign.application_emails[0].domain_matches_employer, false, 'a domain known only from the address proves nothing');

  // No link at all: the site named like the company is tried, and its vacancy must match; a namesake without the vacancy gives nothing.
  const site = (html) => async (u) => (u === 'https://www.fiktiv-schulbedarf.de/' ? { ok: true, status: 200, url: u, html } : u === 'https://www.fiktiv-schulbedarf.de/jobs/e-mail-marketing-manager' && /jobs\/e-mail/.test(html)
    ? { ok: true, status: 200, url: u, html: page({ h1: job.title, body: `<p>${DESC}</p><p>Bitte sende deine Bewerbung per E-Mail an bewerbung@fiktiv-schulbedarf.de.</p>` }) } : { ok: false, status: 404 });
  const found = await verifyJob({ ...job, description: DESC }, { now: seq, fetchPage: site('<h1>Fiktiv Schulbedarf</h1><a href="/jobs/e-mail-marketing-manager">E-Mail-Marketing-Manager (m/w/d)</a>') });
  assert.deepEqual([found.status, found.discovered_via, found.application_emails[0]?.address], ['VERIFIED', 'company_domain', 'bewerbung@fiktiv-schulbedarf.de']);
  const namesake = await verifyJob({ ...job, description: DESC }, { now: seq, fetchPage: site('<h1>Fiktiv Schulbedarf</h1><p>Kontakt: bewerbung@fiktiv-schulbedarf.de</p>') });
  assert.deepEqual([namesake.status, namesake.application_emails.length], ['NOT_FOUND', 0]);
  console.log('employer-verification employer-site tests: PASS');
}
