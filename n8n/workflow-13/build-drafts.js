// SHA-256 over raw bytes (pure JS).
function sha256Bytes(data) {
  const K = [], H = [];
  let p = 0;
  for (let n = 2; p < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (!prime) continue;
    if (p < 8) H[p] = (Math.pow(n, 1 / 2) * 4294967296) | 0;
    K[p++] = (Math.pow(n, 1 / 3) * 4294967296) | 0;
  }
  const len = data.length, total = Math.ceil((len + 9) / 64) * 64, bytes = new Uint8Array(total);
  bytes.set(data); bytes[len] = 0x80;
  const hi = Math.floor(len / 0x20000000), lo = (len * 8) >>> 0;
  for (let i = 0; i < 4; i++) { bytes[total - 8 + i] = (hi >>> (24 - 8 * i)) & 255; bytes[total - 4 + i] = (lo >>> (24 - 8 * i)) & 255; }
  const r = (x, n) => (x >>> n) | (x << (32 - n)), w = new Array(64);
  for (let o = 0; o < total; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = (bytes[o + 4 * i] << 24) | (bytes[o + 4 * i + 1] << 16) | (bytes[o + 4 * i + 2] << 8) | bytes[o + 4 * i + 3];
    for (let i = 16; i < 64; i++) {
      const s0 = r(w[i - 15], 7) ^ r(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = r(w[i - 2], 17) ^ r(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    [a, b, c, d, e, f, g, h].forEach((v, i) => { H[i] = (H[i] + v) | 0; });
  }
  return H.map(v => (v >>> 0).toString(16).padStart(8, '0')).join('');
}

// MIME helpers (RFC 2047 UTF-8 headers, base64 parts, base64url raw message).
function encodeHeader(s) {
  s = String(s);
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const words = [];
  let cur = '';
  for (const ch of s) {
    if (Buffer.byteLength(cur + ch, 'utf8') > 45) { words.push(cur); cur = ''; }
    cur += ch;
  }
  if (cur) words.push(cur);
  return words.map(w => '=?UTF-8?B?' + Buffer.from(w, 'utf8').toString('base64') + '?=').join('\r\n ');
}
function decodeHeader(s) {
  return String(s).replace(/\?=\s+=\?/g, '?==?').replace(/=\?UTF-8\?B\?([^?]*)\?=/gi, (m, b) => Buffer.from(b, 'base64').toString('utf8'));
}
function b64(buf) { return buf.toString('base64').replace(/.{76}(?=.)/g, '$&\r\n'); }
function buildMime(m) {
  const id = sha256Bytes(Buffer.from(m.key + '|' + m.subject, 'utf8')).slice(0, 16), mixed = 'mixed_' + id, alt = 'alt_' + id;
  const lines = ['To: ' + m.to, 'Subject: ' + encodeHeader(m.subject), 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="' + mixed + '"', '',
    '--' + mixed, 'Content-Type: multipart/alternative; boundary="' + alt + '"', '',
    '--' + alt, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(Buffer.from(m.text, 'utf8')),
    '--' + alt, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(Buffer.from(m.html, 'utf8')),
    '--' + alt + '--'];
  for (const a of m.attachments) lines.push('--' + mixed, 'Content-Type: application/pdf; name="' + a.name + '"', 'Content-Disposition: attachment; filename="' + a.name + '"',
    'Content-Transfer-Encoding: base64', '', b64(Buffer.from(a.b64, 'base64')));
  lines.push('--' + mixed + '--', '');
  const mime = lines.join('\r\n');
  return { mime, raw: Buffer.from(mime, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') };
}

// Build Drafts (Workflow 13): validates the source documents and builds MIME drafts for Gmail users.drafts.create.
// Never sends: no messages.send, no drafts.send anywhere in this workflow.
const cfg = $('Configuration').first().json;
if (cfg.automatic_sending !== false) throw new Error('automatic_sending must stay false: this workflow only creates drafts.');
if (!['TEST', 'REAL'].includes(cfg.mode)) throw new Error('Configuration.mode must be TEST or REAL.');
const READY = 'DOCUMENTS_READY_FOR_REVIEW', ATT = ['cover-letter.pdf', 'cv.pdf'], BODY = ['email.txt', 'email.html'];
const EMAIL_RE = /^[^\s@<>()",;:]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;
const sha = s => sha256Bytes(Buffer.from(s, 'utf8'));
const files = n => $(n).first().json.files || [];
const groupByDir = list => { const m = new Map(); for (const x of list) { if (!m.has(x.dir)) m.set(x.dir, {}); m.get(x.dir)[x.name] = x; } return m; };

const VERIFIED_MAX_DAYS = 14;
// Same document rules as Workflow 12: attachments = metadata.attachments (legacy versions: cover letter + CV); supporting documents
// count only when the renderer recorded them as human-approved, as <type>.pdf or inside cv-and-documents.pdf.
const attachmentsOf = md => (md && Array.isArray(md.attachments) ? md.attachments : ATT);
function uncovered(req, md, files) {
  const att = attachmentsOf(md), has = n => att.includes(n) && !!files[n], combined = has('cv-and-documents.pdf');
  const sup = new Set(((md && md.supporting_documents) || []).map(d => d && d.type));
  const miss = req.documents.filter(d => d === 'cover_letter' ? !has('cover-letter.pdf') : d === 'cv' ? !(has('cv.pdf') || combined) : !(sup.has(d) && (has(d + '.pdf') || combined)));
  if (req.rules.includes('combined_supporting_pdf') && sup.size && !combined) miss.push('CV and supporting documents as one PDF');
  const limit = Math.min(...req.rules.map(r => /^max_size_(\d+)kb$/.exec(r)).filter(Boolean).map(m => m[1] * 1000));
  if (limit < Infinity && !(att.reduce((n, a) => n + (files[a] ? files[a].bytes : 0), 0) <= limit)) miss.push('PDF files within the employer limit of ' + limit + ' bytes');
  return miss;
}
// Real jobs: only Workflow 12 delivery records (delivery-prepared/v1), re-validated against the current files.
function evaluateReal(rec, byDir, ctx) {
  const id = String(rec.application_id || ''), ver = String(rec.version || '');
  const out = { source: 'REAL', application_id: id, version: ver, key: id + '-' + ver, reasons: [] };
  if (rec.route !== 'EMAIL_APPLICATION') { out.reasons.push('route ' + rec.route + ': portal and other non-e-mail applications are never drafted'); return out; }
  if (!/^APP-[A-Z0-9]{4,}$/.test(id) || !/^v\d+$/.test(ver)) { out.reasons.push('invalid application id or version'); return out; }
  const dir = ctx.appsDir + '/' + id + '/' + ver, f = byDir.get(dir) || {};
  const md = f['metadata.json'] && f['metadata.json'].json, da = f['document-approval.json'] && f['document-approval.json'].json;
  const pa = f['policy-approval.json'] && f['policy-approval.json'].json;
  if (!md) { out.reasons.push('metadata.json missing'); return out; }
  out.job = { company: (md.job && md.job.company) || '', title: (md.job && md.job.title) || '', job_url: (md.job && md.job.job_url) || '' };
  const d = rec.delivery || {}, to = String(d.to || '').trim(), att = attachmentsOf(md);
  if (md.delivery_channel && md.delivery_channel !== 'EMAIL') out.reasons.push('documents were generated for ' + md.delivery_channel + ', not for an e-mail application');
  if (!to) out.reasons.push('recipient missing');
  else if (!EMAIL_RE.test(to)) out.reasons.push('recipient is not a valid e-mail address');
  else if (to !== String((md.job && md.job.application_email) || '')) out.reasons.push('recipient not verified: differs from the posting address in metadata');
  // Step 10H: only verified e-mail routes with every required attachment may become a draft.
  if (d.channel !== 'EMAIL' || !Array.isArray(d.required_documents)) out.reasons.push('delivery record has no verified e-mail channel');
  else {
    const age = (Date.now() - Date.parse(d.verified_on)) / 864e5, lacking = uncovered({ documents: d.required_documents, rules: d.required_rules || [] }, md, f);
    if (!(age >= -1 && age <= VERIFIED_MAX_DAYS + 1)) out.reasons.push('verified e-mail is outdated');
    if (lacking.length) out.reasons.push('missing required attachments: ' + lacking.join(', '));
  }
  if (md.application_id !== id || md.version !== ver || md.status !== READY || md.sent !== false) out.reasons.push('metadata is not a ready, unsent document set for this application');
  for (const n of att.concat(BODY)) {
    if (!f[n]) out.reasons.push('missing document: ' + n);
    else if (!md.files || md.files[n] !== f[n].sha256) out.reasons.push('hash mismatch: ' + n);
  }
  if (JSON.stringify(d.attachments || []) !== JSON.stringify(att.map(n => dir + '/' + n))) out.reasons.push('delivery attachments differ from the validated documents');
  const daOk = da && da.application_id === id && da.version === ver && da.decision === 'APPROVED' && ISO_UTC.test(String(da.reviewed_at || '')) &&
    att.concat(BODY).every(n => f[n] && da.documents_sha256 && da.documents_sha256[n] === f[n].sha256);
  // Step 12: an automatic policy approval (Workflow 14 policy-approval.json, Workflow 12 AUTO_APPROVED) counts only while auto_policy_enabled.
  const paOk = !daOk && ctx.autoPolicy === true && rec.document_review_status === 'AUTO_APPROVED' && pa && pa.schema === 'policy-approval/v1' && pa.application_id === id &&
    pa.version === ver && pa.decision === 'AUTO_APPROVED' && pa.approval_fingerprint === (md.approval && md.approval.fingerprint) && ISO_UTC.test(String(pa.decided_at || '')) &&
    att.concat(BODY).every(n => f[n] && pa.documents_sha256 && pa.documents_sha256[n] === f[n].sha256);
  if (!daOk && !paOk) out.reasons.push('final document approval missing or invalid (document-approval.json or automatic policy-approval.json)');
  const rv = ctx.revoked.get(id);
  if (rv && String(rv.revoked_at) >= String((md.approval && md.approval.approved_at) || '')) out.reasons.push('approval revoked');
  if (!md.email_subject) out.reasons.push('subject missing');
  if (out.reasons.length) return out;
  out.ok = true;
  out.message = { to, subject: String(md.email_subject), text: f['email.txt'].text, html: f['email.html'].text,
    attachments: att.map(n => ({ name: n, b64: f[n].b64, sha256: f[n].sha256, bytes: f[n].bytes })) };
  return out;
}

// TEST mode: fictional applications-demo documents only, sent to the authenticated Gmail address as a draft.
function evaluateTest(f, me) {
  const out = { source: 'TEST', reasons: [] };
  const md = f['metadata.json'] && f['metadata.json'].json;
  if (!EMAIL_RE.test(me)) out.reasons.push('authenticated Gmail address unavailable');
  if (!md) { out.reasons.push('demo metadata.json missing'); return out; }
  out.application_id = md.application_id; out.version = md.version;
  for (const n of ATT.concat(BODY)) {
    if (!f[n]) out.reasons.push('missing demo document: ' + n);
    else if (md.files && md.files[n] && md.files[n] !== f[n].sha256) out.reasons.push('hash mismatch: ' + n);
  }
  for (const n of ATT) if (!md.files || !md.files[n]) out.reasons.push('no metadata hash for ' + n);
  if (out.reasons.length) return out;
  const note = 'TEST – fiktive Bewerbung des AI Job Application Agent. Bitte nicht senden.';
  out.key = 'TEST-' + sha(me + '|' + cfg.test_subject + '|' + ATT.map(n => f[n].sha256).join('|')).slice(0, 16);
  out.ok = true;
  out.message = { to: me, subject: String(cfg.test_subject), text: note + '\n\n' + f['email.txt'].text, html: '<p><strong>' + note + '</strong></p>\n' + f['email.html'].text,
    attachments: ATT.map(n => ({ name: n, b64: f[n].b64, sha256: f[n].sha256, bytes: f[n].bytes })) };
  return out;
}

// Real applications get one draft per application, whatever the document version; TEST drafts are per key.
const dupKey = x => (x.source === 'REAL' ? x.application_id : x.key);
function dupState(key, created, pending) { return created.has(key) ? 'DUPLICATE' : pending.has(key) ? 'BLOCKED' : 'NEW'; }

// ---------- Real run ----------
const me = String($('Get Gmail Profile').first().json.emailAddress || '').trim().toLowerCase();
const ledger = files('Load Draft Ledger');
if (ledger.some(x => x.parse_error)) throw new Error('A draft ledger file is unreadable: nothing created (an incomplete ledger could duplicate drafts).');
const created = new Set(ledger.filter(x => x.json && x.json.schema === 'gmail-draft/v1').map(x => dupKey(x.json)));
const pending = new Set(ledger.filter(x => x.json && x.json.schema === 'gmail-draft-pending/v1').map(x => dupKey(x.json)));
const byDir = groupByDir(files('Load Documents'));
let cands = [];
if (cfg.mode === 'TEST') {
  const dir = String(cfg.demo_dir).replace(/\/$/, '');
  if (!/\/applications-demo\//.test(dir + '/') || dir.startsWith(String(cfg.applications_dir).replace(/\/$/, '') + '/'))
    throw new Error('TEST mode must use the applications-demo folder, never real application documents.');
  cands = [evaluateTest(byDir.get(dir) || {}, me)];
} else {
  const revs = files('Load Revocations');
  if (revs.some(x => x.parse_error)) throw new Error('A revocation file is unreadable: nothing created.');
  const ctx = { autoPolicy: cfg.auto_policy_enabled === true, appsDir: String(cfg.applications_dir).replace(/\/$/, ''), revoked: new Map(revs.filter(x => x.json).map(x => [x.json.application_id, x.json])) };
  cands = files('Load Delivery Records').filter(x => x.json && x.json.schema === 'delivery-prepared/v1').map(x => evaluateReal(x.json, byDir, ctx));
}
// Daily limit (Step 12): drafts created or attempted today (cfg.timezone) count against daily_draft_limit; max_drafts caps one run.
const dayOf = t => { const d = new Date(t); return isNaN(d) ? null : new Intl.DateTimeFormat('en-CA', { timeZone: cfg.timezone || 'UTC' }).format(d); };
const today = dayOf(Date.now()), usedToday = new Set(ledger.filter(x => x.json && x.json.source === 'REAL' && (x.json.schema === 'gmail-draft/v1' ? dayOf(x.json.created_at) : dayOf(x.json.attempted_at)) === today).map(x => x.json.key)).size;
const daily = Math.max(0, Number(cfg.daily_draft_limit) || 0), max = Math.max(0, Math.min(Number(cfg.max_drafts) || 0, cfg.mode === 'TEST' ? Infinity : daily - usedToday)), plan = [], records = [];
for (const c of cands) {
  const r = { source: c.source, application_id: c.application_id || null, version: c.version || null, key: c.key || null, status: null, reasons: c.reasons.slice(),
    to: c.message ? c.message.to : null, subject: c.message ? c.message.subject : null };
  if (!c.ok) r.status = 'REJECTED';
  else if (/[\r\n]/.test(c.message.to + c.message.subject)) { r.status = 'REJECTED'; r.reasons.push('line break in recipient or subject'); }
  else {
    const st = dupState(dupKey(c), created, pending);
    if (st === 'DUPLICATE') { r.status = 'DUPLICATE'; r.reasons.push('draft already created for this application, or planned in this run (draft ledger)'); }
    else if (st === 'BLOCKED') { r.status = 'BLOCKED'; r.reasons.push('an earlier attempt has no ledger entry: check Gmail Drafts manually before removing the pending marker'); }
    else if (plan.length >= max) { r.status = 'OVER_LIMIT'; r.reasons.push('over the draft limit (max_drafts ' + cfg.max_drafts + ', daily_draft_limit ' + daily + ', created today ' + usedToday + ')'); }
    else {
      r.status = 'PLANNED';
      created.add(dupKey(c));
      const m = buildMime(Object.assign({ key: c.key }, c.message));
      plan.push({ key: c.key, source: c.source, application_id: c.application_id, version: c.version, job: c.job || null, to: c.message.to, subject: c.message.subject,
        text: c.message.text, html: c.message.html, attachments: c.message.attachments.map(a => ({ name: a.name, sha256: a.sha256, bytes: a.bytes })),
        raw: m.raw, mime_bytes: Buffer.byteLength(m.mime) });
    }
  }
  records.push(r);
}

// ---------- Self-tests (fictional, in memory; expected outcomes live in Test Oracle) ----------
const T = {};
{
  const SD = '/syn/applications', pdf = t => Buffer.from('%PDF-1.4 fictional ' + t, 'utf8');
  const mkFiles = (id, o = {}) => {
    const dir = SD + '/' + id + '/v1', f = {};
    const add = (n, buf, extra) => { f[n] = Object.assign({ dir, name: n, bytes: buf.length, sha256: sha256Bytes(buf) }, extra); };
    add('cover-letter.pdf', pdf('letter ' + id), { b64: pdf('letter ' + id).toString('base64') });
    const att = o.att || ATT;
    for (const n of att.filter(n => n !== 'cover-letter.pdf')) add(n, pdf(n + ' ' + id), { b64: pdf(n + ' ' + id).toString('base64') });
    add('email.txt', Buffer.from('Sehr geehrte Damen und Herren, …', 'utf8'), { text: 'Sehr geehrte Damen und Herren, …' });
    add('email.html', Buffer.from('<p>Sehr geehrte Damen und Herren, …</p>', 'utf8'), { text: '<p>Sehr geehrte Damen und Herren, …</p>' });
    const hashes = {}; for (const n of att.concat(BODY)) hashes[n] = f[n].sha256;
    if (o.badHash) hashes['cv.pdf'] = sha('tampered');
    f['metadata.json'] = { dir, name: 'metadata.json', json: { application_id: id, version: 'v1', status: READY, sent: false, email_subject: 'Bewerbung als E-Mail-Marketing-Manager (m/w/d)',
      approval: { approved_at: '2026-12-17T10:00:00Z', fingerprint: 'afp-syn' }, job: { application_email: 'jobs@fictional-company.example' }, files: hashes,
      ...(o.att && { attachments: att, delivery_channel: o.channel || 'EMAIL', supporting_documents: (o.sup || []).map(type => ({ type })) }) } };
    if (!o.noDa) { const ds = {}; for (const n of att.concat(BODY)) ds[n] = f[n].sha256; f['document-approval.json'] = { dir, name: 'document-approval.json', json: { application_id: id, version: 'v1', decision: 'APPROVED', reviewed_at: '2026-12-17T12:00:00Z', documents_sha256: ds } }; }
    if (o.policy) { const ds = {}; for (const n of att.concat(BODY)) ds[n] = o.policy === 'bad' ? sha('tampered') : f[n].sha256;
      f['policy-approval.json'] = { dir, name: 'policy-approval.json', json: { schema: 'policy-approval/v1', application_id: id, version: 'v1', decision: 'AUTO_APPROVED', policy: 'auto-policy/v1',
        approval_fingerprint: 'afp-syn', decided_at: '2026-12-17T12:00:00Z', documents_sha256: ds } }; }
    return [dir, f];
  };
  const recOf = (id, o = {}) => ({ schema: 'delivery-prepared/v1', application_id: id, version: 'v1', route: o.route || 'EMAIL_APPLICATION', document_review_status: o.drs || 'APPROVED',
    delivery: { channel: o.channel === undefined ? 'EMAIL' : o.channel, required_documents: o.docs || ['cover_letter', 'cv'], required_rules: o.rules || [], verified_on: o.on || new Date().toISOString().slice(0, 10), to: o.to === undefined ? 'jobs@fictional-company.example' : o.to, attachments: (o.att || ATT).map(n => SD + '/' + id + '/v1/' + n) } });
  const cases = { E1: [{}, {}], E2: [{}, { route: 'PORTAL_APPLICATION' }], E3: [{}, { to: null }], E4: [{}, { to: 'guess@fictional-company.example' }],
    E5: [{ noDa: true }, {}], E6: [{ badHash: true }, {}], E7: [{}, {}], E8: [{}, { docs: ['cover_letter', 'cv', 'certificates'] }], E9: [{}, { channel: null }], E10: [{}, { on: '2026-01-01' }],
    E11: [{ att: ['cover-letter.pdf', 'cv-and-documents.pdf'], sup: ['certificates'] }, { att: ['cover-letter.pdf', 'cv-and-documents.pdf'], docs: ['certificates', 'cover_letter', 'cv'], rules: ['combined_supporting_pdf'] }],
    E12: [{ att: ['cover-letter.pdf', 'cv.pdf', 'certificates.pdf'], sup: ['certificates'] }, { att: ['cover-letter.pdf', 'cv.pdf', 'certificates.pdf'], docs: ['certificates', 'cover_letter', 'cv'] }],
    E13: [{ att: ['cover-letter.pdf', 'cv.pdf'], channel: 'PORTAL' }, { att: ['cover-letter.pdf', 'cv.pdf'] }],
    E14: [{ att: ['cover-letter.pdf', 'cv.pdf', 'certificates.pdf'], sup: ['certificates'] }, { att: ['cover-letter.pdf', 'cv.pdf', 'certificates.pdf'], docs: ['certificates', 'cover_letter', 'cv'], rules: ['combined_supporting_pdf'] }],
    // Step 12 automatic policy: policy-approval.json instead of document-approval.json
    E15: [{ noDa: true, policy: 'ok' }, { drs: 'AUTO_APPROVED' }], E16: [{ noDa: true, policy: 'ok' }, { drs: 'AUTO_APPROVED' }],
    E17: [{ noDa: true, policy: 'bad' }, { drs: 'AUTO_APPROVED' }], E18: [{ noDa: true, policy: 'ok' }, { drs: 'PENDING_HUMAN_REVIEW' }] };
  const byDirS = new Map(Object.entries(cases).map(([t, [fo]]) => mkFiles('APP-SYN' + t, fo)));
  const ctxS = { autoPolicy: true, appsDir: SD, revoked: new Map([['APP-SYNE7', { revoked_at: '2026-12-17T11:00:00Z' }]]) };
  T.real = Object.fromEntries(Object.entries(cases).map(([t, [, ro]]) => { const e = evaluateReal(recOf('APP-SYN' + t, ro), byDirS, t === 'E16' ? Object.assign({}, ctxS, { autoPolicy: false }) : ctxS); return [t, { ok: !!e.ok, reasons: e.reasons, attachments: e.message ? e.message.attachments.map(a => a.name) : null }]; }));
  T.dup = { created: dupState('k1', new Set(['k1']), new Set()), pending: dupState('k2', new Set(), new Set(['k2'])), fresh: dupState('k3', new Set(), new Set()),
    other_version: dupState(dupKey({ source: 'REAL', application_id: 'APP-SYN1', key: 'APP-SYN1-v2' }), new Set([dupKey({ source: 'REAL', application_id: 'APP-SYN1', key: 'APP-SYN1-v1' })]), new Set()) };
  const subj = 'Bewerbung als E-Mail-Marketing-Manager (m/w/d) – Größe äöüß ÄÖÜ';
  const enc = encodeHeader(subj), m = buildMime({ key: 'syn', to: 'a@fictional.example', subject: subj, text: 'Grüße\nTest', html: '<p>Grüße</p>',
    attachments: ATT.map(n => ({ name: n, b64: pdf(n).toString('base64') })) });
  const decoded = Buffer.from(m.raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  T.mime = { subject_roundtrip: decodeHeader(enc) === subj, encoded_words_short: enc.split('\r\n ').every(w => w.length <= 75), raw_is_base64url: /^[A-Za-z0-9_-]+$/.test(m.raw),
    raw_roundtrip: decoded === m.mime, attachments: (decoded.match(/Content-Disposition: attachment; filename="(cover-letter|cv)\.pdf"/g) || []).length,
    has_plain_and_html: decoded.includes('Content-Type: text/plain; charset=UTF-8') && decoded.includes('Content-Type: text/html; charset=UTF-8'),
    lines_ok: decoded.split('\r\n').every(l => l.length <= 998) };
}
return [{ json: { mode: cfg.mode, account: me, records, plan, self_tests: T } }];