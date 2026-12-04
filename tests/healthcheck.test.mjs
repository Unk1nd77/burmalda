import assert from 'node:assert/strict';
import test from 'node:test';
import { healthcheckPing } from '../worker/index.js';

test('cron run pings healthchecks.io only when HEALTHCHECK_URL is an https address', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push([String(url), init.method]); return new Response('OK'); };
  try {
    assert.equal(healthcheckPing({}, false), null);
    assert.equal(healthcheckPing({ HEALTHCHECK_URL: 'http://hc-ping.com/x' }, false), null);
    await healthcheckPing({ HEALTHCHECK_URL: 'https://hc-ping.com/abc/' }, false);
    await healthcheckPing({ HEALTHCHECK_URL: 'https://hc-ping.com/abc' }, true);
    assert.deepEqual(calls, [['https://hc-ping.com/abc', 'POST'], ['https://hc-ping.com/abc/fail', 'POST']]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a failed ping never breaks the cron run', async () => {
  const realFetch = globalThis.fetch;
  const realError = console.error;
  globalThis.fetch = async () => { throw new Error('offline'); };
  console.error = () => {};
  try {
    await assert.doesNotReject(healthcheckPing({ HEALTHCHECK_URL: 'https://hc-ping.com/abc' }, false));
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
  }
});
