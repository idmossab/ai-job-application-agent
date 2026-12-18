
// Test Oracle (Workflow 13): expected outcomes for the in-memory self-tests only.
const T = $('Build Drafts').first().json.self_tests, R = T.real;
const res = [];
const t = (name, pass, detail) => res.push({ test: name, pass: !!pass, detail: pass ? undefined : detail });
t('valid e-mail application accepted', R.E1.ok, R.E1.reasons);
t('portal application rejected', !R.E2.ok && /portal/.test(R.E2.reasons.join()), R.E2.reasons);
t('missing recipient rejected', !R.E3.ok && /recipient missing/.test(R.E3.reasons.join()), R.E3.reasons);
t('unverified recipient rejected', !R.E4.ok && /not verified/.test(R.E4.reasons.join()), R.E4.reasons);
t('missing final document approval rejected', !R.E5.ok && /final document approval/.test(R.E5.reasons.join()), R.E5.reasons);
t('attachment hash mismatch rejected', !R.E6.ok && /hash mismatch: cv\.pdf/.test(R.E6.reasons.join()), R.E6.reasons);
t('revoked approval rejected', !R.E7.ok && /revoked/.test(R.E7.reasons.join()), R.E7.reasons);
t('missing required attachment rejected', !R.E8.ok && R.E8.reasons.join() === 'missing required attachments: certificates', R.E8.reasons);
t('unverified e-mail channel rejected', !R.E9.ok && /no verified e-mail channel/.test(R.E9.reasons.join()), R.E9.reasons);
t('outdated verified e-mail rejected', !R.E10.ok && /outdated/.test(R.E10.reasons.join()), R.E10.reasons);
t('combined CV + supporting PDF attached', R.E11.ok && JSON.stringify(R.E11.attachments) === '["cover-letter.pdf","cv-and-documents.pdf"]', R.E11);
t('separate supporting document attached', R.E12.ok && JSON.stringify(R.E12.attachments) === '["cover-letter.pdf","cv.pdf","certificates.pdf"]', R.E12);
t('documents generated for PORTAL never drafted', !R.E13.ok && /generated for PORTAL/.test(R.E13.reasons.join()), R.E13.reasons);
t('combined rule needs one CV + supporting PDF', !R.E14.ok && /as one PDF/.test(R.E14.reasons.join()), R.E14.reasons);
t('automatic policy approval drafted when enabled', R.E15.ok, R.E15.reasons);
t('automatic policy approval ignored when auto_policy_enabled = false', !R.E16.ok && /final document approval/.test(R.E16.reasons.join()), R.E16.reasons);
t('policy approval with changed documents rejected', !R.E17.ok && /final document approval/.test(R.E17.reasons.join()), R.E17.reasons);
t('policy approval needs Workflow 12 AUTO_APPROVED', !R.E18.ok && /final document approval/.test(R.E18.reasons.join()), R.E18.reasons);
t('existing draft is a duplicate', T.dup.created === 'DUPLICATE', T.dup);
t('incomplete earlier attempt blocks', T.dup.pending === 'BLOCKED', T.dup);
t('new key allowed', T.dup.fresh === 'NEW', T.dup);
for (const k of ['subject_roundtrip', 'encoded_words_short', 'raw_is_base64url', 'raw_roundtrip', 'has_plain_and_html', 'lines_ok']) t('MIME ' + k, T.mime[k] === true, T.mime[k]);
t('MIME two PDF attachments', T.mime.attachments === 2, T.mime.attachments);
return [{ json: { total: res.length, passed: res.filter(r => r.pass).length, failed: res.filter(r => !r.pass) } }];