// Build Tracking Plan (Workflow 15): derives the lifecycle of each application from explicit human entries in the Applications sheet
// plus local facts (Document Review, draft ledger). Returns cell changes only where a value differs. Never sends, never opens Gmail.
// Human input : Submission Confirmation, Applied Date, Response Status, Last Response Date, Interview Date, Follow-up Date, Notes.
// System output: Tracking Status, Delivery Channel, Tracking Alert, Tracking Key; empty dates are filled once.
// Application Status keeps its existing vocabulary (dropdown, Dashboard, Workflow 08) and changes only after a confirmed submission,
// an outcome or a withdrawal. Drafts, approvals and prepared documents appear in Tracking Status only.
// Unsent records also take Match Score, CV Profile and (only when empty) the verified e-mail address from the Review Queue.
const NEW_COLS = ['Tracking Status', 'Delivery Channel', 'Submission Confirmation', 'Last Response Date', 'Tracking Alert', 'Tracking Key'];
const CONFIRM = { 'Submitted by Email': 'EMAIL', 'Submitted via Portal': 'PORTAL' };
const OUTCOME = { 'Response Received': 'Applied', Interview: 'Interview', Rejected: 'Rejected', 'Offer Received': 'Offer', Withdrawn: 'Closed' };
const SUBMITTED = { applied: 'Applied', 'follow-up': 'Follow-up Required', interview: 'Interview', rejected: 'Rejected', offer: 'Offer Received' };
const SENT_STATES = ['Applied', 'Response Received', 'Interview', 'Rejected', 'Offer Received', 'Follow-up Required'];
const isDate = v => typeof v === 'number' && v > 0;
const iso = n => new Date(Math.round((n - 25569) * 864e5)).toISOString().slice(0, 10);

