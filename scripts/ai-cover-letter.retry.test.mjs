#!/usr/bin/env node
// Gemini transport retry checks with mocked HTTP responses only (no network, no key).
import assert from 'node:assert/strict';
import { fetchWithRetry, retryDelayMs } from './ai-cover-letter.mjs';

const res = (status, body = '{}', headers = {}) => ({ ok: status < 300, status, text: async () => body,
  headers: { get: k => headers[k.toLowerCase()] ?? null } });
const run = async (seq, opts = {}) => {
  const waits = [], calls = [];
  const fetchImpl = async (url, init) => { calls.push(init); const n = seq.shift(); if (n instanceof Error) throw n; return n; };
  const out = await fetchWithRetry('https://x', {}, { fetchImpl, sleep: async ms => waits.push(ms), ...opts }).catch(e => e);
  return { out, waits, calls };
};

// 503 twice then 200: two retries with 5s and 15s base backoff (+ up to 20% jitter).
let r = await run([res(503), res(503), res(200, '{"ok":1}')]);
assert.equal(r.out.retries, 2); assert.equal(r.out.body, '{"ok":1}');
assert.ok(r.waits[0] >= 5000 && r.waits[0] <= 6000 && r.waits[1] >= 15000 && r.waits[1] <= 18000, String(r.waits));
assert.ok(r.calls.every(c => c.signal instanceof AbortSignal), 'every request has a bounded timeout');

// Gives up after 3 retries (4 calls), third wait is 30s base.
r = await run([res(502), res(500), res(504), res(503)]);
assert.ok(r.out instanceof Error && /HTTP 503/.test(r.out.message)); assert.equal(r.waits.length, 3);
assert.ok(r.waits[2] >= 30000 && r.waits[2] <= 36000);

// Temporary 429 honours Retry-After seconds.
r = await run([res(429, '{"error":{"status":"RESOURCE_EXHAUSTED"}}', { 'retry-after': '7' }), res(200)]);
assert.deepEqual(r.waits, [7000]); assert.equal(r.out.retries, 1);

// 429 with Google RetryInfo hint and no header.
r = await run([res(429, '{"details":[{"retryDelay": "12s"}]}'), res(200)]);
assert.deepEqual(r.waits, [12000]);

// Daily quota exhausted: no retry.
r = await run([res(429, '{"quotaId":"GenerateRequestsPerDayPerProjectPerModel"}'), res(200)]);
assert.ok(/daily quota/.test(r.out.message)); assert.equal(r.waits.length, 0);

// Permanent auth/config errors: no retry, key redacted from the message.
for (const st of [400, 401, 403, 404]) {
  r = await run([res(st, 'bad key SECRETKEY'), res(200)], { redact: s => s.replaceAll('SECRETKEY', '[REDACTED]') });
  assert.ok(r.out instanceof Error && r.out.message.includes(`HTTP ${st}`) && !r.out.message.includes('SECRETKEY')); assert.equal(r.waits.length, 0);
}

// Network failure and timeout are retried; repeated failure gives up after 3 retries.
const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
r = await run([new TypeError('fetch failed'), timeout, res(200)]);
assert.equal(r.out.retries, 2);
r = await run([timeout, timeout, timeout, timeout]);
assert.ok(/network error after 3 retries/.test(r.out.message));

// Retry-After as an HTTP date in the past falls back to backoff; huge hints are capped at 120s.
assert.ok(retryDelayMs(res(503, '', { 'retry-after': 'Wed, 01 Jan 2020 00:00:00 GMT' }), '', 0, undefined, () => 0) === 5000);
assert.equal(retryDelayMs(res(429, '', { 'retry-after': '9999' }), '', 0), 120000);
console.log('gemini retry tests ok');
