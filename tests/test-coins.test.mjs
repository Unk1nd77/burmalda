// Test coins in the Worker (migrations 021, 027): only TEST_COINS = "on" on a
// *.workers.dev host. No network: fetch is replaced, an unexpected upstream call fails the test.
// TEST_COINS is "on" only in the env objects below: the real wrangler.jsonc keeps it "off"
// (test coins credit the real ton_balance on the live real-TON site), see the last test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import worker from '../worker/index.js';

const env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SAND_WORKER_SECRET: 'test-worker-secret-that-is-longer-than-32-characters',
  GRAIN_PRICE_NANOTON: '8000000',
  TEST_COINS: 'on',
  THROW_RATE_LIMITER: { limit: async () => ({ success: true }) },
  ASSETS: { fetch: async () => new Response('asset', { status: 404 }) },
};
const DEV = 'https://burmalda.someone.workers.dev';
const MONEY_SETTINGS = 'https://example.supabase.co/rest/v1/rpc/get_money_settings';

async function upstream(reply, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init, body: init?.body ? JSON.parse(init.body) : null });
    if (!reply) throw new Error(`unexpected upstream call: ${url}`);
    return reply(String(url), init);
  };
  try { await run(calls); } finally { globalThis.fetch = original; }
}
const rpcReply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const coins = (origin = DEV, body = { request_id: randomUUID(), amount_nanoton: '1000000000' }, headers = {}) => new Request(`${origin}/api/test-coins`, {
  method: 'POST',
  headers: { authorization: 'Bearer player.jwt', 'content-type': 'application/json', origin, ...headers },
  body: JSON.stringify(body),
});
// /api/config also reads the database's money settings (027); here that call is refused, the config still comes.
const config = async (origin, overrides = {}) => (await worker.fetch(new Request(`${origin}/api/config`), { ...env, ...overrides })).json();

test('test coins: POST /api/test-coins calls grant_test_coins as the player, with the gateway secret', async () => {
  const requestId = randomUUID();
  await upstream(() => rpcReply({ replayed: false, credited_nanoton: '1000000000', ton_balance: '1000000000' }), async (calls) => {
    const response = await worker.fetch(coins(DEV, { request_id: requestId, amount_nanoton: '1000000000' }), env);
    assert.equal(response.status, 201);
    assert.equal((await response.json()).ton_balance, '1000000000');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://example.supabase.co/rest/v1/rpc/grant_test_coins');
    assert.equal(calls[0].init.headers.authorization, 'Bearer player.jwt');
    assert.deepEqual(calls[0].body, { p_request_id: requestId, p_amount_nanoton: '1000000000', p_gateway_secret: env.SAND_WORKER_SECRET });
  });
  // The amount is the player's, up to 10 TON; it goes to the database as given.
  await upstream(() => rpcReply({ replayed: false, credited_nanoton: '10000000000', ton_balance: '11000000000' }), async (calls) => {
    assert.equal((await worker.fetch(coins(DEV, { request_id: requestId, amount_nanoton: '10000000000' }), env)).status, 201);
    assert.equal(calls[0].body.p_amount_nanoton, '10000000000');
  });
  await upstream(null, async (calls) => {
    assert.equal((await config(DEV)).test_coins, true);
    assert.deepEqual(calls.map((call) => call.url), [MONEY_SETTINGS]);
  });
});

test('test coins: 404 without TEST_COINS = "on" or off *.workers.dev; 503 on the closed domain; nothing reaches the database', async () => {
  await upstream(null, async (calls) => {
    for (const value of [undefined, '', 'off', 'ON', 'true']) {
      assert.equal((await worker.fetch(coins(), { ...env, TEST_COINS: value })).status, 404, String(value));
      assert.equal((await config(DEV, { TEST_COINS: value })).test_coins, false);
    }
    for (const origin of ['http://127.0.0.1:8787', 'https://localhost', 'https://workers.dev.evil.example', 'https://example.com']) {
      assert.equal((await worker.fetch(coins(origin), env)).status, 404, origin);
      assert.equal((await config(origin)).test_coins, false, origin);
    }
    assert.equal((await worker.fetch(coins('https://burmalda.fans'), env)).status, 503);
    // Only /api/config's money settings were asked; never grant_test_coins.
    assert.ok(calls.length > 0);
    assert.ok(calls.every((call) => call.url === MONEY_SETTINGS));
  });
});

test('test coins: the usual guards — rate limit, sign-in token, same origin, request id; refusals in Russian', async () => {
  await upstream(null, async () => {
    const limited = { ...env, THROW_RATE_LIMITER: { limit: async ({ key }) => ({ success: !key.startsWith('test-coins:') }) } };
    assert.equal((await worker.fetch(coins(), limited)).status, 429);
    assert.equal((await worker.fetch(coins(DEV, undefined, { authorization: '' }), env)).status, 401);
    assert.equal((await worker.fetch(coins(DEV, undefined, { origin: 'https://evil.example' }), env)).status, 403);
    assert.equal((await worker.fetch(coins(DEV, { request_id: 'nope', amount_nanoton: '1000000000' }), env)).status, 400);
    // The amount: a string of nanoTON, more than 0 and at most 10 TON.
    for (const amount_nanoton of [undefined, 1000000000, '0', '-1', '1.5', '1e9', '10000000001', '00001', ' 1000000000', '999999999999']) {
      const response = await worker.fetch(coins(DEV, { request_id: randomUUID(), amount_nanoton }), env);
      assert.equal(response.status, 400, String(amount_nanoton));
      assert.equal((await response.json()).code, 'INVALID_AMOUNT', String(amount_nanoton));
    }
  });
  await upstream(() => rpcReply({ code: 'PT403', hint: 'SIGN_IN_REQUIRED', message: 'Sign in' }, 403), async () => {
    const response = await worker.fetch(coins(), env);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).message, 'Войдите в профиль.');
  });
});

test('wrangler.jsonc: TEST_COINS is "off" (the live site is real TON) with its «remove at launch» note', () => {
  // Test coins credit the real ton_balance: "on" belongs only to a separate test deployment, never to this config.
  const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.match(text, /REMOVE AT LAUNCH[\s\S]{0,300}"TEST_COINS": "off"/);
  assert.equal([...text.matchAll(/"TEST_COINS"\s*:/g)].length, 1);
  assert.doesNotMatch(text, /"TEST_COINS"\s*:\s*"on"/);
});
