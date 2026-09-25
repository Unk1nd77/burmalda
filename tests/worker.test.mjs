import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';

const requestId = '11111111-1111-4111-8111-111111111111';
const env = {
  SUPABASE_URL: 'https://example.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SAND_WORKER_SECRET: 'test-worker-secret-that-is-longer-than-32-characters',
  TURNSTILE_SITE_KEY: 'test-public-site-key', TURNSTILE_SECRET_KEY: 'test-private-turnstile-key',
  THROW_IP_LIMITER: { limit: async () => ({ success: true }) },
  ASSETS: { fetch: async () => new Response('asset') },
};
const valid = { success: true, hostname: 'app.test', action: 'throw_grain', cdata: requestId };
const result = { round_id: 7, grain_number: 12, pot_cents: 300, round_closed: false,
  winner_grain: null, replayed: false, cooldown_ms: 8000, cooldown_remaining_ms: 8000,
  next_allowed_at: '2026-09-26T00:00:08.000Z' };
function request(body = {}, headers = {}, method = 'POST') {
  return new Request('https://app.test/api/throw-grain', {
    method, headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json',
      'cf-connecting-ip': '203.0.113.10', origin: 'https://app.test', ...headers },
    ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify({
      request_id: requestId, turnstile_token: 'test-token', ...body,
    }) } : {}),
  });
}
function stub(t, validation = valid, rpc = () => Response.json(result)) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('/siteverify')) return Response.json(validation);
    return rpc();
  });
  return calls;
}

test('success: edge rate limit → Siteverify → RPC, preserving user JWT and cooldown', async (t) => {
  const calls = stub(t);
  let key;
  const response = await worker.fetch(request({ ignored: 'not-forwarded' }), {
    ...env, THROW_IP_LIMITER: { limit: async (input) => { key = input.key; assert.equal(calls.length, 0); return { success: true }; } },
  });
  assert.equal(key, 'throw-grain:203.0.113.10');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), result);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    secret: env.TURNSTILE_SECRET_KEY, response: 'test-token', remoteip: '203.0.113.10',
  });
  const upstream = calls[1];
  assert.equal(upstream.url, 'https://example.supabase.co/rest/v1/rpc/throw_grain');
  assert.equal(upstream.options.headers.authorization, 'Bearer user-jwt');
  assert.equal(upstream.options.headers.apikey, env.SUPABASE_PUBLISHABLE_KEY);
  assert.deepEqual(JSON.parse(upstream.options.body), { p_request_id: requestId, p_gateway_secret: env.SAND_WORKER_SECRET });
  assert.ok(upstream.options.signal);
  assert.ok(calls[0].options.signal);
});

test('IP throttle returns 429 + Retry-After before parsing, verification or RPC; ignores spoofed IPs', async (t) => {
  const calls = stub(t);
  let key;
  const response = await worker.fetch(request('{broken', { 'x-forwarded-for': 'attacker' }), {
    ...env, THROW_IP_LIMITER: { limit: async (input) => { key = input.key; return { success: false }; } },
  });
  assert.equal(key, 'throw-grain:203.0.113.10');
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '60');
  assert.equal((await response.json()).code, 'IP_RATE_LIMITED');
  assert.equal(calls.length, 0);
});

test('missing edge IP never falls back to user-provided X-Forwarded-For', async (t) => {
  const calls = stub(t);
  const req = request({}, { 'x-forwarded-for': '203.0.113.20' });
  req.headers.delete('cf-connecting-ip');
  assert.equal((await worker.fetch(req, env)).status, 503);
  assert.equal(calls.length, 0);
});

test('configuration and limiter failures fail closed', async (t) => {
  const calls = stub(t);
  for (const missing of ['TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY', 'THROW_IP_LIMITER', 'SAND_WORKER_SECRET']) {
    assert.equal((await worker.fetch(request(), { ...env, [missing]: undefined })).status, 503, missing);
  }
  assert.equal((await worker.fetch(request(), { ...env, THROW_IP_LIMITER: { limit: async () => { throw new Error('down'); } } })).status, 503);
  assert.equal(calls.length, 0);
});

