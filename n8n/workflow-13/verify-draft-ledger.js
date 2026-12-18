
// Verify Draft & Ledger: re-reads only the drafts created in this run and checks recipient, subject, both bodies, both PDFs
// and that the message is a DRAFT (not SENT). Always writes the ledger entry, so the draft is never created twice.
const dir = String($('Configuration').first().json.draft_ledger_dir).replace(/\/$/, '');
const plans = $('Restore Draft Items').all().map(i => i.json), made = $('Create Gmail Draft').all().map(i => i.json), got = $input.all().map(i => i.json);
const dec64 = s => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const decodeHeader = s => String(s).replace(/\?=\s+=\?/g, '?==?').replace(/=\?UTF-8\?B\?([^?]*)\?=/gi, (m, b) => Buffer.from(b, 'base64').toString('utf8'));
const walk = (p, acc) => { acc.push(p); for (const c of p.parts || []) walk(c, acc); return acc; };
const norm = s => String(s).replace(/\r\n/g, '\n').trim();
return plans.map((p, i) => {
  const d = got[i] || {}, m = d.message || {}, parts = walk(m.payload || {}, []);
  const H = n => (((m.payload || {}).headers || []).find(h => h.name.toLowerCase() === n) || {}).value || '';
  const pdfs = parts.filter(x => x.filename && x.mimeType === 'application/pdf');
  const txt = parts.find(x => x.mimeType === 'text/plain'), html = parts.find(x => x.mimeType === 'text/html');
  const labels = m.labelIds || [];
  const checks = {
    draft_created: !!(made[i] && made[i].id) && d.id === made[i].id,
    subject_ok: decodeHeader(H('subject')) === p.subject,
    recipient_ok: H('to').trim().toLowerCase() === p.to.toLowerCase(),
    attachments_ok: pdfs.map(x => x.filename).sort().join() === p.attachments.map(a => a.name).sort().join() &&
      p.attachments.every(a => pdfs.some(x => x.filename === a.name && Number(x.body && x.body.size) === a.bytes)),
    text_ok: !!txt && norm(dec64(txt.body && txt.body.data).toString('utf8')) === norm(p.text),
    html_ok: !!html && norm(dec64(html.body && html.body.data).toString('utf8')) === norm(p.html),
    is_draft_not_sent: labels.includes('DRAFT') && !labels.includes('SENT')
  };
  const rec = { schema: 'gmail-draft/v1', key: p.key, source: p.source, application_id: p.application_id, version: p.version,
    draft_id: made[i] && made[i].id, thread_id: m.threadId || null, message_id: m.id || (made[i] && made[i].message && made[i].message.id) || null, to: p.to, subject: p.subject,
    attachments: p.attachments, created_at: new Date().toISOString(), verified: Object.values(checks).every(Boolean), checks };
  const path = dir + '/' + p.key + '.json', body = JSON.stringify(rec, null, 2) + '\n';
  return { json: Object.assign({ path }, rec), binary: { data: { data: Buffer.from(body, 'utf8').toString('base64'), mimeType: 'application/json', fileName: path.split('/').pop() } } };
});