const MAIL = /^[^\s@,;]+@[^\s@,;]+\.[a-z]{2,}$/i;
function derive(row, fact, ctx, review) {
  const g = c => row[c] === undefined || row[c] === null ? '' : row[c], s = c => String(g(c)).trim();
  const set = {}, alerts = [], put = (c, v) => { if (g(c) !== v) set[c] = v; };
  const k = s('Tracking Key').split('|'), num = v => v === undefined || v === '' ? '' : Number(v);
  const key = { autoFollow: num(k[1]), resp: k[2] || '', respDate: num(k[3]) };
  const status = s('Application Status'), m = status.toLowerCase(), closed = m === 'closed' || m === 'skipped';
  const conf = s('Submission Confirmation'), confirmed = CONFIRM[conf], resp = s('Response Status'), applied = g('Applied Date');
  const dateProblem = applied === '' ? '' : !isDate(applied) ? 'Applied Date is not a valid date' : applied > ctx.today ? 'Applied Date is in the future' : '';
  if (conf && !confirmed) alerts.push('Submission Confirmation is not a valid choice');
  let newStatus = status, appliedDate = applied, sub = m in SUBMITTED || (closed && applied !== '' && !dateProblem);
  if (dateProblem) alerts.push(dateProblem);
  // Only the explicit human confirmation turns an unsent application into Applied.
  if (!sub && confirmed && !dateProblem) {
    if (closed && resp !== 'Withdrawn') alerts.push('Application Status is ' + status + ': not changed to Applied');
    else { sub = true; newStatus = 'Applied'; if (applied === '') appliedDate = ctx.today; }
  }
  if (!sub && applied !== '' && !dateProblem) alerts.push('Applied Date without Submission Confirmation: not counted as submitted');
  let r = OUTCOME[resp] ? resp : '';
  if (resp && !r) alerts.push('Response Status is not a valid choice');
  if (r && r !== 'Withdrawn' && !sub) { alerts.push('Response Status needs a confirmed submission first'); r = ''; }
  let tracking = '';
  if (r) {
    tracking = r;
    if (newStatus.toLowerCase() !== OUTCOME[r].toLowerCase()) {
      if (key.resp === r) alerts.push('Application Status and Response Status disagree: correct one of them'); // changed by hand after the last sync
      else newStatus = OUTCOME[r];
    }
  } else if (sub) tracking = SUBMITTED[newStatus.toLowerCase()] || 'Withdrawn';
  else if (!closed && fact) tracking = fact.status;
  let respDate = g('Last Response Date');
  if (r && r !== 'Withdrawn' && (respDate === '' || (key.resp && key.resp !== r && respDate === key.respDate))) respDate = ctx.today;
  if (respDate !== '' && !isDate(respDate)) alerts.push('Last Response Date is not a valid date');
  if (tracking === 'Interview' && g('Interview Date') === '') alerts.push('Enter the Interview Date');
  if (tracking === 'Applied' && !r && g('Interview Date') !== '') alerts.push('Interview Date is set: choose Interview in Response Status');
  let follow = g('Follow-up Date'), auto = key.autoFollow;
  if (tracking === 'Applied' || tracking === 'Follow-up Required') {
    if (!isDate(appliedDate)) { if (!dateProblem) alerts.push('Applied Date missing: follow-up not calculated'); }
    else if (follow === '' || follow === auto) follow = auto = appliedDate + ctx.days; // a date changed by hand is kept
    if (follow !== '' && !isDate(follow)) alerts.push('Follow-up Date is not a valid date');
    else if (isDate(follow) && follow <= ctx.today) { tracking = 'Follow-up Required'; alerts.unshift(follow < ctx.today ? 'OVERDUE: follow-up since ' + iso(follow) : 'Follow-up due today'); }
  }
  if (follow !== auto) auto = '';
  if (review && !sub && !closed) {
    for (const c of ['Match Score', 'CV Profile']) if (c in row && String(review[c] ?? '').trim() !== '') put(c, review[c]);
    const mail = String(review['Verified Application Email'] || '').trim(), old = s('Recruiter Email');
    if (MAIL.test(mail) && 'Recruiter Email' in row) { if (!old) put('Recruiter Email', mail); else if (old.toLowerCase() !== mail.toLowerCase()) alerts.push('Verified application e-mail differs: ' + mail); }
  }
  let channel = s('Delivery Channel');
  if (sub) channel = confirmed || channel || (/Gmail draft .*sent manually/i.test(s('Notes')) ? 'EMAIL' : '');
  else if (fact && !closed) channel = fact.channel;
  put('Application Status', newStatus); put('Applied Date', appliedDate); put('Follow-up Date', follow); put('Last Response Date', respDate);
  put('Tracking Status', tracking); put('Delivery Channel', channel); put('Tracking Alert', alerts.join('; '));
  put('Tracking Key', sub || r ? ['v1', auto, r, respDate].join('|') : '');
  return { set, alerts };
}

// Pre-submission facts: validated documents (Document Review) and real drafts recorded by Workflow 13.
function factsOf(docRows, drafts) {
  const facts = new Map(), drafted = new Set(drafts.filter(d => d && d.schema === 'gmail-draft/v1' && d.source === 'REAL').map(d => d.application_id + '|' + d.version));
  for (const r of docRows) {
    const id = String(r['Application ID'] || ''), dec = String(r['Review Decision'] || 'Pending').trim();
    if (!id || id.startsWith('AUDIT|') || /^Stale/.test(String(r['Delivery Status'] || '')) || !/^VALID/.test(String(r['Validation Status'] || '')) || !['Pending', 'Approve'].includes(dec)) continue;
    const channel = { EMAIL_APPLICATION: 'EMAIL', PORTAL_APPLICATION: 'PORTAL' }[r['Delivery Method']];
    if (!channel) continue;
    facts.set(id, { channel, approved: dec === 'Approve', row: r, status: channel === 'EMAIL' && drafted.has(id + '|' + r['Document Version']) ? 'Draft Created' : channel === 'PORTAL' && dec === 'Approve' ? 'Awaiting Portal Submission' : 'Documents Ready' });
  }
  // A real draft is a fact of its own: policy-approved documents stay undecided (Pending), and a later document change does not undo the draft.
  for (const d of drafts) {
    if (!d || d.schema !== 'gmail-draft/v1' || d.source !== 'REAL' || d.verified !== true) continue;
    const row = docRows.filter(r => r['Application ID'] === d.application_id).pop(), f = facts.get(d.application_id);
    if (f) { Object.assign(f, { channel: 'EMAIL', approved: true, status: 'Draft Created' }); continue; }
    if (row && !['', 'Pending', 'Approve'].includes(String(row['Review Decision'] || '').trim())) continue; // a human Skip wins
    facts.set(d.application_id, { channel: 'EMAIL', approved: true, row: { ...row, 'Recipient Email': d.to }, status: 'Draft Created' });
  }
  return facts;
}

