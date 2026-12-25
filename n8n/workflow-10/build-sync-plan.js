// Build Sync Plan (Workflow 10): merges workflow 09 review queues into the Review Queue sheet.
// Source of truth for the n8n Code node; scripts/wf10-patch.mjs injects it, scripts/approval-contract.test.mjs runs it.
// Approval contract v2 (docs/approval-contract.md). Never approves, sends, or writes the Blocklist.
//
// Race safety: the sheet is read before it is written, so for existing rows this node never writes Human Decision or
// User Notes from that read (a human edit made meanwhile would be undone). It writes Human Decision only to reset an
// Approve after a material change (to Pending), and Decision Date only when it changes. Each reset carries
// _seen_decision; the Guard Resets node drops the reset if the sheet no longer shows that decision just before writing.
// Skip and Block Company are never reset. An acknowledgement equal to the notes kept in the latest AUDIT row for the
// job was written for superseded facts and does not count.
// A confirmation in the Email Verification tab (verification.confirmed_at) is the reviewer's approval of the posting: it is written as
// Approve + acknowledgement, once per confirmation. Changed facts reset it like any approval; Skip and Block Company always win.

const COLS = ['Application ID', 'Company', 'Job Title', 'Location', 'Job URL', 'CV Profile', 'Match Score',
  'Priority', 'Matching Decision', 'Matched Skills', 'Missing Requirements', 'Review Reasons',
  'Application Method', 'Historical Status', 'Human Decision', 'User Notes', 'Last Analyzed',
  'Decision Date', 'Preparation Status', 'Review Fingerprint', 'Verification Status', 'Available Channels',
  'Verified Application Email', 'Preferred Channel', 'Official Vacancy URL', 'Attachment Requirements', 'Selected Channel'];
const REVIEW_QUEUES = ['READY_FOR_APPROVAL', 'HIGH_PRIORITY_REVIEW', 'STANDARD_REVIEW'];
const DECISIONS = ['Pending', 'Approve', 'Skip', 'Block Company'];
const OK_HISTORY = ['', 'Ready - awaiting approval'];
const OK_DUP = ['NEW', 'EXISTING_UNSENT']; // allowlist: anything else (blocked, sent, draft, unknown) is excluded
const ACK = /^ACKNOWLEDGED:\s*\S.{9,}/;
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;
const CONFIRMED_NOTE = 'ACKNOWLEDGED: posting and e-mail confirmed by the reviewer in Email Verification, ';
const APPROVED = 'Approved for document preparation only - revalidate job, profile, duplicates and blocklist first. Never sends.';

