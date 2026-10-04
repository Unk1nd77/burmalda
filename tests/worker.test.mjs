import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';

const env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SAND_WORKER_SECRET: 'test-worker-secret-that-is-longer-than-32-characters',
  THROW_RATE_LIMITER: { limit: async () => ({ success: true }) },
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


test('edge limiter rejects before parsing or upstream and returns Retry-After', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{}'); };
  try {
    let key;
    const response = await worker.fetch(new Request('https://app.test/api/throw-grain', {
      method: 'POST',
      headers: {
        authorization: 'Bearer user-jwt',
        'content-type': 'application/json',
        'cf-connecting-ip': '203.0.113.10',
        'x-forwarded-for': '198.51.100.99',
      },
      body: '{broken',
    }), {
      ...env,
      THROW_RATE_LIMITER: {
        limit: async (input) => { key = input.key; return { success: false }; },
      },
    });
    assert.equal(key, 'throw:203.0.113.10');
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '60');
    assert.equal((await response.json()).code, 'RATE_LIMITED');
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('missing edge IP uses shared unknown bucket and never trusts X-Forwarded-For', async () => {
  const originalFetch = globalThis.fetch;
  let key;
  globalThis.fetch = async () => Response.json({ ok: true });
  try {
    const response = await worker.fetch(new Request('https://app.test/api/throw-grain', {
      method: 'POST',
      headers: {
        authorization: 'Bearer user-jwt',
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.20',
      },
      body: JSON.stringify({ request_id: requestId }),
    }), {
      ...env,
      THROW_RATE_LIMITER: {
        limit: async (input) => { key = input.key; return { success: true }; },
      },
    });
    assert.equal(response.status, 200);
    assert.equal(key, 'throw:unknown');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('origin, content type, body size and missing limiter are rejected before RPC', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{}'); };
  try {
    const common = {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: requestId }),
    };

    let response = await worker.fetch(new Request('https://app.test/api/throw-grain', {
      ...common,
      headers: { ...common.headers, origin: 'https://evil.test' },
    }), env);
    assert.equal(response.status, 403);

    response = await worker.fetch(new Request('https://app.test/api/throw-grain', {
      ...common,
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'text/plain' },
    }), env);
    assert.equal(response.status, 415);

    response = await worker.fetch(new Request('https://app.test/api/throw-grain', {
      ...common,
      body: 'x'.repeat(4097),
    }), env);
    assert.equal(response.status, 413);

    response = await worker.fetch(new Request('https://app.test/api/throw-grain', common), {
      ...env,
      THROW_RATE_LIMITER: undefined,
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'EDGE_UNAVAILABLE');

    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('upstream transport failure is ambiguous and secrets are not returned', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error(env.SAND_WORKER_SECRET); };
  const originalError = console.error;
  console.error = () => {};
  try {
    const response = await worker.fetch(new Request('https://app.test/api/throw-grain', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: requestId }),
    }), env);
    assert.equal(response.status, 502);
    const text = await response.text();
    assert.equal(text.includes(env.SAND_WORKER_SECRET), false);
    assert.match(text, /UPSTREAM_UNAVAILABLE/);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
});

test('non-API requests use assets and unknown API routes return 404', async () => {
  const asset = await worker.fetch(new Request('https://app.test/'), env);
  assert.equal(await asset.text(), 'asset');
  const missing = await worker.fetch(new Request('https://app.test/api/nope'), env);
  assert.equal(missing.status, 404);
});

test('closed custom domain serves the maintenance page and never reaches assets or RPC', async () => {
  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  let assetCalls = 0;
  globalThis.fetch = async () => { upstreamCalls++; return new Response('{}'); };
  const closedEnv = { ...env, ASSETS: { fetch: async () => { assetCalls++; return new Response('asset'); } } };
  try {
    for (const path of ['/', '/app.js', '/some/deep/link']) {
      const page = await worker.fetch(new Request(`https://burmalda.fans${path}`), closedEnv);
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-type'), /^text\/html/);
      assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.equal(page.headers.get('cache-control'), 'no-store');
      assert.match(await page.text(), /Скоро здесь что-то будет/);
    }

    const api = await worker.fetch(new Request('https://burmalda.fans/api/throw-grain', {
      method: 'POST',
      headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: requestId }),
    }), closedEnv);
    assert.equal(api.status, 503);
    assert.equal((await api.json()).code, 'SITE_NOT_LIVE');

    assert.equal(assetCalls, 0);
    assert.equal(upstreamCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
