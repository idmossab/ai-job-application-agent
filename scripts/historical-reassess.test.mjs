import assert from 'node:assert/strict';
import { exclusion, historicalBlockers, UNSENT } from './historical-reassess.mjs';

const row = (x = {}) => ({ 'Application ID': 'APP-H1', Company: 'X GmbH', 'Application Status': UNSENT, 'Tracking Status': '', ...x });
assert.equal(exclusion(row()), null);
assert.match(exclusion(row({ 'Application Status': 'Applied' })), /submitted/);
assert.match(exclusion(row({ 'Tracking Status': 'Awaiting Portal Submission' })), /tracking/);
assert.match(exclusion(row({ 'Tracking Status': 'Draft created' })), /tracking/);
assert.match(exclusion(row(), { docs: new Set(['APP-H1']) }), /document review/);
assert.match(exclusion(row(), { review: new Map([['APP-H1', 'Approve']]) }), /human decision/);
assert.equal(exclusion(row(), { review: new Map([['APP-H1', 'Pending']]) }), null);
assert.match(exclusion(row(), { blocked: ['x gmbh'] }), /blocklisted/);

const q = (x = {}) => ({ application_id: 'APP-H1', discovery_application_id: 'APP-H1', duplicate_check: 'EXISTING_UNSENT', queue: 'READY_FOR_APPROVAL',
  matching_decision: 'ELIGIBLE', cv_match_score: 85, missing_mandatory_qualifications: [], review_reasons: ['ELIGIBLE with score 85'], ...x });
const email = { channels: ['EMAIL'] };
assert.deepEqual(historicalBlockers(q(), email), []);
assert.deepEqual(historicalBlockers(q({ duplicate_check: 'NEW' }), email), ['duplicate check NEW']); // never relabelled NEW
assert.deepEqual(historicalBlockers(q({ application_id: 'APP-OTHER' }), email), ['historical ID mismatch']);
assert.deepEqual(historicalBlockers(q({ cv_match_score: 84 }), email), ['score 84 < 85']);
assert.deepEqual(historicalBlockers(q(), { channels: ['PORTAL'] }), ['portal only']);
assert.deepEqual(historicalBlockers(q({ matching_decision: 'MANUAL REVIEW', review_reasons: ['w'] }), null), ['matching MANUAL REVIEW', 'warnings', 'no verified e-mail']);
console.log('historical-reassess ok');
