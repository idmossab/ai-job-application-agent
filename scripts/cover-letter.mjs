#!/usr/bin/env node
// Cover letter renderer: structured JSON (content) + templates/cover-letter.html (presentation) -> HTML + A4 PDF.
// Reuses career-ops' Playwright install and bundled OFL fonts (read-only). No network, no AI.
//
// Usage: node scripts/cover-letter.mjs --input letter.json [--personal local-files/profiles/personal.json]
//                                      [--out-dir local-files/previews/cover-letters] [--name base]
// Env: CAREER_OPS_DIR (default ~/Desktop/career-ops), CHROMIUM_PATH (default: Playwright's browser, else /usr/bin/chromium).
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CAREER_OPS = process.env.CAREER_OPS_DIR || join(homedir(), 'Desktop/career-ops');
const TEMPLATE = join(ROOT, 'templates/cover-letter.html');
const WORDS = { min: 150, max: 220 };

const I18N = {
  de: { locale: 'de-DE', subject: t => `Bewerbung als ${t}`, reference: 'Referenznummer', greeting: 'Sehr geehrte Damen und Herren,',
        closing: 'Mit freundlichen Grüßen', countries: { Morocco: 'Marokko', Germany: 'Deutschland' } },
  en: { locale: 'en-GB', subject: t => `Application: ${t}`, reference: 'Reference', greeting: 'Dear Hiring Team,',
        closing: 'Kind regards', countries: {} },
};
// Internal CEFR levels must never reach a letter.
const CEFR = /\b(?:[ABC][12]|CEFR|GER-Niveau|Sprachniveau)\b/;
const PLACEHOLDER = /\{\{|\}\}|\[[A-Z][A-Za-z _-]*\]|<[A-Z_]{3,}>|\b(?:TODO|TBD|XXX)\b/;

export const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const str = v => (typeof v === 'string' ? v.trim() : '');
export const wordCount = paras => paras.join(' ').split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length;

function fontFaces() {
  const face = (file, range) => {
    const p = join(CAREER_OPS, 'fonts', file);
    if (!existsSync(p)) return '';
    return `@font-face{font-family:"Letter Sans";src:url(data:font/woff2;base64,${readFileSync(p).toString('base64')}) format("woff2");font-weight:100 1000;unicode-range:${range};}`;
  };
  return face('dm-sans-latin.woff2', 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD')
       + face('dm-sans-latin-ext.woff2', 'U+0100-02AF,U+0304,U+0308,U+0329,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF');
}

// Pure: validates input and returns { html, text, warnings }. Throws on anything that must not be rendered.
export function buildHtml(letter, personal, { fonts = true } = {}) {
  const errors = [], warnings = [];
  const lang = letter.lang;
  const t = I18N[lang];
  if (!t) throw new Error(`lang must be one of ${Object.keys(I18N).join(', ')}`);
  const job = letter.job || {};
  const title = str(job.title), company = str(job.company), name = str(personal?.name);
  const body = Array.isArray(letter.body) ? letter.body.map(str).filter(Boolean) : [];
  if (!name) errors.push('personal.name is missing');
  if (!title) errors.push('job.title is missing');
  if (!company) errors.push('job.company is missing');
  if (!body.length) errors.push('body must be a non-empty array of paragraphs');

  const c = personal?.contact || {};
  const country = str(personal?.location?.current_country);
  const portfolio = letter.show_portfolio === true ? str(c.portfolio) : '';
  const contact = [
    [str(c.city), t.countries[country] || country].filter(Boolean).join(', '),
    str(c.email), str(c.phone), str(c.linkedin), portfolio,
  ].filter(Boolean);

  const freeText = [str(letter.greeting), str(letter.closing), ...body].join('\n');
  if (CEFR.test(freeText)) errors.push('letter mentions a CEFR language level');
  if (PLACEHOLDER.test([freeText, title, company, ...(job.address_lines || [])].join('\n'))) errors.push('unresolved placeholder in letter content');
  if (!portfolio && str(c.portfolio) && freeText.toLowerCase().includes(str(c.portfolio).toLowerCase()))
    errors.push('portfolio is disabled but appears in the body');
  if (errors.length) throw new Error(`Invalid cover letter input:\n- ${errors.join('\n- ')}`);

  const words = wordCount(body);
  if (words < WORDS.min || words > WORDS.max) warnings.push(`body has ${words} words (target ${WORDS.min}-${WORDS.max})`);

  const date = letter.date ? new Date(`${letter.date}T12:00:00Z`) : new Date();
  if (Number.isNaN(date.getTime())) throw new Error(`invalid date: ${letter.date}`);
  const dateText = new Intl.DateTimeFormat(t.locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date);
  const place = str(letter.place) || str(c.city);
  const recipient = [company, str(job.contact_person), ...(job.address_lines || []).map(str)].filter(Boolean);
  const reference = str(job.reference);
  const subject = t.subject(title);
  const greeting = str(letter.greeting) || t.greeting;
  const closing = str(letter.closing) || t.closing;

  const fill = {
    LANG: lang, DOC_TITLE: esc(`${subject} – ${name}`), FONT_FACES: fonts ? fontFaces() : '',
    ACCENT: /^#[0-9a-fA-F]{6}$/.test(letter.accent || '') ? letter.accent : '#2E5590',
    NAME: esc(name), CONTACT: contact.map(v => `<span>${esc(v)}</span>`).join(''),
    RECIPIENT: recipient.map((v, i) => `<div${i ? '' : ' class="company"'}>${esc(v)}</div>`).join(''),
    DATELINE: esc([place, dateText].filter(Boolean).join(', ')), SUBJECT: esc(subject),
    REFERENCE: reference ? `<div class="reference">${esc(t.reference)}: ${esc(reference)}</div>` : '',
    GREETING: esc(greeting), BODY: body.map(p => `<p>${esc(p)}</p>`).join('\n'), CLOSING: esc(closing),
  };
  const html = readFileSync(TEMPLATE, 'utf8').replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => {
    if (!(k in fill)) throw new Error(`template placeholder {{${k}}} has no value`);
    return fill[k];
  });
  const text = [name, subject, company, ...body, closing].join('\n');
  return { html, text, words, warnings };
}

