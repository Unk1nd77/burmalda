import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTurnstile } from '../site/turnstile.js';
import { createThrowRequest } from '../site/throw-client.js';

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function setup(t) {
  const widgets = [], removed = [];
  const original = globalThis.turnstile;
  globalThis.turnstile = {
    render: (_, options) => { widgets.push(options); return widgets.length - 1; },
    remove: (id) => { removed.push(id); },
  };
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ turnstile_site_key: 'public-key' }) }));
  const status = { textContent: '' };
  const challenge = createTurnstile({ replaceChildren() {} }, status);
  t.after(() => { challenge.suspend(); globalThis.turnstile = original; });
  return { challenge, widgets, removed, status };
}

test('prefetch binds UUID, uses automatic recovery, never submits, and consumes token once', async (t) => {
  const { challenge, widgets, removed } = setup(t);
  challenge.prefetch('uuid-one');
  challenge.prefetch('uuid-one');
  await flush();
  assert.equal(widgets.length, 1);
  assert.equal(widgets[0].action, 'throw_grain');
  assert.equal(widgets[0].cData, 'uuid-one');
  for (const key of ['retry', 'refresh-expired', 'refresh-timeout']) assert.equal(widgets[0][key], 'auto');
  widgets[0].callback('token-one');
  assert.equal(await challenge.getToken('uuid-one'), 'token-one');
  assert.deepEqual(removed, [0]);
  const retry = challenge.getToken('uuid-one');
  await flush();
  assert.equal(widgets[1].cData, 'uuid-one');
  widgets[0].callback('late-old-token');
  assert.equal(challenge.waiting, true);
  widgets[1].callback('fresh-token');
  assert.equal(await retry, 'fresh-token');
});

test('different UUID discards old ready token and ignores late old callbacks', async (t) => {
  const { challenge, widgets } = setup(t);
  challenge.prefetch('first'); await flush();
  widgets[0].callback('old');
  const next = challenge.getToken('second'); await flush();
  widgets[0].callback('late');
  widgets[0]['error-callback']();
  assert.equal(challenge.waiting, true);
  assert.equal(widgets[1].cData, 'second');
  widgets[1].callback('new');
  assert.equal(await next, 'new');
});

for (const event of ['expired', 'timeout', 'error']) {
  test(`${event} invalidates cached token and accepts SDK auto-recovery for same UUID`, async (t) => {
    const { challenge, widgets, removed } = setup(t);
    challenge.prefetch('retry'); await flush();
    widgets[0].callback('stale');
    widgets[0][`${event}-callback`]();
    const next = challenge.getToken('retry');
    assert.equal(challenge.waiting, true);
    assert.deepEqual(removed, []); // keep widget alive for SDK auto retry/refresh
    widgets[0].callback('renewed');
    assert.equal(await next, 'renewed');
    assert.equal(widgets.length, 1);
  });
}

test('foreground error unlocks caller but leaves SDK auto retry active', async (t) => {
  const { challenge, widgets, removed } = setup(t);
  const waiting = challenge.getToken('same'); await flush();
  const rejected = assert.rejects(waiting, /временно недоступна/);
  widgets[0]['error-callback']();
  await rejected;
  assert.equal(challenge.waiting, false);
  assert.deepEqual(removed, []);
  widgets[0].callback('recovered');
  assert.equal(await challenge.getToken('same'), 'recovered');
});

test('expired wall-clock token is discarded even when background timers did not run', async (t) => {
  const { challenge, widgets } = setup(t);
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  challenge.prefetch('same'); await flush();
  widgets[0].callback('old');
  now += 240001;
  const next = challenge.getToken('same'); await flush();
  assert.equal(widgets.length, 2);
  widgets[1].callback('fresh');
  assert.equal(await next, 'fresh');
});

test('expiry timer refreshes in background without changing UUID', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { challenge, widgets } = setup(t);
  challenge.prefetch('same'); await flush();
  widgets[0].callback('old');
  t.mock.timers.tick(240000); await flush();
  assert.equal(widgets.length, 2);
  assert.equal(widgets[1].cData, 'same');
  widgets[1].callback('fresh');
  assert.equal(await challenge.getToken('same'), 'fresh');
});

test('foreground timeout and offline cancel safely; reconnect can prepare again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { challenge, widgets } = setup(t);
  const waiting = challenge.getToken('pending'); await flush();
  const rejected = assert.rejects(waiting, /слишком много времени/);
  t.mock.timers.tick(60000); await rejected;
  challenge.prefetch('pending'); await flush();
  widgets[1].callback('offline-token');
  challenge.suspend();
  const reconnect = challenge.getToken('pending'); await flush();
  widgets[1].callback('late-offline');
  assert.equal(challenge.waiting, true);
  widgets[2].callback('online');
  assert.equal(await reconnect, 'online');
});

test('failed config is retryable, never creates token or HTTP throw', async (t) => {
  const { challenge, widgets } = setup(t);
  globalThis.fetch.mock.mockImplementationOnce(async () => ({ ok: false }));
  await assert.rejects(challenge.getToken('id'), /не настроена/);
  assert.equal(widgets.length, 0);
  const retry = challenge.getToken('id'); await flush();
  widgets[0].callback('recovered');
  assert.equal(await retry, 'recovered');
});

test('HTTP network failure retries UUID with fresh token; no token reused after missing auth', async (t) => {
  const { challenge, widgets } = setup(t);
  let authorized = true;
  const client = { auth: { getSession: async () => ({ data: { session: authorized ? { access_token: 'test-only' } : null } }) } };
  const send = createThrowRequest(client, challenge);
  challenge.prefetch('same'); await flush();
  widgets[0].callback('one');
  const requests = [];
  globalThis.fetch.mock.mockImplementation(async (_, options) => {
    requests.push(JSON.parse(options.body));
    throw new Error('Response lost');
  });
  assert.equal((await send('same')).status, 0);
  challenge.prefetch('same'); await flush(); widgets[1].callback('two');
  assert.equal((await send('same')).status, 0);
  assert.deepEqual(requests, [
    { request_id: 'same', turnstile_token: 'one' },
    { request_id: 'same', turnstile_token: 'two' },
  ]);
  challenge.prefetch('same'); await flush(); widgets[2].callback('three');
  authorized = false;
  assert.equal((await send('same')).status, 401);
  challenge.prefetch('same'); await flush();
  assert.equal(widgets.length, 4);
  assert.equal(requests.length, 2);
});
