// Sent Check Items (Workflow 15): one item per real, verified Gmail draft of the last 90 days whose application has no response yet.
// Only when gmail_sent_detection = true (credential "Gmail metadata (read-only)", scope gmail.metadata). Otherwise nothing is read.
const cfg = $('Configuration').first().json;
if (cfg.gmail_sent_detection !== true) return [{ json: { none: true } }];
const V = $('Read Sheets').first().json.valueRanges || [], apps = ((V.find(v => String(v.range).replace(/'/g, '').startsWith('Applications!')) || {}).values) || [];
const h = apps[0] || [], answered = new Set(apps.slice(1).filter(r => String(r[h.indexOf('Response Status')] ?? '').trim()).map(r => String(r[h.indexOf('Application ID')])));
const items = $('Parse Draft Ledger').all().map(i => i.json && i.json.data).filter(d => d && d.schema === 'gmail-draft/v1' && d.source === 'REAL' && d.verified === true &&
  /^[0-9a-f]{6,32}$/.test(String(d.thread_id || '')) && Date.now() - Date.parse(d.created_at) < 90 * 864e5 && !answered.has(d.application_id))
  .map(d => ({ json: { application_id: d.application_id, key: d.key, thread_id: d.thread_id, to: d.to, subject: d.subject, created_at: d.created_at } }));
return items.length ? items : [{ json: { none: true } }];
