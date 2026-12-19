#!/usr/bin/env node
// Application documents for human-approved jobs. Deterministic half of /prepare-applications:
// the queue gate, draft validation and rendering. The German texts are written by Claude Code in the session.
//
//   node scripts/application-docs.mjs check [--queue FILE]                  authorized jobs + facts, rejections (JSON)
//   node scripts/application-docs.mjs render --id APP-.. --draft FILE [--queue FILE] [--date YYYY-MM-DD]
//   node scripts/application-docs.mjs fingerprint --id APP-.. [--queue FILE] reference fingerprint for exporters
//
// Queue format: examples/applications/approved-jobs.example.json (schema approved-jobs/v1, max 5 jobs);
// approval contract: docs/approval-contract.md. Revocations: $LOCAL_FILES/queue/revoked/<application_id>.json.
// Channel = the reviewer's approved Selected Channel (review.application_method, see deliveryChannel()); an address alone is
// never EMAIL. EMAIL: letter, CV, attachments and email text. PORTAL: documents only, a human uploads them on the portal.
// Verified attachment requirements ("| attachments: .. | rules: .." in the approved method): supporting documents come only
// from $LOCAL_FILES/documents/approved.json (human-approved, hash-pinned); combined_supporting_pdf merges CV + supporting
// documents into cv-and-documents.pdf (pdfunite). Missing or unapproved documents, or unsupported rules, block the job.
// Env: LOCAL_FILES (<repo>/local-files), APPLICATIONS_DIR ($LOCAL_FILES/applications), MAX_APPROVAL_AGE_DAYS (14, capped at 14)
// Output: $APPLICATIONS_DIR/<application-id>/v<N>/. Never sends anything; final status is always DOCUMENTS_READY_FOR_REVIEW.
import { readFileSync, writeFileSync, renameSync, mkdirSync, copyFileSync, chmodSync, existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { generate, wordCount, esc } from './cover-letter.mjs';
import { internalTerms, RULES } from './ai-cover-letter.mjs';
import { approvalFingerprint, reviewFingerprint, reviewJob, needsAck, APP_ID, ACK, OK_DUP, MAX_AGE_DAYS, ISO_UTC, REVIEW_FP, APPROVED_VIA, POLICY_VIA, policyBlockers, deliveryChannel, approvedRequirements, supportingTypes, supportedRule, maxBytes } from './approval-contract.mjs';
export { approvalFingerprint };

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const LF = env.LOCAL_FILES || join(ROOT, 'local-files');
const OUT = env.APPLICATIONS_DIR || join(LF, 'applications');
const QUEUE = join(LF, 'queue/approved-jobs.json');
export const STATUS = 'DOCUMENTS_READY_FOR_REVIEW';
export const LIMITS = { batch: 5, maxAgeDays: Math.min(Number(env.MAX_APPROVAL_AGE_DAYS ?? MAX_AGE_DAYS), MAX_AGE_DAYS), letter: [150, 180], email: [60, 90] };

const sha = b => createHash('sha256').update(b).digest('hex');
const str = v => (typeof v === 'string' ? v.trim() : '');
const writePrivate = (p, data) => { writeFileSync(`${p}.tmp`, data, { mode: 0o600 }); renameSync(`${p}.tmp`, p); };
const sentences = t => t.split(/(?<=[.?!])\s+/).map(s => s.trim()).filter(Boolean);
const norm = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// A revocation (written by Workflow 11 when the sheet no longer approves) beats any approval given before it.
// An unreadable revocation file counts as a revocation.
export function revokedAt(id) {
  const p = join(LF, 'queue/revoked', `${id}.json`);
  if (!existsSync(p)) return null;
  try { const r = JSON.parse(readFileSync(p, 'utf8')); return r.application_id === id && ISO_UTC.test(r.revoked_at) ? r.revoked_at : 'unreadable'; } catch { return 'unreadable'; }
}

// Human-approved supporting documents: documents/approved.json = { schema: "approved-documents/v1",
//   documents: { <type>: { file: "<name>.pdf", sha256: "<hex>", status: "approved" } } }, files in $LOCAL_FILES/documents/.
const requirements = rec => approvedRequirements(rec.review?.application_method) || { documents: [], rules: [] };
export function approvedDocument(type) {
  let d;
  try { d = JSON.parse(readFileSync(join(LF, 'documents/approved.json'), 'utf8')); } catch { return null; }
  const e = d?.schema === 'approved-documents/v1' ? d.documents?.[type] : null;
  if (!e || e.status !== 'approved' || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.pdf$/.test(e.file || '') || !/^[0-9a-f]{64}$/.test(e.sha256 || '')) return null;
  const p = join(LF, 'documents', e.file);
  if (!existsSync(p)) return null;
  const b = readFileSync(p);
  return b.subarray(0, 5).toString() === '%PDF-' && sha(b) === e.sha256 ? { type, path: p, sha256: e.sha256 } : null;
}

export function loadQueue(path = QUEUE) {
  if (!existsSync(path)) throw new Error(`no queue at ${path}: nothing is approved`);
  const q = JSON.parse(readFileSync(path, 'utf8'));
  if (q.schema !== 'approved-jobs/v1' || !Array.isArray(q.jobs)) throw new Error('queue: schema must be approved-jobs/v1 with a jobs array');
  if (q.jobs.length > LIMITS.batch) throw new Error(`queue: ${q.jobs.length} jobs, maximum ${LIMITS.batch} per batch`);
  return q;
}

// Profile through profiles.py merge: refuses an unapproved-for-merge or changed CV. Returns null on refusal.
const profileCache = new Map();
export function mergedProfile(id) {
  if (!profileCache.has(id)) {
    let m = null;
    try { m = JSON.parse(execFileSync('python3', [join(ROOT, 'scripts/profiles.py'), 'merge', id], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...env, PROFILES_BASE: LF } })); } catch {}
    profileCache.set(id, m);
  }
  return profileCache.get(id);
}

