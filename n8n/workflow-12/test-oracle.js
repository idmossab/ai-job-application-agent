
// Test Oracle (Workflow 12): expected outcomes for the synthetic fixtures only. Kept separate from the routing rules.
const S = $('Evaluate & Route').first().json.synthetic_records;
const get = (t, v = 'v1') => S.find(r => r.application_id === 'APP-SYN' + t && r.version === v) || { reasons: [] };
const E = [
  ['S01', 'v1', 'EMAIL_APPLICATION', true, 'APPROVED', /verified application e-mail/],
  ['S02', 'v2', 'PORTAL_APPLICATION', true, 'APPROVED', /portal/],
  ['S02', 'v1', 'DUPLICATE', false, null, /superseded/],
  ['S03', 'v1', 'MANUAL_REVIEW', false, null, /no verified recipient/],
  ['S04', 'v1', 'MANUAL_REVIEW', false, null, /hash mismatch: cover-letter\.pdf/],
  ['S05', 'v1', 'REJECTED', false, null, /approval revoked/],
  ['S06', 'v1', 'DUPLICATE', false, null, /delivery ledger/],
  ['S07', 'v1', 'MANUAL_REVIEW', false, null, /missing documents: email\.html/],
  ['S08', 'v1', 'PORTAL_APPLICATION', false, 'PENDING_HUMAN_REVIEW', /portal/],
  ['S09', 'v1', 'MANUAL_REVIEW', false, null, /conflicting application methods/],
  ['S10', 'v1', 'REJECTED', false, null, /Applications sheet status: Applied/],
  ['S11', 'v1', 'REJECTED', false, null, /Human Decision is now Skip/],
  ['S12', 'v1', 'MANUAL_REVIEW', false, null, /changed in the Review Queue/],
  ['S13', 'v1', 'REJECTED', false, null, /Blocklist/],
  ['S14', 'v1', 'PORTAL_APPLICATION', false, 'NOT_APPROVED_IN_SHEET', /portal/],
  ['S15', 'v1', 'MANUAL_REVIEW', false, null, /^missing required attachments: certificates$/],
  ['S16', 'v1', 'MANUAL_REVIEW', false, null, /^verified e-mail is outdated/],
  ['S17', 'v1', 'MANUAL_REVIEW', false, null, /^Selected Channel is now PORTAL/],
  ['S18', 'v1', 'MANUAL_REVIEW', false, null, /not approved from an employer verification/],
  ['S19', 'v1', 'PORTAL_APPLICATION', true, 'APPROVED', /portal/],
  ['S20', 'v1', 'EMAIL_APPLICATION', true, 'APPROVED', /verified application e-mail/],
  ['S21', 'v1', 'EMAIL_APPLICATION', true, 'APPROVED', /verified application e-mail/],
  ['S22', 'v1', 'MANUAL_REVIEW', false, null, /^missing required attachments: CV and supporting documents as one PDF$/],
  ['S23', 'v1', 'PORTAL_APPLICATION', true, 'APPROVED', /portal/],
  ['S24', 'v1', 'PORTAL_APPLICATION', true, 'APPROVED', /portal/],
  ['S25', 'v1', 'MANUAL_REVIEW', false, null, /generated for PORTAL/]
];
const results = E.map(([t, v, route, ready, doc, re]) => {
  const r = get(t, v);
  const pass = r.route === route && r.delivery_ready === ready && (!doc || r.document_review_status === doc) && re.test(r.reasons.join(' | '));
  return { test: t + ' ' + v, expected: route + (ready ? ' (ready)' : ''), actual: r.route + (r.delivery_ready ? ' (ready)' : ''), pass, reasons: pass ? undefined : r.reasons };
});
const s1 = get('S01').delivery || {};
results.push({ test: 'S01 e-mail payload complete', pass: s1.to === 'jobs@fictional-company.example' && (s1.attachments || []).length === 2 && !!s1.text && !!s1.html && !!s1.subject });
const att = t => ((get(t).delivery || {}).attachments || []).map(p => p.split('/').pop()).join(',');
results.push({ test: 'S20 separate supporting PDF attached', pass: att('S20') === 'cover-letter.pdf,cv.pdf,certificates.pdf' });
results.push({ test: 'S21 combined CV + supporting PDF attached', pass: att('S21') === 'cover-letter.pdf,cv-and-documents.pdf' });
const p23 = get('S23').delivery || {}, p24 = get('S24').delivery || {};
results.push({ test: 'S23 portal without e-mail files', pass: p23.documents && p23.documents.message_text === null && (p23.files || []).length === 2 && !get('S23').warnings.length });
results.push({ test: 'S24 portal combined PDF, nothing to add manually', pass: (p24.files || []).map(p => p.split('/').pop()).join(',') === 'cover-letter.pdf,cv-and-documents.pdf' && !get('S24').warnings.length });
results.push({ test: 'No recipient outside EMAIL_APPLICATION', pass: S.filter(r => r.route !== 'EMAIL_APPLICATION').every(r => !r.delivery || !r.delivery.to) });
results.push({ test: 'S04 documents marked invalid', pass: get('S04').documents_valid === false && get('S02', 'v2').documents_valid === true });
return [{ json: { total: results.length, passed: results.filter(r => r.pass).length, failed: results.filter(r => !r.pass) } }];