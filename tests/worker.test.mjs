import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';

const env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SAND_WORKER_SECRET: 'test-worker-secret-that-is-longer-than-32-characters',
  ASSETS: { fetch: async () => new Response('asset') },
};
const requestId = '11111111-1111-4111-8111-111111111111';

test('throw proxy rejects unauthenticated and malformed requests before upstream', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{}'); };
  try {
    let response = await worker.fetch(new Request('https://app.test/api/throw-grain', {
      method: 'POST',
      body: JSON.stringify({ request_id: requestId }),
      headers: { 'content-type': 'application/json' },
    }), env);
    assert.equal(response.status, 401);

    response = await worker.fetch(new Request('https://app.test/api/throw-grain', {
      method: 'POST',
      body: JSON.stringify({ request_id: 'not-a-uuid' }),
      headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    }), env);
    assert.equal(response.status, 400);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('throw proxy fails closed when gateway secret is missing', async () => {
  const response = await worker.fetch(new Request('https://app.test/api/throw-grain', {
    method: 'POST',
    headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
    body: JSON.stringify({ request_id: requestId }),
  }), { ...env, SAND_WORKER_SECRET: undefined });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'GATEWAY_NOT_CONFIGURED');
});

test('throw proxy forwards user auth, publishable key, request id and gateway secret in RPC body', async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, options) => {
    captured = { url: String(url), options };
    return new Response(JSON.stringify({
      round_id: 7, grain_number: 12, pot_cents: 300,
      round_closed: false, winner_grain: null, replayed: false,
      cooldown_ms: 8000,
      cooldown_remaining_ms: 8000,
      next_allowed_at: '2026-09-26T00:00:08.000Z',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const response = await worker.fetch(new Request('https://app.test/api/throw-grain', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: requestId, ignored: 'not-forwarded' }),
    }), env);

    assert.equal(response.status, 200);
    assert.equal(captured.url, 'https://example.supabase.co/rest/v1/rpc/throw_grain');
    assert.equal(captured.options.headers.authorization, 'Bearer user-jwt');
    assert.equal(captured.options.headers.apikey, 'sb_publishable_test');
    assert.equal(captured.options.headers['x-sand-worker-key'], undefined);
    assert.deepEqual(JSON.parse(captured.options.body), { p_request_id: requestId, p_gateway_secret: env.SAND_WORKER_SECRET });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      round_id: 7,
      grain_number: 12,
      pot_cents: 300,
      round_closed: false,
      winner_grain: null,
      replayed: false,
      cooldown_ms: 8000,
      cooldown_remaining_ms: 8000,
      next_allowed_at: '2026-09-26T00:00:08.000Z',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('throw proxy preserves Supabase error status and payload', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    JSON.stringify({
      code: 'P0001',
      message: 'Wait before throwing again',
      details: JSON.stringify({
        cooldown_ms: 15000,
        remaining_ms: 12345,
        next_allowed_at: '2026-09-26T00:00:12.345Z',
      }),
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  );
  try {
    const response = await worker.fetch(new Request('https://app.test/api/throw-grain', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: requestId }),
    }), env);
    assert.equal(response.status, 400);
    const payload = await response.json();
    assert.equal(payload.code, 'P0001');
    assert.deepEqual(JSON.parse(payload.details), {
      cooldown_ms: 15000,
      remaining_ms: 12345,
      next_allowed_at: '2026-09-26T00:00:12.345Z',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