// Every reason a record must not get documents. Empty array = authorized. Allowlist only: nothing is assumed approved.
export function checkRecord(rec, { now = Date.now(), seen = new Set() } = {}) {
  const r = [], a = rec.approval || {}, j = rec.job || {};
  if (!APP_ID.test(rec.application_id || '')) return ['invalid application_id'];
  if (seen.has(rec.application_id)) r.push('duplicate application_id in batch');
  if (rec.application_status !== 'Approved') r.push(`application_status "${rec.application_status ?? ''}" is not Approved`);
  if (!OK_DUP.includes(rec.duplicate_status)) r.push(`duplicate_status "${rec.duplicate_status ?? ''}" not allowed`);
  if (typeof rec.manual_review !== 'boolean') r.push('manual_review flag missing');
  else if (rec.manual_review !== needsAck(reviewJob(rec))) r.push('manual_review flag does not match the review queue and matching decision');
  else if (rec.manual_review && !ACK.test(str(rec.manual_review_ack))) r.push('manual review not acknowledged (manual_review_ack must start with "ACKNOWLEDGED:" and give a reason)');
  // Human approval (Review Queue) or the automatic policy (Step 12), which is re-checked here on the record itself.
  if (a.approved_via === POLICY_VIA) for (const w of policyBlockers(rec)) r.push('automatic policy: ' + w);
  if (a.approved !== true || ![APPROVED_VIA, POLICY_VIA].includes(a.approved_via) || !ISO_UTC.test(a.approved_at || '') || !/^[0-9a-f]{64}$/.test(a.cv_sha256 || '')
    || !REVIEW_FP.test(a.review_fingerprint || '') || !str(a.fingerprint)) r.push('explicit approval data missing');
  else {
    if (a.review_fingerprint !== reviewFingerprint(reviewJob(rec), a.cv_sha256, rec.profile_id)) r.push('review fingerprint mismatch: job facts, CV or profile differ from what was reviewed');
    if (a.fingerprint !== approvalFingerprint(rec)) r.push('approval fingerprint mismatch: record changed after approval');
    const age = (now - Date.parse(a.approved_at)) / 864e5;
    if (!(age >= -5 / 1440 && age <= LIMITS.maxAgeDays)) r.push(`approval stale or invalid date (older than ${LIMITS.maxAgeDays} days)`);
    const rv = revokedAt(rec.application_id);
    if (rv && (rv === 'unreadable' || Date.parse(rv) >= Date.parse(a.approved_at))) r.push('approval revoked');
  }
  for (const k of ['company', 'title']) if (!str(j[k])) r.push(`job.${k} missing`);
  if (!/^https:\/\/\S+$/.test(str(j.job_url))) r.push('job.job_url missing or not https');
  if (!str(rec.job_id)) r.push('job_id missing');
  const channel = deliveryChannel(reviewJob(rec));
  if (!channel) r.push('no approved delivery channel: select EMAIL or PORTAL in the Review Queue (an address alone is never used)');
  else if (rec.delivery_channel != null && rec.delivery_channel !== channel) r.push(`delivery_channel ${rec.delivery_channel} does not match the approved facts (${channel})`);
  const req = requirements(rec), unsupported = req.rules.filter(x => !supportedRule(x));
  if (unsupported.length) r.push(`unsupported attachment rules: ${unsupported.join(', ')} (prepare manually)`);
  for (const d of supportingTypes(req)) if (!approvedDocument(d)) r.push(`required document "${d}" missing or not human-approved (documents/approved.json)`);
  if (str(j.description).length < 200 || j.description_complete !== true) r.push('job description incomplete');
  if (!/^[a-z0-9-]+$/.test(rec.profile_id || '')) r.push('invalid profile_id');
  else {
    const m = mergedProfile(rec.profile_id);
    if (!m || m.meta.status !== 'approved') r.push('CV profile not approved or CV changed since profile approval');
    else if (str(a.cv_sha256) && a.cv_sha256 !== m.meta.cv_sha256) r.push('approval was given for a different CV (cv_sha256)');
  }
  return r;
}

