// Fault-injection tests for makeApi retry behaviour (no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApi } from '../node/bot.mjs';

const ok = (doc) => ({ ok: true, status: 200, text: async () => JSON.stringify(doc) });
const httpErr = (status) => ({ ok: false, status, text: async () => 'err' });
const noSleep = async () => {};

test('GET retries transient fetch failure then succeeds', async () => {
  let calls = 0;
  const api = makeApi('https://example.test', 'k', {
    sleep: noSleep,
    fetchImpl: async () => {
      calls++;
      if (calls < 3) throw new TypeError('fetch failed');
      return ok({ equity: '100000' });
    },
  });
  assert.deepEqual(await api('/v1/account'), { equity: '100000' });
  assert.equal(calls, 3);
});

test('GET gives up after bounded attempts', async () => {
  let calls = 0;
  const api = makeApi('https://example.test', 'k', {
    sleep: noSleep, maxAttempts: 4,
    fetchImpl: async () => { calls++; throw new TypeError('fetch failed'); },
  });
  await assert.rejects(() => api('/v1/fills'), /fetch failed/);
  assert.equal(calls, 4);
});

test('429 is never retried', async () => {
  let calls = 0;
  const api = makeApi('https://example.test', 'k', {
    sleep: noSleep,
    fetchImpl: async () => { calls++; return httpErr(429); },
  });
  await assert.rejects(() => api('/v1/account'), /HTTP 429/);
  assert.equal(calls, 1);
});

test('503 GET is retried, 400 GET is not', async () => {
  let calls = 0;
  const api503 = makeApi('https://example.test', 'k', {
    sleep: noSleep,
    fetchImpl: async () => (++calls < 2 ? httpErr(503) : ok({ ok: 1 })),
  });
  assert.deepEqual(await api503('/v1/clock'), { ok: 1 });
  assert.equal(calls, 2);
  calls = 0;
  const api400 = makeApi('https://example.test', 'k', {
    sleep: noSleep,
    fetchImpl: async () => { calls++; return httpErr(400); },
  });
  await assert.rejects(() => api400('/v1/account'), /HTTP 400/);
  assert.equal(calls, 1);
});

test('POST is never auto-retried by makeApi', async () => {
  let calls = 0;
  const api = makeApi('https://example.test', 'k', {
    sleep: noSleep,
    fetchImpl: async () => { calls++; throw new TypeError('fetch failed'); },
  });
  await assert.rejects(() => api('/v1/orders', { method: 'POST', body: '{}' }), /fetch failed/);
  assert.equal(calls, 1);
});