// Gmail Sent detection (Step 12, scope gmail.metadata: labels and headers only, never bodies). Evidence of sending is only a message
// in the draft's thread labelled SENT (not DRAFT) to the drafted recipient with the drafted subject, created after the draft. A deleted,
// missing or unreadable draft or thread is no evidence. A later received message (not a bounce) is a response.
const dayOfMs = (ms, tz) => Math.round(Date.parse(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms)) + 'T00:00:00Z') / 864e5) + 25569;
function gmailFacts(entries, threads, tz) {
  const facts = new Map(), dec = s => String(s || '').replace(/\?=\s+=\?/g, '?==?').replace(/=\?UTF-8\?B\?([^?]*)\?=/gi, (m, b) => Buffer.from(b, 'base64').toString('utf8')).replace(/\s+/g, ' ').trim();
  const addr = s => (/<([^>]+)>/.exec(String(s || '')) || [, String(s || '')])[1].trim().toLowerCase();
  entries.forEach((e, i) => {
    const t = threads[i], msgs = t && !t.error && Array.isArray(t.messages) ? t.messages : null;
    if (!msgs) return;
    const H = (m, n) => (((m.payload || {}).headers || []).find(h => String(h.name).toLowerCase() === n) || {}).value || '', L = m => m.labelIds || [];
    const sent = msgs.find(m => L(m).includes('SENT') && !L(m).includes('DRAFT') && addr(H(m, 'to')) === String(e.to).toLowerCase() && dec(H(m, 'subject')) === dec(e.subject) &&
      Number(m.internalDate) >= Date.parse(e.created_at) - 60000);
    if (!sent) return;
    const later = msgs.filter(m => !L(m).includes('SENT') && !L(m).includes('DRAFT') && Number(m.internalDate) > Number(sent.internalDate));
    const bounce = m => /mailer-daemon|postmaster/i.test(H(m, 'from')) || /undeliverable|unzustellbar|delivery status notification|nicht zugestellt/i.test(dec(H(m, 'subject')));
    const resp = later.find(m => !bounce(m)), old = facts.get(e.application_id);
    const f = { sent_day: dayOfMs(Number(sent.internalDate), tz), response_day: resp ? dayOfMs(Number(resp.internalDate), tz) : null, bounced: later.some(bounce) };
    if (!old || f.sent_day < old.sent_day) facts.set(e.application_id, f);
  });
  return facts;
}
// Verified Gmail facts fill only empty human columns; derive() then applies the normal rules (Applied, follow-up date, response).
function withGmail(row, g) {
  const e = Object.assign({}, row), blank = c => String(row[c] ?? '').trim() === '';
  if (blank('Submission Confirmation')) { e['Submission Confirmation'] = 'Submitted by Email'; if (blank('Applied Date')) e['Applied Date'] = g.sent_day; }
  if (g.response_day && blank('Response Status')) { e['Response Status'] = 'Response Received'; if (blank('Last Response Date')) e['Last Response Date'] = g.response_day; }
  return e;
}