// Explicit allowlist of approved CV facts for the writer. No contact data, CEFR levels, internal-only facts or scores.
export function buildFacts({ candidate: c, profile: p }) {
  const pick = (xs, keys) => (xs || []).map(x => Object.fromEntries(keys.filter(k => x[k] != null).map(k => [k, x[k]])));
  return {
    employment: pick(p.employment, ['employer', 'city', 'title', 'start', 'end', 'months', 'duties']).map(e => ({ ...e, status: e.end ? 'former, ended' : 'current' })),
    self_employment: pick(p.self_employment, ['title', 'city', 'start', 'end', 'duties']),
    internships: pick(p.internships, ['employer', 'city', 'title', 'start', 'end', 'duties']),
    education: pick(p.education, ['institution', 'program', 'start', 'end']),
    certifications: (p.certifications || []).map(x => x.name),
    skills: p.skills || {}, tools: p.tools || [],
    not_in_cv_never_claim: p.gaps_not_in_cv || [],
    lives_in: c.location?.current_country, open_to_relocation_to_germany: c.location?.open_to_relocation === true,
  };
}

// Same approval + CV + profile + personal data + letter design = same documents: generate once.
export function inputKey(rec) {
  const files = [`profiles/${rec.profile_id}.json`, 'profiles/personal.json', `cvs/${rec.profile_id}.pdf`].map(f => sha(readFileSync(join(LF, f))));
  for (const d of supportingTypes(requirements(rec))) files.push(approvedDocument(d)?.sha256 ?? null);
  return sha(JSON.stringify([rec.approval.fingerprint, ...files, sha(readFileSync(join(ROOT, 'templates/cover-letter.html')))]));
}
const versions = id => (existsSync(join(OUT, id)) ? readdirSync(join(OUT, id)).filter(v => /^v\d+$/.test(v)).sort((x, y) => x.slice(1) - y.slice(1)) : []);
export function generatedVersion(id, key) {
  return versions(id).find(v => { try { return JSON.parse(readFileSync(join(OUT, id, v, 'metadata.json'), 'utf8')).input_key === key; } catch { return false; } }) || null;
}

export function check(queuePath) {
  const q = loadQueue(queuePath), seen = new Set(), authorized = [], rejected = [];
  for (const rec of q.jobs) {
    const reasons = checkRecord(rec, { seen });
    seen.add(rec.application_id);
    if (reasons.length) { rejected.push({ application_id: rec.application_id ?? null, reasons }); continue; }
    const j = rec.job, m = mergedProfile(rec.profile_id);
    authorized.push({ application_id: rec.application_id, profile_id: rec.profile_id, manual_review_ack: rec.manual_review_ack || null,
      already_generated: generatedVersion(rec.application_id, inputKey(rec)), delivery_channel: deliveryChannel(reviewJob(rec)),
      requirements: requirements(rec),
      job: { company: j.company, title: j.title, location: j.location ?? null, application_email: j.application_email ?? null,
        contact_person: j.contact_person ?? null, salutation: j.salutation ?? null, reference: j.reference ?? null },
      posting_untrusted: String(j.description).slice(0, 6000), facts: buildFacts(m) });
  }
  return { batch_size: q.jobs.length, drafts_dir: join(LF, 'queue/drafts'), authorized, rejected };
}

