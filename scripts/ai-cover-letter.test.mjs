#!/usr/bin/env node
// Validator checks with fictional text only (no Ollama call).
import assert from 'node:assert/strict';
import { validate, internalTerms, responsibilities, geminiRequest } from './ai-cover-letter.mjs';

const internal = internalTerms({ verified_not_on_current_cv: { skills: { web: ['React', 'SQL detail: PostgreSQL'] }, tools: ['Git', 'Docker'] } });
assert.deepEqual(internal, ['React', 'PostgreSQL', 'Git', 'Docker']);
const job = { company: 'Beispiel Handel GmbH', title: 'E-Mail-Marketing Manager',
  description: 'Wir sind ein familiengeführter Händler für Bürobedarf. Ihre Aufgaben: Planung und Versand von Newsletter-Kampagnen. Pflege der Verteiler im CRM.' };
const ctx = { job, internal, skills: ['Automatisierung mit n8n und Python', 'HTML-E-Mails'], privateValues: ['erika@example.org'], fixedWords: 62 };
const good = {
  job_reference: 'Planung und Versand von Newsletter-Kampagnen', company_evidence: '',
  opening: 'Die Planung und den Versand von Newsletter-Kampagnen finde ich spannend, weil dabei Technik und Inhalt eng zusammenkommen. Genau diese Verbindung reizt mich an der Stelle.',
  motivation: 'Mit n8n und Python automatisiere ich wiederkehrende Abläufe und arbeite gern strukturiert. In die Pflege der Verteiler im CRM möchte ich mich gezielt einarbeiten, um Kampagnen sauber und zuverlässig vorzubereiten.',
};
const v = validate(good, ctx);
assert.equal(v.errors, 0, JSON.stringify(v.issues));
assert.ok(v.issues.some(i => i.id === 'tool_framed_as_learning'), 'CRM framed as learning is review, not error');
assert.equal(v.words, wordCount(good) + 62);
function wordCount(o) { return `${o.opening} ${o.motivation}`.split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length; }

const ids = motivation => validate({ ...good, motivation }, ctx).issues.filter(i => i.level === 'error').map(i => i.id);
const pad = ' Diese Aufgabe passt gut zu meinem Profil und meinen Interessen im Bereich Marketing und Technik.';
assert.ok(ids('Ich habe bereits Erfahrung mit Newsletter-Kampagnen gesammelt.' + pad).includes('experience_claim'));
assert.ok(ids('Mit Brevo und dem CRM arbeite ich sicher und routiniert jeden Tag.' + pad).includes('unapproved_tool_claim'));
assert.ok(ids('Mit React und Docker baue ich gern kleine Werkzeuge für das Team.' + pad).includes('internal_only_fact'));
assert.ok(ids('Ich steigerte die Öffnungsrate um 30 Prozent im Vergleich.' + pad).includes('percent_or_figure'));
assert.ok(ids('Mein Deutsch ist auf B1-Niveau und ich lerne jeden Tag weiter.' + pad).includes('cefr_level'));
assert.ok(ids('Schreiben Sie mir an erika@example.org für weitere Fragen.' + pad).includes('private_contact_value'));
assert.ok(ids('Ich freue mich auf dich und dein Team in der Zentrale.' + pad).includes('informal_address'));
assert.ok(ids('Zu kurz.').includes('motivation_word_count'));
assert.ok(validate({ ...good, job_reference: 'erfundene Aufgabe' }, ctx).issues.some(i => i.id === 'job_reference_not_in_posting'));
assert.ok(validate({ ...good, company_evidence: 'Marktführer in Europa' }, ctx).errors > 0, 'invented company evidence');
assert.ok(validate({ ...good, motivation: good.motivation + ' Ihr Unternehmen ist führend.' }, ctx).issues.some(i => i.level === 'error' && i.id === 'company_statement_without_evidence'));
assert.ok(ids('Damit möchte ich die Kundenzufriedenheit nachhaltig steigern.' + pad).includes('achievement_claim'));
assert.equal(validate({ ...good, company_evidence: 'familiengeführter Händler für Bürobedarf' }, ctx).errors, 0);
assert.ok(!ids('Effizienzsteigerung durch KI-Tools interessiert mich an dieser Rolle sehr.' + pad).includes('achievement_claim'));
assert.ok(ids('Als erfahrener E-Mail-Marketing-Manager bringe ich viel mit.' + pad).includes('manager_or_title_claim'));
assert.ok(ids('Ich optimiere E-Mail-Kampagnen und steigere die Zustellbarkeit.' + pad).includes('current_email_work'));
assert.ok(ids('Damit steigere ich die Effizienz im Marketing deutlich.' + pad).includes('achievement_claim'));
assert.ok(!ids('Die Stelle als E-Mail-Marketing-Manager reizt mich, weil sie Technik und Inhalt verbindet.' + pad).includes('manager_or_title_claim'));

// Sanitizer: only task/profile bullets; intro, benefits, links, e-mails and phone numbers are dropped.
const desc = 'Wir sind toll. Bewirb dich unter jobs@x.de ## Deine Aufgaben: - Versand von Newsletter-Kampagnen planen - Kontakt: +49 170 1234567 ## Dein Profil: - Erste Erfahrung mit HTML-Templates ## Benefits - Obstkorb und Dienstrad https://x.de';
assert.equal(responsibilities(desc), '- Versand von Newsletter-Kampagnen planen\n- Erste Erfahrung mit HTML-Templates');
const req = JSON.stringify(geminiRequest([{ content: 'sys' }, { content: 'user' }], { type: 'object' }));
assert.ok(!/key|GEMINI_API_KEY/i.test(req) && req.includes('"thinkingLevel":"minimal"'), 'request body never carries the key');
console.log('ai-cover-letter validator tests ok');