const toRows = v => { const [h, ...b] = v && v.length ? v : [[]]; return b.map(x => Object.fromEntries(h.map((c, i) => [c, x[i] === undefined ? '' : x[i]]))); };
const tidy = x => { const a = x.slice(); while (a.length && a[a.length - 1] === '') a.pop(); return a; };
const norm = v => String(v || '').trim().toLowerCase().replace(/\/+$/, '');

function planTracking(apps, docs, queue, drafts, ctx) {
  const rows = toRows(apps), rq = new Map(toRows(queue).map(r => [String(r['Application ID']), r])), facts = factsOf(toRows(docs), drafts), ids = rows.map(r => String(r['Application ID'] || '').trim()), used = ids.filter(Boolean);
  if (new Set(used).size !== used.length) throw new Error('Duplicate Application IDs in the Applications sheet: nothing planned.');
  const patches = [], after = [], conflicts = [];
  rows.forEach((row, i) => {
    if (!ids[i]) return;
    const g = ctx.gmail && ctx.gmail.get(ids[i]), eff = g ? withGmail(row, g) : row, d = derive(eff, facts.get(ids[i]), ctx, rq.get(ids[i]));
    for (const c of ['Submission Confirmation', 'Applied Date', 'Response Status', 'Last Response Date']) if (eff[c] !== row[c] && !(c in d.set)) d.set[c] = eff[c];
    if (g && g.bounced) d.set['Tracking Alert'] = ['Delivery failure (bounce) in Gmail: check the address', d.set['Tracking Alert'] ?? row['Tracking Alert']].filter(Boolean).join('; ');
    if (Object.keys(d.set).length) patches.push({ id: ids[i], company: row.Company, create: false, set: d.set, expect: JSON.stringify(tidy(apps[i + 1])) });
    after.push({ ...row, ...d.set });
  });
  // A newly discovered application is recorded once, when its documents are approved or its Gmail draft exists.
  for (const [id, f] of facts) {
    if (ids.includes(id) || !f.approved) continue;
    const q = rq.get(id) || {}, url = f.row['Application URL'] || q['Job URL'] || '', company = f.row.Company || q.Company, title = f.row['Job Title'] || q['Job Title'];
    const same = after.find(r => (url && norm(r['Job URL']) === norm(url)) || (norm(r.Company) === norm(company) && norm(r['Job Title']) === norm(title) && norm(r.Location) === norm(q.Location)));
    if (!/^APP-[A-Z0-9]{8,}$/.test(id) || !company || !title || same) { conflicts.push({ application_id: id, reason: same ? 'same vacancy already recorded as ' + same['Application ID'] : 'invalid Application ID, company or title' }); continue; }
    const base = { 'Application ID': id, Company: company, 'Job Title': title, Location: q.Location || '', 'Job URL': url, 'Recruiter Email': f.row['Recipient Email'] || '', 'Application Channel': f.channel === 'EMAIL' ? 'E-mail (verified)' : 'Employer portal', 'Application Status': 'Ready - awaiting approval', 'Cover Letter Path': f.row['Cover Letter Path'] || '' };
    for (const c of ['Match Score', 'CV Profile']) if ((apps[0] || []).includes(c) && String(q[c] ?? f.row[c] ?? '') !== '') base[c] = q[c] ?? f.row[c];
    const g = ctx.gmail && ctx.gmail.get(id), eff = g ? withGmail(base, g) : base, row = { ...eff, ...derive(eff, f, ctx).set };
    if (g && g.bounced) row['Tracking Alert'] = ['Delivery failure (bounce) in Gmail: check the address', row['Tracking Alert']].filter(Boolean).join('; ');
    patches.push({ id, company: base.Company, create: true, set: row }); after.push(row);
  }
  return { patches, conflicts, stats: statsOf(after, ctx), records: rows.filter((r, i) => ids[i]).length };
}