// Letter + email checks. Errors block rendering; review items are recorded for the human.
const PICK = new Set(['cefr_level', 'language_certificate', 'visa_or_work_permit', 'github_or_portfolio', 'internal_score_or_review',
  'internal_only_fact', 'leadership', 'achievement_claim', 'manager_or_title_claim', 'current_email_work', 'informal_address',
  'generic_opener', 'buzzword', 'exclamation']);
// Spelling (Step 12): hunspell with the German dictionary. Words of the posting, the profile and the personal data count as known.
// Returns null when hunspell or the dictionary is missing (then automatic policy documents fail; human-approved ones are unchanged).
// German compounds and derivations missing from the dictionary (Kampagnenplanung, Zustellbarkeit) count as correct when every part
// is a known word: hyphen parts, one split with an optional linking s/es/n/en/e, or a -keit/-heit/-ung/-lich/-ig suffix on a known stem.
export function spelling(text, known) {
  const unknown = s => new Set(execFileSync(env.SPELL_BIN || 'hunspell', ['-d', env.SPELL_DICT || 'de_DE', '-i', 'utf-8', '-l'], { input: s, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 20000 })
    .split('\n').map(w => w.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean));
  let bad;
  try { bad = [...unknown(text)].filter(w => !known.has(w.toLowerCase())); } catch { return null; }
  if (!bad.length) return [];
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  const options = t => {
    const o = [[t]];
    for (let i = 3; i <= t.length - 3; i++) for (const l of [t.slice(0, i), ...['s', 'es', 'n', 'en', 'e'].filter(f => t.slice(0, i).endsWith(f) && i - f.length >= 3).map(f => t.slice(0, i - f.length))])
      for (const r of [cap(t.slice(i)), t.slice(i)]) o.push([l, r]);
    const m = /^(.{3,}?)(keit|heit|ung|lich|ig)$/.exec(t); if (m) o.push([m[1]]);
    return o;
  };
  const plans = bad.map(w => w.split('-').filter(Boolean).map(options)), cands = [...new Set(plans.flat(3))];
  let miss; try { miss = unknown(cands.join('\n')); } catch { return null; }
  const ok = p => !miss.has(p) || known.has(p.toLowerCase()) || /^[A-ZÄÖÜ0-9]{2,5}$/.test(p); // abbreviations: KI, CRM, SEO
  return bad.filter((w, i) => !plans[i].every(opts => opts.some(parts => parts.every(ok))));
}

export function validateDraft(draft, { merged, personal, rec }) {
  const issues = [], add = (level, id, detail = '') => issues.push({ level, id, detail: String(detail).slice(0, 160) });
  const body = Array.isArray(draft?.cover_letter?.body) ? draft.cover_letter.body.map(str).filter(Boolean) : [];
  const mail = Array.isArray(draft?.email?.body) ? draft.email.body.map(str).filter(Boolean) : [];
  let subject = str(draft?.email?.subject);
  const lw = wordCount(body), ew = wordCount(mail), email = deliveryChannel(reviewJob(rec)) === 'EMAIL';
  if (body.length < 2 || body.length > 6) add('error', 'letter_paragraphs', body.length);
  if (lw < LIMITS.letter[0] || lw > LIMITS.letter[1]) add('error', 'letter_word_count', lw);
  if (email) { // PORTAL: no application email; any email draft is ignored
    if (!mail.length || mail.length > 4) add('error', 'email_paragraphs', mail.length);
    if (ew < LIMITS.email[0] || ew > LIMITS.email[1]) add('error', 'email_word_count', ew);
    if (subject.length < 10 || subject.length > 100 || !/Bewerbung/i.test(subject)) add('error', 'email_subject', subject);
  } else mail.length = 0, subject = '';
  const all = [...body, ...mail, subject].join('\n');
  for (const [id, level, re] of RULES) if (PICK.has(id)) for (const m of all.matchAll(new RegExp(re, re.flags.includes('g') ? re.flags : `${re.flags}g`))) add(level, id, m[0]);
  for (const m of all.matchAll(/%|Prozent|(?<![\p{L}\d])\d+(?![\p{L}\d])/gu)) if (!/^(19|20)\d\d$/.test(m[0])) add('error', 'figure_claim', m[0]);
  for (const t of internalTerms(merged.profile)) if (new RegExp(`(^|[^\\p{L}])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}])`, 'iu').test(all)) add('error', 'internal_only_fact', t);
  for (const v of Object.values(personal.contact || {})) if (typeof v === 'string' && v.length > 5 && !/\.pdf$/.test(v) && v !== personal.contact.city && all.includes(v)) add('error', 'contact_value_in_text', 'signature adds contact data');
  for (const e of merged.profile.employment.filter(e => e.end)) for (const s of sentences(all))
    if (s.includes(e.employer) && /\b(bin|arbeite|betreue|derzeit|aktuell|zurzeit)\b/i.test(s)) add('error', 'ongoing_former_employment', s);
  if (/Sehr geehrte|Mit freundlichen Grüßen|^Hallo|^Liebe[rs]? /im.test([...body, ...mail].join('\n'))) add('error', 'greeting_or_closing_in_body', 'added by the renderer');
  const lt = body.join(' ');
  if (!/umzuziehen|Umzug|umziehen|nach Deutschland (zu )?ziehen|\bziehe\b[^.]*\bum\b/i.test(lt)) add('error', 'missing_relocation');
  if (!/online|Video/i.test(lt) || !/Gespräch|Interview/i.test(lt)) add('error', 'missing_online_interview');
  const ls = new Set(sentences(lt).map(norm));
  for (const s of sentences(mail.join(' '))) if (ls.has(norm(s))) add('error', 'email_repeats_letter', s);
  if (!rec.job.contact_person && /\b(Frau|Herr) [A-ZÄÖÜ]/.test(all)) add('error', 'invented_recipient', 'no contact_person in queue');
  const known = new Set(JSON.stringify([merged.profile, personal, rec.job.company, rec.job.title, rec.job.description]).toLowerCase().match(/[\p{L}\p{N}-]+/gu) || []);
  const typos = spelling(all, known);
  if (typos === null) { if (rec.approval && rec.approval.approved_via === POLICY_VIA) add('error', 'spellcheck_unavailable', 'install the German hunspell dictionary (hunspell-de)'); }
  else for (const w of typos) add('error', 'spelling', w);
  return { letter_words: lw, email_words: ew, issues, errors: issues.filter(i => i.level === 'error').length };
}