// Compact SHA-256 (pure JS, UTF-8)
function sha256(str) {
  const K = [], H = [];
  let p = 0;
  for (let n = 2; p < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (!prime) continue;
    if (p < 8) H[p] = (Math.pow(n, 1 / 2) * 4294967296) | 0;
    K[p++] = (Math.pow(n, 1 / 3) * 4294967296) | 0;
  }
  const bytes = Array.from(unescape(encodeURIComponent(str)), c => c.charCodeAt(0));
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 7; i >= 0; i--) bytes.push(i >= 4 ? 0 : (bitLen >>> (i * 8)) & 255);
  const r = (x, n) => (x >>> n) | (x << (32 - n));
  for (let o = 0; o < bytes.length; o += 64) {
    const w = [];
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

// Untrusted job text: strip control chars, cap length. Written with RAW cell format
// into plain-text columns, so values starting with = + - @ are stored as text, never formulas.
function clean(v, max = 1500) {
  if (v === null || v === undefined) return '';
  const s = Array.isArray(v) ? v.map(x => clean(x, max)).filter(Boolean).join('\n') : String(v);
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

// Must equal reviewFingerprint() in scripts/approval-contract.mjs (pinned by approval-vectors.json).
function reviewFingerprint(job, cvSha, profileId, hash = sha256) {
  const material = {
    v: 2, id: clean(job.application_id), job_id: clean(job.job_id), company: clean(job.company), title: clean(job.title),
    location: clean(job.location), url: clean(job.job_url), email: clean(job.application_email), method: clean(job.application_method),
    queue: clean(job.queue), profile: profileId, cv: cvSha, decision: clean(job.matching_decision), category: clean(job.match_category),
    missing: (job.missing_mandatory_qualifications || []).map(x => clean(x)).sort(),
    description: hash(String(job.description ?? '')), complete: job.description_complete === true
  };
  return 'fp2-' + hash(JSON.stringify(material)).slice(0, 24);
}

function isReviewable(job) {
  const dup = String(job.duplicate_check || '').toUpperCase();
  const dec = String(job.matching_decision || '').toUpperCase();
  return REVIEW_QUEUES.includes(job.queue) && job.application_id &&
    !/REJECT|ERROR/.test(dec) && OK_DUP.includes(dup) &&
    OK_HISTORY.includes(String(job.historical_status || ''));
}

function needsAck(job) {
  return job.queue !== 'READY_FOR_APPROVAL' || /MANUAL/i.test(String(job.matching_decision || ''));
}

function prepStatus(decision, ackOk, manual, channelError) {
  if (decision === 'Approve') {
    if (manual && !ackOk) return 'Approval incomplete - User Notes must start with "ACKNOWLEDGED: <reason>" written for the current facts (an acknowledgement from before a change does not count)';
    if (channelError) return 'Approval incomplete - ' + channelError;
    return APPROVED;
  }
  if (decision === 'Skip') return 'Skipped by user';
  if (decision === 'Block Company') return 'Block requested - separate confirmation required before any Blocklist write';
  return 'Awaiting human decision' + (channelError ? ' - ' + channelError : '');
}

// Delivery channel helpers (Step 10H), identical in Workflows 10 and 11. The chosen channel, the recipient and the attachment
// requirements are written into application_email / application_method of the approved record, so the unchanged v2 review and
// approval fingerprints (and the Claude Worker contract) cover them. No verified route = the original posting route, unchanged.
function channelMethod(ch, v) {
  const a = v.attachments || {}, facts = sha256(JSON.stringify([v.vacancy_url, v.fact_email, v.fact_channels, a])).slice(0, 12);
  return (ch === 'EMAIL' ? 'E-Mail to the verified employer address' : ch === 'PORTAL' ? 'Employer portal' : 'Channel selection required') +
    ' (verification ' + facts + ') | attachments: ' + ((a.documents || []).join(', ') || 'none stated') + ' | rules: ' + ((a.grouping || []).join(', ') || 'none');
}
function resolveDelivery(job, row, cvSha, profileId) {
  const v = job.verification || { channels: [], fact_channels: [] }, r = row || {};
  const sel = String(r['Selected Channel'] || '').trim().toUpperCase();
  const fpOf = j => reviewFingerprint(j, cvSha, profileId), legacy = fpOf(job);
  const posting = error => ({ channel: 'POSTING', job, fp: legacy, accept: [legacy], error });
  // An approval confirmed before channel selection existed keeps its approved posting route until the reviewer selects a channel.
  if (!sel && r['Human Decision'] === 'Approve' && ISO_UTC.test(String(r['Decision Date'] || '')) && r['Review Fingerprint'] === legacy && !job.application_email) return posting(null);
  if (!v.fact_channels.length) return posting(sel === 'EMAIL' ? 'EMAIL is not available: no verified application e-mail' : sel && sel !== 'PORTAL' ? 'Selected Channel must be EMAIL or PORTAL'
    : job.application_email ? 'the e-mail address of the posting is not verified' : null);
  const eff = ch => Object.assign({}, job, { application_email: ch === 'PORTAL' ? null : v.fact_email, application_method: channelMethod(ch, v) });
  let channel = 'SELECT', error = null;
  if (sel && !['EMAIL', 'PORTAL'].includes(sel)) error = 'Selected Channel must be EMAIL or PORTAL';
  else if (sel) { channel = sel; if (!v.channels.includes(sel)) error = sel + ' is not available' + (v.detail ? ': ' + v.detail : ''); }
  else if (v.channels.length === 1) channel = v.channels[0];
  else error = v.channels.length ? 'choose EMAIL or PORTAL in Selected Channel' : v.detail || 'no usable channel';
  return { channel, job: eff(channel), fp: fpOf(eff(channel)), accept: ['SELECT', 'EMAIL', 'PORTAL'].map(ch => fpOf(eff(ch))), error };
}

// Core merge. existing: sheet rows (objects keyed by COLS). Returns rows to upsert/append (partial rows for existing ids).
function plan(jobs, existing, ctx) {
  const { now, nowIso, stamp, unavailableIds } = ctx;
  const cvOf = ctx.cvOf || (() => ({ cvSha: ctx.cvSha, profileId: ctx.profileId })); // per-record CV and profile
  const out = [], seen = new Set();
  const stats = { reviewable: 0, created: 0, updated: 0, invalidated: 0, audits: 0, stale: 0, unavailable: 0, skippedInput: 0 };
  const live = new Map(), audited = new Map(); // audited: id -> notes of the latest AUDIT row
  for (const r of existing) {
    const id = String(r['Application ID'] || '');
    if (id.startsWith('AUDIT|')) {
      const [, aid, st] = id.split('|');
      if (!audited.has(aid) || st > audited.get(aid).st) audited.set(aid, { st, notes: String(r['User Notes'] || '').trim() });
    } else if (id && !live.has(id)) live.set(id, r);
  }
  for (const job of jobs) {
    if (!isReviewable(job) || seen.has(job.application_id)) { stats.skippedInput++; continue; }
    seen.add(job.application_id);
    const { cvSha, profileId } = cvOf(job);
    stats.reviewable++;
    const old = live.get(job.application_id);
    const del = resolveDelivery(job, old, cvSha, profileId), fp = del.fp, v = job.verification || { status: 'NOT CHECKED', channels: [] }, at = v.attachments;
    const manual = needsAck(job);
    const row = {
      'Application ID': clean(job.application_id, 100),
      'Company': clean(job.company, 300),
      'Job Title': clean(job.title, 300),
      'Location': clean(job.location, 300),
      'Job URL': /^https:\/\//i.test(String(job.job_url || '')) ? clean(job.job_url, 2000) : '',
      'CV Profile': clean(profileId, 100),
      'Match Score': Number.isFinite(Number(job.cv_match_score)) ? Number(job.cv_match_score) : '',
      'Priority': job.queue === 'STANDARD_REVIEW' ? 'STANDARD' : 'HIGH',
      'Matching Decision': clean(job.matching_decision, 100),
      'Matched Skills': clean(job.matched_skills),
      'Missing Requirements': clean(job.missing_mandatory_qualifications),
      'Review Reasons': clean([].concat(job.review_reasons || [], manual ? ['Manual review: approval needs "ACKNOWLEDGED: <reason>" at the start of User Notes'] : [])),
      'Application Method': clean(job.application_method, 300),
      'Historical Status': clean(job.historical_status, 100),
      'Last Analyzed': now,
      'Review Fingerprint': fp,
      'Verification Status': clean(v.status, 50) + (v.verified_on ? ' (' + v.verified_on + ')' : ''),
      'Available Channels': clean((v.channels.join(' + ') || 'none verified') + (v.detail ? ' - ' + v.detail : ''), 300),
      'Verified Application Email': clean(v.email, 300),
      'Preferred Channel': clean(v.preferred_channel, 20),
      'Official Vacancy URL': clean(v.vacancy_url, 2000),
      'Attachment Requirements': at ? clean((at.documents.join(', ') || 'none stated') + (at.grouping.length ? ' | ' + at.grouping.join(', ') : '')) : ''
    };
    if (!old) {
      Object.assign(row, { 'Human Decision': 'Pending', 'User Notes': '', 'Decision Date': '', 'Selected Channel': '', 'Preparation Status': prepStatus('Pending', false, manual, del.error) });
      stats.created++;
      out.push(row);
      continue;
    }
    stats.updated++;
    const decision = String(old['Human Decision'] || 'Pending');
    const notes = String(old['User Notes'] || '').trim();
    // Selecting a channel before the approval is confirmed is part of the decision, not a material change.
    const changed = old['Review Fingerprint'] !== fp && (ISO_UTC.test(String(old['Decision Date'] || '')) || !del.accept.includes(old['Review Fingerprint'])); // includes a missing or legacy (v1) fingerprint
    if (changed && (decision === 'Approve' || ACK.test(notes))) {
      // Material change: keep the old decision and notes in an audit row; the old acknowledgement no longer counts.
      const audit = {};
      COLS.forEach(c => { audit[c] = old[c] === undefined ? '' : old[c]; });
      audit['Application ID'] = 'AUDIT|' + job.application_id + '|' + stamp;
      audit['Preparation Status'] = 'Audit - previous decision superseded (material facts changed)';
      out.push(audit);
      audited.set(String(job.application_id), { st: stamp, notes });
      stats.audits++;
    }
    // A job the automatic policy can take (clean and undecided) is left to it: its documents then need no separate approval.
    const conf = v.confirmed_at && !notes.includes(v.confirmed_at) && !del.error &&
      (decision === 'Approve' || (decision === 'Pending' && (manual || job.duplicate_check !== 'NEW')));
    if (conf) {
      Object.assign(row, { 'Human Decision': 'Approve', 'User Notes': CONFIRMED_NOTE + v.confirmed_at + (notes ? '\n' + notes : ''), 'Decision Date': nowIso,
        _seen_decision: String(old['Human Decision'] || ''), _seen_notes: notes, 'Preparation Status': APPROVED });
      stats.confirmed = (stats.confirmed || 0) + 1;
    } else if (changed && decision === 'Approve') {
      stats.invalidated++;
      Object.assign(row, { 'Human Decision': 'Pending', 'Decision Date': '', _seen_decision: 'Approve',
        'Preparation Status': 'Re-approval required - material facts changed (previous decision in audit row)' });
    } else {
      // Decision Date = when this sync first saw a complete approval; cleared whenever the row is not a complete approval.
      const ackOk = ACK.test(notes) && notes !== (audited.get(String(job.application_id)) || {}).notes;
      const valid = decision === 'Approve' && (!manual || ackOk) && !del.error;
      const oldDate = String(old['Decision Date'] || '');
      const date = valid ? (ISO_UTC.test(oldDate) ? oldDate : nowIso) : '';
      if (date !== oldDate) row['Decision Date'] = date;
      row['Preparation Status'] = DECISIONS.includes(decision) ? prepStatus(decision, ackOk, manual, del.error) : 'Invalid Human Decision - choose Pending, Approve, Skip or Block Company';
    }
    out.push(row);
  }
  for (const [id, r] of live) {
    if (seen.has(id)) continue;
    const status = unavailableIds.has(id) ? 'Unavailable - excluded by latest analysis (not preparable)' : 'Stale - not in latest analysis (revalidate before any use)';
    if (r['Preparation Status'] === status) continue;
    out.push({ 'Application ID': id, 'Preparation Status': status }); // status only: never rewrite decisions from the read
    unavailableIds.has(id) ? stats.unavailable++ : stats.stale++;
  }
  return { rows: out, stats };
}

// ---------- Real sync ----------
const summary = $('Run Review Queue (Workflow 09)').first().json;
// Step 13: each record uses the CV of its own profile (profile_id from Workflow 09). One hash item per CV file read;
// a lone hash without a file name belongs to the legacy single profile.
const profilesIn = summary.profiles && Object.keys(summary.profiles).length ? summary.profiles : summary.profile ? { [summary.profile.id]: summary.profile } : {};
const hashItems = $('Hash CV (SHA-256)').all(); // the Crypto node drops the binary: the file name is only in json.fileName
const shaOf = Object.fromEntries(hashItems.map(it => { const f = String(it.json.fileName || '').replace(/\.pdf$/, '');
  return [f || (hashItems.length === 1 && summary.profile ? summary.profile.id : ''), String(it.json.cvSha256 || '')]; }));
const cvOk = pid => { const p = profilesIn[pid]; return !!p && p.status === 'approved' && p.cv_hash_verified === true && (p.simulate === undefined || p.simulate === 'none') && /^[a-z0-9-]+$/.test(pid) && /^[0-9a-f]{64}$/.test(shaOf[pid] || ''); };
if (!Object.keys(profilesIn).some(cvOk)) throw new Error('CV profile is not approved or CV hash is not verified; sync stopped.');
const pidOf = j => j.profile_id || summary.profile.id;
const tz = summary.timezone || 'Africa/Casablanca';
const nowDt = DateTime.now().setZone(tz);
// Records of a profile without an approved, hashed CV are not synced (never fingerprinted against another CV).
const allJobs = REVIEW_QUEUES.flatMap(q => (summary.queues[q] || []).map(j => Object.assign({}, j, { queue: q })));
const jobs = allJobs.filter(j => cvOk(pidOf(j)));
const unsyncedProfile = allJobs.length - jobs.length;
const unavailableIds = new Set([].concat(summary.queues.EXCLUDED || [], summary.queues.ANALYSIS_ERROR || []).map(j => j.application_id));
const existing = $input.all().map(i => i.json).filter(r => r && r['Application ID']);
const result = plan(jobs, existing, {
  cvOf: j => ({ cvSha: shaOf[pidOf(j)], profileId: pidOf(j) }), now: nowDt.toFormat('dd/MM/yyyy HH:mm'), stamp: nowDt.toFormat('yyyyMMddHHmmss'),
  nowIso: DateTime.now().toUTC().toISO({ suppressMilliseconds: true }), unavailableIds
});
return [{ json: { rows: result.rows, stats: Object.assign({}, result.stats, { unsyncedProfile }), existing_rows: existing.length, existing_ids: existing.map(r => String(r['Application ID'])), fingerprints: result.rows.filter(r => !r['Application ID'].startsWith('AUDIT|') && r['Review Fingerprint']).map(r => r['Application ID'] + '=' + r['Review Fingerprint']) } }];