// Same definitions as the Dashboard formulas (Layout Plan).
function statsOf(rows, ctx) {
  const T = r => r['Tracking Status'], n = f => rows.filter(f).length, sent = r => isDate(r['Applied Date']);
  const submitted = n(r => SENT_STATES.includes(T(r)) || (T(r) === 'Withdrawn' && sent(r)));
  const interviews = n(r => sent(r) && ((r['Interview Date'] || '') !== '' || T(r) === 'Interview'));
  const responded = n(r => sent(r) && ((r['Last Response Date'] || '') !== '' || ['Response Received', 'Interview', 'Rejected', 'Offer Received'].includes(T(r))));
  const waiting = r => T(r) === 'Applied' || T(r) === 'Follow-up Required', rate = x => submitted ? Math.round(x / submitted * 1000) / 1000 : 0;
  return { 'Total submitted': submitted, 'Waiting for response': n(waiting), Interviews: interviews, Rejections: n(r => T(r) === 'Rejected'), Offers: n(r => T(r) === 'Offer Received'),
    'Follow-ups due': n(r => waiting(r) && isDate(r['Follow-up Date']) && r['Follow-up Date'] <= ctx.today), 'Response rate': rate(responded), 'Interview rate': rate(interviews) };
}

// ---------- Real data ----------
const cfg = $('Configuration').first().json;
if (cfg.automatic_sending !== false) throw new Error('automatic_sending must stay false.');
const V = $('Read Sheets').first().json.valueRanges || [], sheetOf = n => ((V.find(v => String(v.range).replace(/'/g, '').startsWith(n + '!')) || {}).values || []);
const need = ['Application ID', 'Company', 'Job Title', 'Location', 'Job URL', 'Application Status', 'Applied Date', 'Follow-up Date', 'Response Status', 'Interview Date', 'Notes'];
const lacking = need.filter(c => !(sheetOf('Applications')[0] || []).includes(c));
if (lacking.length) throw new Error('Applications header missing: ' + lacking.join(', '));
const days = Number((toRows(sheetOf('Settings')).find(r => String(r.Setting).trim() === 'Follow-up After Days') || {}).Value);
if (!Number.isInteger(days) || days < 1) throw new Error('Settings: Follow-up After Days must be a whole number of 1 or more.');
const files = $('Read Draft Ledger').all().filter(i => i.binary && Object.keys(i.binary).length).length, parsed = $('Parse Draft Ledger').all().map(i => i.json && i.json.data).filter(Boolean);
if (files !== parsed.length) throw new Error('A draft ledger file is unreadable: nothing planned.');
const today = Math.round(Date.parse(new Intl.DateTimeFormat('en-CA', { timeZone: cfg.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()) + 'T00:00:00Z') / 864e5) + 25569;
let threads = []; try { threads = $('Get Gmail Thread').all().map(i => i.json); } catch (e) { threads = []; }
const sentChecks = $('Sent Check Items').all().map(i => i.json).filter(x => x && !x.none);
if (threads.length && threads.length !== sentChecks.length) throw new Error('Gmail thread results do not match the sent checks: nothing planned.');
const gmail = gmailFacts(sentChecks, threads.length ? threads : [], cfg.timezone);
const plan = planTracking(sheetOf('Applications'), sheetOf('Document Review'), sheetOf('Review Queue'), parsed, { today, days, gmail });
plan.gmail = { enabled: cfg.gmail_sent_detection === true, threads_checked: threads.length, unreadable: threads.filter(t => !t || t.error || !Array.isArray(t.messages)).length,
  sent_verified: [...gmail.values()].length, responses: [...gmail.values()].filter(g => g.response_day).length, bounces: [...gmail.values()].filter(g => g.bounced).length };

// ---------- Self-tests (fictional, in memory) ----------
const checks = (() => {
  const H = ['Application ID', 'Company', 'Job Title', 'Location', 'Job URL', 'Application Status', 'Applied Date', 'Follow-up Date', 'Response Status', 'Interview Date', 'Notes', ...NEW_COLS], D = 46400;
  const DH = ['Application ID', 'Company', 'Job Title', 'Document Version', 'Delivery Method', 'Recipient Email', 'Application URL', 'Cover Letter Path', 'Validation Status', 'Review Decision', 'Delivery Status'];
  const arr = (h, o) => h.map(c => o[c] === undefined ? '' : o[c]), READY = 'Ready - awaiting approval';
  const app = (t, o = {}) => ({ 'Application ID': 'APP-SYN' + t, Company: 'Fiktiv ' + t, 'Job Title': 'Rolle ' + t, Location: 'Berlin', 'Job URL': 'https://syn.example/' + t, 'Application Status': READY, Notes: 'note ' + t, ...o });
  const doc = (t, o = {}) => arr(DH, { 'Application ID': 'APP-SYN' + t, Company: 'Fiktiv ' + t, 'Job Title': 'Rolle ' + t, 'Document Version': 'v1', 'Delivery Method': 'PORTAL_APPLICATION', 'Application URL': 'https://syn.example/' + t, 'Validation Status': 'VALID', 'Review Decision': 'Approve', ...o });
  const run = (list, docs = [], drafts = [], today = D, n = 10) => { const p = planTracking([H, ...list.map(o => arr(H, o))], [DH, ...docs], [], drafts, { today, days: n });
    const m = new Map(list.map(o => [o['Application ID'], { ...o }])); for (const x of p.patches) m.set(x.id, { ...(m.get(x.id) || {}), ...x.set }); return { p, rows: [...m.values()], r: t => m.get('APP-SYN' + t) }; };
  const one = (o, docs, drafts, today, n) => run([app('AAAAA', o)], docs, drafts, today, n), X = x => x.r('AAAAA');
  const sentNow = one({ 'Submission Confirmation': 'Submitted via Portal' }), again = (x, ch, t = D) => run([{ ...X(x), ...ch }], [], [], t);
  const mail = { schema: 'gmail-draft/v1', source: 'REAL', application_id: 'APP-SYNAAAAA', version: 'v1' }, email = doc('AAAAA', { 'Delivery Method': 'EMAIL_APPLICATION' });
  const interview = again(sentNow, { 'Response Status': 'Interview', 'Interview Date': D + 5 }, D + 2), rejected = again(interview, { 'Response Status': 'Rejected' }, D + 6);
  const pre = [one({}, [doc('AAAAA', { 'Review Decision': 'Pending' })]), one({}, [email]), one({}, [email], [mail]), one({}, [doc('AAAAA')])];
  const fresh = run([app('AAAAA')], [doc('NEWJOB1')]), dupe = run([app('AAAAA')], [doc('NEWJOB1', { 'Application URL': 'https://syn.example/AAAAA/' })]);
  const custom = again(sentNow, { 'Follow-up Date': D + 30 }, D + 12), legacy = one({ 'Application Status': 'Applied', 'Applied Date': D - 5, Notes: 'Gmail draft 1 (id x), sent manually by candidate' });
  const stat = run([app('S0001', { 'Application Status': 'Applied', 'Applied Date': D - 20 }), app('S0002', { 'Application Status': 'Applied', 'Applied Date': D - 2 }), app('S0003', { 'Application Status': 'Interview', 'Applied Date': D - 9, 'Interview Date': D }),
    app('S0004', { 'Application Status': 'Rejected', 'Applied Date': D - 9 }), app('S0005', { 'Application Status': 'Offer', 'Applied Date': D - 9, 'Interview Date': D - 3 }), app('S0006')]).p.stats;
  return {
    untouched_unsent_record: one({}).p.patches.length === 0,
    pre_submission_states: pre.map(x => X(x)['Tracking Status']).join() === 'Documents Ready,Documents Ready,Draft Created,Awaiting Portal Submission',
    prepared_never_applied: pre.every(x => X(x)['Application Status'] === READY && !X(x)['Applied Date'] && x.p.stats['Total submitted'] === 0),
    test_draft_ignored: X(one({}, [email], [{ ...mail, source: 'TEST' }]))['Tracking Status'] === 'Documents Ready',
    skipped_or_stale_documents_ignored: one({}, [doc('AAAAA', { 'Review Decision': 'Skip' })]).p.patches.length === 0 && one({}, [doc('AAAAA', { 'Delivery Status': 'Stale - x' })]).p.patches.length === 0,
    portal_confirmation: X(sentNow)['Application Status'] === 'Applied' && X(sentNow)['Applied Date'] === D && X(sentNow)['Delivery Channel'] === 'PORTAL' && X(sentNow)['Follow-up Date'] === D + 10,
    email_confirmation_keeps_entered_date: (x => x['Applied Date'] === D - 3 && x['Follow-up Date'] === D + 7 && x['Delivery Channel'] === 'EMAIL')(X(one({ 'Submission Confirmation': 'Submitted by Email', 'Applied Date': D - 3 }))),
    date_without_confirmation: (x => x['Application Status'] === READY && /without Submission Confirmation/.test(x['Tracking Alert']))(X(one({ 'Applied Date': D }))),
    invalid_entries_rejected: [{ 'Submission Confirmation': 'yes' }, { 'Submission Confirmation': 'Submitted by Email', 'Applied Date': D + 1 }, { 'Submission Confirmation': 'Submitted by Email', 'Applied Date': 'gestern' }, { 'Response Status': 'Interview' }, { 'Application Status': 'Skipped', 'Submission Confirmation': 'Submitted by Email' }].every(o => { const x = X(one(o)); return x['Application Status'] === (o['Application Status'] || READY) && !!x['Tracking Alert']; }),
    second_run_changes_nothing: [sentNow, interview, rejected].every((x, i) => again(x, {}, D + [0, 2, 6][i]).p.patches.length === 0) && run(fresh.rows, [doc('NEWJOB1')]).p.patches.length === 0,
    follow_up_due_and_overdue: X(again(sentNow, {}, D + 9))['Tracking Status'] === 'Applied' && X(again(sentNow, {}, D + 10))['Tracking Alert'] === 'Follow-up due today' && /^OVERDUE/.test(X(again(sentNow, {}, D + 11))['Tracking Alert']) && X(again(sentNow, {}, D + 11))['Application Status'] === 'Applied',
    manual_follow_up_date_kept: X(custom)['Follow-up Date'] === D + 30 && X(custom)['Tracking Status'] === 'Applied',
    corrected_applied_date_recalculates: X(again(sentNow, { 'Applied Date': D - 4 }))['Follow-up Date'] === D + 6,
    setting_controls_days: X(one({ 'Submission Confirmation': 'Submitted by Email' }, [], [], D, 14))['Follow-up Date'] === D + 14,
    outcomes_map_to_existing_statuses: Object.entries(OUTCOME).every(([r, s]) => { const x = X(again(sentNow, { 'Response Status': r }, D + 3)); return x['Application Status'] === s && x['Tracking Status'] === r; }),
    response_dates: X(interview)['Last Response Date'] === D + 2 && X(rejected)['Last Response Date'] === D + 6 && !X(again(sentNow, { 'Response Status': 'Withdrawn' }))['Last Response Date'],
    answered_application_never_overdue: !/OVERDUE/.test(X(again(interview, {}, D + 60))['Tracking Alert'] || ''),
    manual_status_change_not_overwritten: (x => x['Application Status'] === 'Rejected' && /disagree/.test(x['Tracking Alert']))(X(again(interview, { 'Application Status': 'Rejected' }, D + 3))),
    withdrawn_before_submission: (x => x['Application Status'] === 'Closed' && x['Tracking Status'] === 'Withdrawn' && !x['Applied Date'])(X(one({ 'Response Status': 'Withdrawn' }))),
    legacy_applied_record: X(legacy)['Application Status'] === 'Applied' && X(legacy)['Applied Date'] === D - 5 && X(legacy)['Follow-up Date'] === D + 5 && X(legacy)['Delivery Channel'] === 'EMAIL',
    new_approved_application_added_once: fresh.p.patches.length === 1 && fresh.p.patches[0].create && fresh.r('NEWJOB1')['Application Status'] === READY,
    same_vacancy_not_duplicated: dupe.p.patches.length === 0 && dupe.p.conflicts.length === 1,
    notes_never_written: [sentNow, interview, rejected, legacy, custom].every(x => x.p.patches.every(y => !('Notes' in y.set))),
    dashboard_statistics: JSON.stringify(Object.values(stat)) === JSON.stringify([5, 2, 2, 1, 1, 1, 0.6, 0.4]),
    ...(() => { // Gmail Sent detection (fictional threads)
      const t0 = Date.UTC(2026, 0, 10, 9), e = { application_id: 'APP-SYNAAAAA', to: 'jobs@fictional.example', subject: '=?UTF-8?B?' + Buffer.from('Bewerbung als Rolle', 'utf8').toString('base64') + '?=', created_at: new Date(t0).toISOString() };
      const msg = (labels, at, h = {}) => ({ labelIds: labels, internalDate: String(at), payload: { headers: Object.entries(Object.assign({ To: 'Jobs <jobs@fictional.example>', Subject: 'Bewerbung als Rolle', From: 'me@fictional.example' }, h)).map(([name, value]) => ({ name, value })) } });
      const G = threads => gmailFacts([e], threads, 'UTC').get('APP-SYNAAAAA');
      const sent = G([{ messages: [msg(['SENT'], t0 + 864e5)] }]), answered = G([{ messages: [msg(['SENT'], t0 + 864e5), msg(['INBOX'], t0 + 3 * 864e5, { From: 'hr@fictional.example' })] }]);
      const bounced = G([{ messages: [msg(['SENT'], t0 + 864e5), msg(['INBOX'], t0 + 864e5 + 60000, { From: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>' })] }]);
      const g = gmailFacts([e], [{ messages: [msg(['SENT'], D * 864e5 - 25569 * 864e5)] }], 'UTC'), auto = run([app('AAAAA')], [], [], D);
      const viaGmail = planTracking([H, arr(H, app('AAAAA'))], [DH], [], [], { today: D, days: 10, gmail: g }).patches[0] || { set: {} };
      return {
        gmail_sent_detected: !!sent && sent.sent_day === 25569 + Math.floor((t0 + 864e5) / 864e5) && sent.response_day === null && !sent.bounced,
        gmail_draft_only_not_sent: !G([{ messages: [msg(['DRAFT'], t0 + 864e5)] }]),
        gmail_missing_draft_not_sent: !G([{ error: { message: 'Requested entity was not found.' } }]) && !G([undefined]) && !G([{ messages: [] }]),
        gmail_other_recipient_not_sent: !G([{ messages: [msg(['SENT'], t0 + 864e5, { To: 'other@fictional.example' })] }]) && !G([{ messages: [msg(['SENT'], t0 - 864e5)] }]),
        gmail_response_detected: !!answered && answered.response_day === sent.sent_day + 2,
        gmail_bounce_not_response: !!bounced && bounced.bounced && bounced.response_day === null,
        gmail_sent_marks_applied_with_follow_up: auto.p.patches.length === 0 && viaGmail.set['Application Status'] === 'Applied' && viaGmail.set['Submission Confirmation'] === 'Submitted by Email' &&
          viaGmail.set['Applied Date'] === D && viaGmail.set['Follow-up Date'] === D + 10 && viaGmail.set['Delivery Channel'] === 'EMAIL'
      };
    })()
  };
})();
const failed = Object.keys(checks).filter(k => checks[k] !== true);
return [{ json: { today: iso(today), follow_up_days: days, ...plan, self_tests: { total: Object.keys(checks).length, passed: Object.keys(checks).length - failed.length, failed } } }];