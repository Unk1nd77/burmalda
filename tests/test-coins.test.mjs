// «+1 TON (тест)» in the Worker (migration 021): only TEST_COINS = "on" on a
// *.workers.dev host. No network: fetch is replaced, an unexpected upstream call fails the test.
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
const coins = (origin = DEV, body = { request_id: randomUUID() }, headers = {}) => new Request(`${origin}/api/test-coins`, {
  method: 'POST',
  headers: { authorization: 'Bearer player.jwt', 'content-type': 'application/json', origin, ...headers },
  body: JSON.stringify(body),
});
const config = async (origin, overrides = {}) => (await worker.fetch(new Request(`${origin}/api/config`), { ...env, ...overrides })).json();

test('test coins: POST /api/test-coins calls grant_test_coins as the player, with the gateway secret', async () => {
  const requestId = randomUUID();
  await upstream(() => rpcReply({ replayed: false, credited_nanoton: '1000000000', ton_balance: '1000000000' }), async (calls) => {
    const response = await worker.fetch(coins(DEV, { request_id: requestId }), env);
    assert.equal(response.status, 201);
    assert.equal((await response.json()).ton_balance, '1000000000');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://example.supabase.co/rest/v1/rpc/grant_test_coins');
    assert.equal(calls[0].init.headers.authorization, 'Bearer player.jwt');
    assert.deepEqual(calls[0].body, { p_request_id: requestId, p_gateway_secret: env.SAND_WORKER_SECRET });
  });
  assert.equal((await config(DEV)).test_coins, true);
});

test('test coins: 404 without TEST_COINS = "on" or off *.workers.dev; 503 on the closed domain; nothing reaches the database', async () => {
  await upstream(null, async () => {
    for (const value of [undefined, '', 'off', 'ON', 'true']) {
      assert.equal((await worker.fetch(coins(), { ...env, TEST_COINS: value })).status, 404, String(value));
      assert.equal((await config(DEV, { TEST_COINS: value })).test_coins, false);
    }
    for (const origin of ['http://127.0.0.1:8787', 'https://localhost', 'https://workers.dev.evil.example', 'https://example.com']) {
      assert.equal((await worker.fetch(coins(origin), env)).status, 404, origin);
      assert.equal((await config(origin)).test_coins, false, origin);
    }
    assert.equal((await worker.fetch(coins('https://burmalda.fans'), env)).status, 503);
  });
});

test('test coins: the usual guards — rate limit, sign-in token, same origin, request id; refusals in Russian', async () => {
  await upstream(null, async () => {
    const limited = { ...env, THROW_RATE_LIMITER: { limit: async ({ key }) => ({ success: !key.startsWith('test-coins:') }) } };
    assert.equal((await worker.fetch(coins(), limited)).status, 429);
    assert.equal((await worker.fetch(coins(DEV, undefined, { authorization: '' }), env)).status, 401);
    assert.equal((await worker.fetch(coins(DEV, undefined, { origin: 'https://evil.example' }), env)).status, 403);
    assert.equal((await worker.fetch(coins(DEV, { request_id: 'nope' }), env)).status, 400);
  });
  await upstream(() => rpcReply({ code: 'PT403', hint: 'SIGN_IN_REQUIRED', message: 'Sign in' }, 403), async () => {
    const response = await worker.fetch(coins(), env);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).message, 'Войдите в профиль.');
  });
});

test('wrangler.jsonc: TEST_COINS is on with a «remove at launch» note', () => {
  const text = readFileSync('wrangler.jsonc', 'utf8');
  assert.match(text, /REMOVE AT LAUNCH[\s\S]{0,300}"TEST_COINS": "on"/);
});