test('method, origin, auth, content-type, UUID, JSON and token rejected without upstream', async (t) => {
  const calls = stub(t);
  for (const [req, expected] of [
    [request({}, {}, 'GET'), 405], [request({}, { origin: 'https://evil.test' }), 403],
    [request({}, { authorization: '' }), 401], [request({}, { 'content-type': 'text/plain' }), 415],
    [request({ request_id: 'not-uuid' }), 400], [request('{broken'), 400],
    [request({ turnstile_token: '' }), 403], [request({ turnstile_token: 123 }), 403],
    [request({ turnstile_token: 'a'.repeat(2049) }), 403],
    [request('x'.repeat(4097), { 'content-length': '1' }), 413],
  ]) assert.equal((await worker.fetch(req, env)).status, expected);
  assert.equal(calls.length, 0);
});

test('expired, duplicate, forged, wrong hostname/action/request binding never reach RPC', async (t) => {
  for (const validation of [null, {}, { ...valid, success: false, 'error-codes': ['timeout-or-duplicate'] },
    { ...valid, success: 'true' }, { ...valid, hostname: 'evil.test' },
    { ...valid, action: 'login' }, { ...valid, cdata: 'other-request' }]) {
    const calls = stub(t, validation);
    const response = await worker.fetch(request(), env);
    assert.equal(response.status, 403);
    assert.equal(calls.length, 1);
    t.mock.restoreAll();
  }
});

test('Siteverify outages/malformed response fail closed, no error/secret leakage', async (t) => {
  for (const mode of ['network', 'json', 'http']) {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls++;
      if (mode === 'network') throw new Error(env.TURNSTILE_SECRET_KEY);
      return new Response('broken', { status: mode === 'http' ? 500 : 200 });
    });
    const response = await worker.fetch(request(), env);
    assert.equal(response.status, 503);
    assert.equal(calls, 1);
    assert.ok(!(await response.text()).includes(env.TURNSTILE_SECRET_KEY));
    t.mock.restoreAll();
  }
});

test('JWT rejection and authoritative DB cooldown pass through unchanged', async (t) => {
  for (const [status, payload] of [
    [401, { code: 'PGRST301', message: 'JWT expired' }],
    [400, { code: 'P0001', message: 'Wait before throwing again', details: JSON.stringify({ remaining_ms: 12345 }) }],
  ]) {
    stub(t, valid, () => Response.json(payload, { status }));
    const response = await worker.fetch(request(), env);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), payload);
    t.mock.restoreAll();
  }
});

test('upstream transport failure is ambiguous 502; fresh challenge can replay SAME request UUID', async (t) => {
  const calls = stub(t, valid, () => { throw new Error('lost response'); });
  assert.equal((await worker.fetch(request(), env)).status, 502);
  assert.equal(calls.length, 2);
  t.mock.restoreAll();
  const retry = stub(t, valid, () => Response.json({ ...result, replayed: true }));
  const response = await worker.fetch(request({ turnstile_token: 'fresh-token' }), env);
  assert.equal((await response.json()).replayed, true);
  assert.equal(JSON.parse(retry[1].options.body).p_request_id, requestId);
  assert.equal(JSON.parse(retry[0].options.body).response, 'fresh-token');
});

test('public config exposes only sitekey; assets and read-only traffic are not rate limited', async () => {
  const failingLimiter = { limit: () => { throw new Error('must not be called'); } };
  const response = await worker.fetch(new Request('https://app.test/api/public-config'), { ...env, THROW_IP_LIMITER: failingLimiter });
  assert.deepEqual(await response.json(), { turnstile_site_key: env.TURNSTILE_SITE_KEY });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await worker.fetch(new Request('https://app.test/api/public-config'), { ...env, TURNSTILE_SITE_KEY: '' })).status, 503);
  assert.equal(await (await worker.fetch(new Request('https://app.test/'), { ...env, THROW_IP_LIMITER: failingLimiter })).text(), 'asset');
  assert.equal((await worker.fetch(new Request('https://app.test/api/nope'), env)).status, 404);
});