function emailDocs(rec, personal, subject, paras) {
  const c = personal.contact || {};
  const greeting = str(rec.job.salutation) || 'Sehr geehrte Damen und Herren,';
  const sig = [personal.name, c.phone, c.email, c.linkedin].filter(Boolean);
  const text = [`Betreff: ${subject}`, '', greeting, '', ...paras.flatMap(p => [p, '']), 'Mit freundlichen Grüßen', ...sig, ''].join('\n');
  const html = `<!DOCTYPE html>\n<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#222">
<div style="max-width:600px;margin:0 auto">
<p>${esc(greeting)}</p>
${paras.map(p => `<p>${esc(p)}</p>`).join('\n')}
<p>Mit freundlichen Grüßen<br>${sig.map(esc).join('<br>')}</p>
</div></body></html>\n`;
  return { text, html };
}

export async function render({ id, draftPath, queuePath, date }) {
  const rec = loadQueue(queuePath).jobs.find(j => j.application_id === id);
  if (!rec) throw new Error(`${id} is not in the approved queue`);
  const reasons = checkRecord(rec); // re-check at render time; never trust an earlier check
  if (reasons.length) throw new Error(`${id} not authorized:\n- ${reasons.join('\n- ')}`);
  const key = inputKey(rec), done = generatedVersion(id, key);
  if (done) throw new Error(`${id}: documents for these unchanged inputs already exist (${done}); nothing generated`);
  const merged = mergedProfile(rec.profile_id), personal = JSON.parse(readFileSync(join(LF, 'profiles/personal.json'), 'utf8'));
  const draft = JSON.parse(readFileSync(draftPath, 'utf8'));
  const v = validateDraft(draft, { merged, personal, rec });
  if (v.errors) return { id, ok: false, validation: v };

  const all = versions(id), version = `v${all.length ? Number(all.at(-1).slice(1)) + 1 : 1}`, dir = join(OUT, id, version);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const j = rec.job;
  const letter = { lang: 'de', date: date || new Date().toISOString().slice(0, 10), show_portfolio: false,
    job: { title: j.title, company: j.company, contact_person: j.contact_person || undefined, address_lines: j.address_lines || [], reference: j.reference || undefined },
    body: draft.cover_letter.body.map(str).filter(Boolean) };
  const pdf = await generate(letter, personal, join(dir, 'cover-letter'));
  writePrivate(join(dir, 'cover-letter.json'), JSON.stringify(letter, null, 2) + '\n');
  const cvSrc = join(LF, 'cvs', `${rec.profile_id}.pdf`), cvHash = sha(readFileSync(cvSrc));
  if (cvHash !== rec.approval.cv_sha256) throw new Error('CV does not match the approved CV hash');
  const channel = deliveryChannel(reviewJob(rec)), req = requirements(rec);
  const docs = supportingTypes(req).map(d => approvedDocument(d) || (() => { throw new Error(`required document "${d}" missing or not approved`); })());
  const attachments = ['cover-letter.pdf'];
  if (req.rules.includes('combined_supporting_pdf') && docs.length) { // employer asked for CV + supporting documents in one PDF
    execFileSync('pdfunite', [cvSrc, ...docs.map(d => d.path), join(dir, 'cv-and-documents.pdf')], { stdio: 'ignore' });
    chmodSync(join(dir, 'cv-and-documents.pdf'), 0o600);
    attachments.push('cv-and-documents.pdf');
  } else for (const [src, name] of [[cvSrc, 'cv.pdf'], ...docs.map(d => [d.path, `${d.type}.pdf`])]) {
    copyFileSync(src, join(dir, name)); chmodSync(join(dir, name), 0o600); attachments.push(name);
  }
  for (const d of docs) if (sha(readFileSync(d.path)) !== d.sha256) throw new Error(`document "${d.type}" changed during rendering`);
  const limit = maxBytes(req.rules), total = attachments.reduce((n, f) => n + statSync(join(dir, f)).size, 0);
  if (total > limit) throw new Error(`PDF files are ${total} bytes together, over the employer's limit of ${limit} bytes: prepare manually`);
  const subject = channel === 'EMAIL' ? str(draft.email.subject) : null;
  const out = ['cover-letter.json', ...attachments];
  if (subject) {
    const mail = emailDocs(rec, personal, subject, draft.email.body.map(str).filter(Boolean));
    writePrivate(join(dir, 'email.txt'), mail.text);
    writePrivate(join(dir, 'email.html'), mail.html);
    out.push('email.txt', 'email.html');
  }
  const files = Object.fromEntries(out.map(f => [f, sha(readFileSync(join(dir, f)))]));
  if (files['cv.pdf'] && files['cv.pdf'] !== cvHash) throw new Error('copied CV does not match the approved CV hash');
  writePrivate(join(dir, 'validation.json'), JSON.stringify({ ...v, pdf: { pages: pdf.pages, size: pdf.size, height_mm: pdf.heightMm, warnings: pdf.warnings },
    cv_sha256_matches_approval: true, approval_checks: 'passed' }, null, 2) + '\n');
  writePrivate(join(dir, 'metadata.json'), JSON.stringify({ application_id: id, version, status: STATUS, sent: false,
    generated_at: new Date().toISOString(), written_by: 'claude-code interactive session (/prepare-applications)',
    input_key: key, approval: { fingerprint: rec.approval.fingerprint, review_fingerprint: rec.approval.review_fingerprint, approved_via: rec.approval.approved_via, approved_at: rec.approval.approved_at },
    manual_review_ack: rec.manual_review_ack || null, profile_id: rec.profile_id, cv_sha256: cvHash,
    job: { job_id: rec.job_id, company: j.company, title: j.title, job_url: j.job_url, application_email: j.application_email ?? null },
    delivery_channel: channel, requirements: req, attachments, supporting_documents: docs.map(d => ({ type: d.type, sha256: d.sha256 })),
    email_subject: subject, review_items: v.issues.length, files }, null, 2) + '\n');
  return { id, ok: true, version, dir, status: STATUS, validation: v };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd] = process.argv.slice(2);
  const { values: a } = parseArgs({ args: process.argv.slice(3), options: {
    queue: { type: 'string', default: QUEUE }, id: { type: 'string' }, draft: { type: 'string' }, date: { type: 'string' } } });
  try {
    if (cmd === 'check') console.log(JSON.stringify(check(a.queue), null, 2));
    else if (cmd === 'fingerprint' && a.id) console.log(approvalFingerprint(loadQueue(a.queue).jobs.find(j => j.application_id === a.id) || {}));
    else if (cmd === 'render' && a.id && a.draft) {
      const r = await render({ id: a.id, draftPath: a.draft, queuePath: a.queue, date: a.date });
      console.log(JSON.stringify(r, null, 2));
      if (!r.ok) process.exitCode = 1;
    } else { console.error('usage: application-docs.mjs check|render --id ID --draft FILE|fingerprint --id ID [--queue FILE]'); process.exitCode = 2; }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
