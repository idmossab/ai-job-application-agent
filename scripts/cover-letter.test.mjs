#!/usr/bin/env node
// Cover letter checks with fictional data only. Renders edge cases to local-files/previews/cover-letters/tests/.
import assert from 'node:assert/strict';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHtml, generate, renderPdf } from './cover-letter.mjs';

const OUT = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'local-files/previews/cover-letters/tests');
const person = { name: 'Erika Beispiel', contact: { city: 'Köln', email: 'erika@example.org', phone: '+49 000 000000',
  linkedin: 'linkedin.com/in/example', portfolio: 'example.org' }, location: { current_country: 'Germany' } };
const para = n => Array.from({ length: n }, (_, i) => `Wort${i}`).join(' ');
const base = { lang: 'de', date: '2026-12-16', job: { title: 'E-Mail-Marketing-Spezialist (m/w/d)', company: 'Beispiel GmbH' },
  body: [para(60), para(60), para(50)] };
const throws = (l, re) => assert.throws(() => buildHtml(l, person, { fonts: false }), re);

// Escaping and special characters
const special = buildHtml({ ...base, job: { title: 'Spezialist <script>alert(1)</script> & "Co"', company: 'Müller & Söhne – Straße\'s' } }, person, { fonts: false });
assert.ok(!special.html.includes('<script>alert'), 'raw script tag must be escaped');
assert.ok(special.html.includes('&lt;script&gt;') && special.html.includes('Müller &amp; Söhne'));
assert.ok(!/\{\{|\}\}/.test(special.html), 'no unresolved template placeholders');

// Missing optional fields: no empty labels
const minimal = buildHtml(base, person, { fonts: false });
assert.ok(!minimal.html.includes('Referenznummer') && !minimal.html.includes('class="reference"'));
assert.ok(minimal.html.includes('Sehr geehrte Damen und Herren,') && minimal.html.includes('Köln, Deutschland'));
assert.ok(!minimal.html.includes('<span>example.org</span>'), 'portfolio disabled by default');
assert.ok(buildHtml({ ...base, show_portfolio: true }, person, { fonts: false }).html.includes('<span>example.org</span>'));
assert.ok(buildHtml({ ...base, job: { ...base.job, reference: 'REF-1' } }, person, { fonts: false }).html.includes('Referenznummer: REF-1'));
assert.ok(buildHtml({ ...base, lang: 'en' }, person, { fonts: false }).html.includes('16 December 2026'));
assert.ok(minimal.html.includes('16. Dezember 2026'));

// Guards
throws({ ...base, body: ['Meine Deutschkenntnisse liegen auf B1.'] }, /CEFR/);
throws({ ...base, body: ['Sehr gerne bei [Company] arbeiten.'] }, /placeholder/);
throws({ ...base, body: ['Siehe {{PORTFOLIO}}.'] }, /placeholder/);
throws({ ...base, body: ['Mehr auf example.org.'] }, /portfolio/);
throws({ ...base, job: { company: 'X' } }, /job.title/);
throws({ ...base, lang: 'fr' }, /lang/);
assert.match(buildHtml({ ...base, body: ['kurz'] }, person, { fonts: false }).warnings[0], /1 words/);

// Rendering: long names, long title, full optional fields, overflow detection
const long = await generate({ ...base, job: {
  title: 'Senior Spezialist:in für E-Mail-Marketing-Automatisierung, Zustellbarkeit und Lifecycle-Kampagnen im internationalen Onlinehandel (m/w/d)',
  company: 'Allgemeine Versicherungs- und Rückversicherungsgesellschaft für Norddeutschland und Skandinavien GmbH & Co. KGaA',
  contact_person: 'Frau Dr. Anna-Lena Großmann-Überall', address_lines: ['Personalabteilung', 'Hafenstraße 1–3', '20457 Hamburg'], reference: 'REF/2026/ÄÖÜ-ß-0042' } },
  person, join(OUT, 'edge-long'));
assert.equal(long.pages, 1);
const missing = await generate({ ...base, lang: 'en', job: { title: 'Email Marketing Specialist', company: 'Example Ltd' } }, person, join(OUT, 'edge-minimal'));
assert.equal(missing.pages, 1);
await assert.rejects(renderPdf(buildHtml({ ...base, body: Array(8).fill(para(90)) }, person).html), /overflows A4/);
await assert.rejects(renderPdf(minimal.html.replace(/<meta http-equiv[^>]+>/, "").replace("</body>", "<img src=\"https://example.com/x.png\"></body>")), /external requests/);

console.log('cover-letter tests: PASS', { long: long.heightMm + 'mm', minimal: missing.heightMm + 'mm' });