async function loadChromium() {
  const { chromium } = await import(join(CAREER_OPS, 'node_modules/playwright/index.mjs'));
  const fallback = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome-stable'].find(existsSync);
  const executablePath = process.env.CHROMIUM_PATH || (existsSync(chromium.executablePath()) ? undefined : fallback);
  return chromium.launch({ executablePath });
}

// Renders one page; throws on overflow or any non-inline request instead of cutting content.
export async function renderPdf(html) {
  const browser = await loadChromium();
  try {
    const page = await browser.newPage();
    const blocked = [];
    await page.route('**/*', r => (r.request().url().startsWith('data:') ? r.continue() : (blocked.push(r.request().url()), r.abort())));
    await page.emulateMedia({ media: 'print' });
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    const m = await page.evaluate(() => {
      const mm = px => Math.round(px * 25.4 / 96);
      const pageH = 297 * 96 / 25.4;
      const wide = [...document.querySelectorAll('body *')].filter(e => e.scrollWidth > e.clientWidth + 1).length;
      return { heightMm: mm(document.body.scrollHeight), overMm: mm(Math.max(0, document.body.scrollHeight - pageH)), wide };
    });
    if (blocked.length) throw new Error(`external requests blocked: ${blocked.join(', ')}`);
    if (m.overMm > 0) throw new Error(`content overflows A4 by ${m.overMm} mm; shorten the body`);
    if (m.wide) throw new Error(`${m.wide} element(s) overflow horizontally`);
    const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true, tagged: true });
    return { pdf, heightMm: m.heightMm };
  } finally {
    await browser.close();
  }
}

// Structural check with poppler: one A4 page, extractable text containing the expected content.
export function validatePdf(pdfPath, expectText) {
  const head = readFileSync(pdfPath).subarray(0, 5).toString();
  if (head !== '%PDF-') throw new Error('output is not a PDF');
  const info = execFileSync('pdfinfo', [pdfPath], { encoding: 'utf8' });
  const pages = Number(info.match(/^Pages:\s+(\d+)/m)?.[1]);
  const size = info.match(/^Page size:\s+([\d.]+) x ([\d.]+)/m);
  if (pages !== 1) throw new Error(`expected 1 page, got ${pages}`);
  if (!size || Math.abs(size[1] - 595.28) > 1 || Math.abs(size[2] - 841.89) > 1) throw new Error(`not A4: ${size?.[0]}`);
  // pdffonts columns end with: emb sub uni object ID
  const fonts = execFileSync('pdffonts', [pdfPath], { encoding: 'utf8' }).split('\n').slice(2).filter(Boolean).map(l => l.trim().split(/\s+/));
  if (!fonts.length || fonts.some(f => f.at(-5) !== 'yes')) throw new Error('PDF has no or non-embedded fonts');
  const norm = s => s.replace(/[\s­]+/g, '').normalize('NFC');
  const got = norm(execFileSync('pdftotext', ['-layout', pdfPath, '-'], { encoding: 'utf8' }));
  const missing = expectText.split('\n').filter(l => l.trim() && !got.includes(norm(l)));
  if (missing.length) throw new Error(`PDF text is missing: ${missing.map(l => l.slice(0, 40)).join(' | ')}`);
  return { pages, size: `${size[1]} x ${size[2]} pt`, fonts: [...new Set(fonts.map(f => f[0].replace(/^[A-Z]{6}\+/, '')))] };
}

const writePrivate = (path, data) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.tmp`, data, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
};

export async function generate(letter, personal, outBase) {
  const { html, text, words, warnings } = buildHtml(letter, personal);
  const { pdf, heightMm } = await renderPdf(html);
  writePrivate(`${outBase}.html`, html);
  writePrivate(`${outBase}.pdf`, pdf);
  return { html: `${outBase}.html`, pdf: `${outBase}.pdf`, words, heightMm, warnings, ...validatePdf(`${outBase}.pdf`, text) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values: a } = parseArgs({ options: {
    input: { type: 'string' }, personal: { type: 'string', default: join(ROOT, 'local-files/profiles/personal.json') },
    'out-dir': { type: 'string', default: join(ROOT, 'local-files/previews/cover-letters') }, name: { type: 'string' } } });
  if (!a.input) { console.error('usage: node scripts/cover-letter.mjs --input letter.json [--personal p.json] [--out-dir dir] [--name base]'); process.exit(2); }
  const load = p => JSON.parse(readFileSync(p, 'utf8'));
  const res = await generate(load(a.input), load(a.personal), join(a['out-dir'], a.name || basename(a.input, '.json')));
  console.log(JSON.stringify(res, null, 2));
}
