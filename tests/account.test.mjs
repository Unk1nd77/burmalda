import test from 'node:test';
import assert from 'node:assert/strict';
import { beginCell } from '@ton/core';
import worker from '../worker/index.js';

const WALLET = 'UQBTv_M24QMqbiyEhnjNCfYU50L2RfmH9JCUiTw1xpknCQqR';
const env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SAND_WORKER_SECRET: 'test-worker-secret-that-is-longer-than-32-characters',
  TON_WALLET_ADDRESS: WALLET,
  GRAIN_PRICE_NANOTON: '8000000',
  THROW_RATE_LIMITER: { limit: async () => ({ success: true }) },
  ASSETS: { fetch: async () => new Response('asset') },
};
const REQUEST_ID = '44444444-4444-4444-8444-444444444444';

const post = (path, body, { headers = {}, environment = env } = {}) => worker.fetch(new Request(`https://app.test${path}`, {
  method: 'POST',
  headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
}), environment);

// Routes outbound fetches by URL part; anything unexpected fails the test.
async function withUpstreams(routes, run) {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const calls = [];
  console.error = () => {};
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    const route = Object.keys(routes).find((part) => call.url.includes(part));
    if (!route) throw new Error(`Unexpected upstream call: ${call.url}`);
    return routes[route](call);
  };
  try { await run(calls); }
  finally { globalThis.fetch = originalFetch; console.error = originalError; }
}

const refusal = (status, hint, extra = {}) => () => Response.json({ code: `PT${status}`, message: hint, hint, ...extra }, { status });

test('config tells the page the grain price, packs, top-up and withdrawal amounts, and is cacheable', async () => {
  // The money settings are the database's (027), asked by the Worker as itself — never with a player's session.
  const settings = { ton_usd_rate: '2.5', withdraw_min_nanoton: '100000000', withdraw_fee_nanoton: '10000000' };
  await withUpstreams({ '/rpc/get_money_settings': () => Response.json(settings) }, async (calls) => {
    const response = await worker.fetch(new Request('https://app.test/api/config'), env);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /^public, max-age=60$/);
    assert.deepEqual(await response.json(), {
      currency: 'TON',
      grain_price_nanoton: '8000000',
      packs: [10, 50, 100],
      withdraw: { min_nanoton: '100000000', fee_nanoton: '10000000' },
      topup: {
        ton: { min_nanoton: '500000000', max_nanoton: '10000000000000', amounts_nanoton: ['500000000', '1000000000', '5000000000'] },
        // 0.5 TON at 2.5 USD/TON = 1.25 USDT minimum; credited as TON at the rate.
        usdt: { rate: '2.5', min_micro: '1250000', max_micro: '100000000000', amounts_micro: ['5000000', '10000000'], gas_nanoton: '50000000' },
        stars: null,
      },
      login: { ton: true, telegram: null },
      test_coins: false, // only TEST_COINS = "on" on *.workers.dev (tests/test-coins.test.mjs)
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://example.supabase.co/rest/v1/rpc/get_money_settings');
    assert.equal(calls[0].headers.authorization, undefined);
    assert.deepEqual(calls[0].body, { p_gateway_secret: env.SAND_WORKER_SECRET });

    const custom = await (await worker.fetch(new Request('https://app.test/api/config'), { ...env, TOPUP_MIN_NANOTON: '2000000000' })).json();
    // The quick buttons at or above the minimum (3200bb3); only when none is left, the minimum itself.
    assert.deepEqual(custom.topup.ton.amounts_nanoton, ['5000000000']);
    assert.equal(custom.topup.ton.min_nanoton, '2000000000');
    const high = await (await worker.fetch(new Request('https://app.test/api/config'), { ...env, TOPUP_MIN_NANOTON: '20000000000' })).json();
    assert.deepEqual(high.topup.ton.amounts_nanoton, ['20000000000']);

    const off = await (await worker.fetch(new Request('https://app.test/api/config'), { ...env, TON_WALLET_ADDRESS: '' })).json();
    assert.equal(off.topup.ton, null);
    assert.equal(off.topup.usdt, null);
    assert.equal((await worker.fetch(new Request('https://app.test/api/config', { method: 'POST' }), env)).status, 405);
  });
  // The database does not answer: no rate, so no USDT top-up; the Worker's own minimum for withdrawals.
  await withUpstreams({ '/rpc/get_money_settings': () => new Response('{}', { status: 503 }) }, async () => {
    const config = await (await worker.fetch(new Request('https://app.test/api/config'), env)).json();
    assert.equal(config.topup.usdt, null);
    assert.equal(config.topup.ton.min_nanoton, '500000000');
    assert.deepEqual(config.withdraw, { min_nanoton: '100000000', fee_nanoton: null });
  });
});

test('profile, logout, buy and top-up need a session, same origin and JSON before any upstream call', async () => {
  await withUpstreams({}, async (calls) => {
    for (const path of ['/api/account/profile', '/api/account/logout', '/api/account/buy', '/api/account/topup']) {
      assert.equal((await post(path, {}, { headers: { authorization: '' } })).status, 401, path);
      assert.equal((await post(path, {}, { headers: { origin: 'https://evil.test' } })).status, 403, path);
      assert.equal((await post(path, {}, { headers: { 'content-type': 'text/plain' } })).status, 415, path);
      assert.equal((await worker.fetch(new Request(`https://app.test${path}`), env)).status, 405, path);
    }
    assert.equal(calls.length, 0);
  });
});

test('the profile asks the database to finish a Google sign-in only when the page says it is back from Google (audit2 L2)', async () => {
  await withUpstreams({ '/rpc/get_profile': () => Response.json({ signed_in: false }) }, async (calls) => {
    await post('/api/account/profile', { google: true });
    await post('/api/account/profile', { google: 'yes' });
    assert.deepEqual(calls.map((call) => call.body), [
      { p_google_sign_in: true, p_gateway_secret: env.SAND_WORKER_SECRET },
      { p_gateway_secret: env.SAND_WORKER_SECRET },
    ]);
  });
});

test('unlinking a sign-in method and signing out the other devices (audit2 H2)', async () => {
  const profile = { signed_in: true, nickname: 'Вася', ton_balance: '0', grain_balance: 0, identities: [{ provider: 'ton', label: null }], signed_out: 1 };
  await withUpstreams({
    '/rpc/unlink_identity': () => Response.json(profile),
    '/rpc/sign_out_other_sessions': () => Response.json(profile),
  }, async (calls) => {
    for (const provider of [undefined, 'TON', 'github', 42]) {
      const response = await post('/api/account/unlink', { provider });
      assert.equal(response.status, 400, String(provider));
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(await (await post('/api/account/unlink', { provider: 'telegram' })).json(), profile);
    assert.deepEqual(await (await post('/api/account/logout-others', {})).json(), profile);
    assert.deepEqual(calls.map((call) => [call.url.split('/rpc/')[1], call.body, call.headers.authorization]), [
      ['unlink_identity', { p_provider: 'telegram', p_gateway_secret: env.SAND_WORKER_SECRET }, 'Bearer user-jwt'],
      ['sign_out_other_sessions', { p_gateway_secret: env.SAND_WORKER_SECRET }, 'Bearer user-jwt'],
    ]);
  });
  for (const [hint, status, words] of [['LAST_SIGN_IN_METHOD', 409, /единственный/], ['OLDER_SIGN_IN_METHOD', 403, /раньше/], ['REAUTH_REQUIRED', 403, /войдите заново/]]) {
    await withUpstreams({ '/rpc/unlink_identity': refusal(status, hint) }, async () => {
      const response = await post('/api/account/unlink', { provider: 'ton' });
      assert.equal(response.status, status);
      const body = await response.json();
      assert.equal(body.code, hint);
      assert.match(body.message, words);
    });
  }
  await withUpstreams({}, async (calls) => {
    for (const path of ['/api/account/unlink', '/api/account/logout-others']) {
      assert.equal((await post(path, { provider: 'ton' }, { headers: { authorization: '' } })).status, 401, path);
      assert.equal((await post(path, { provider: 'ton' }, { headers: { origin: 'https://evil.test' } })).status, 403, path);
    }
    assert.equal(calls.length, 0);
  });
});

test('profile and logout pass the player JWT and the gateway secret', async () => {
  await withUpstreams({
    '/rpc/get_profile': () => Response.json({ signed_in: false }),
    '/rpc/sign_out_profile': () => Response.json({ signed_in: false }),
  }, async (calls) => {
    assert.deepEqual(await (await post('/api/account/profile', {})).json(), { signed_in: false });
    assert.deepEqual(await (await post('/api/account/logout', {})).json(), { signed_in: false });
    for (const call of calls) {
      assert.equal(call.headers.authorization, 'Bearer user-jwt');
      assert.deepEqual(call.body, { p_gateway_secret: env.SAND_WORKER_SECRET });
    }
  });
  const response = await post('/api/account/profile', {}, { environment: { ...env, SAND_WORKER_SECRET: 'short' } });
  assert.equal(response.status, 503);
});

test('buy validates the request id and the pack before the database', async () => {
  await withUpstreams({}, async (calls) => {
    for (const body of [{ grains: 10 }, { request_id: 'nope', grains: 10 }]) {
      const response = await post('/api/account/buy', body);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).code, 'INVALID_REQUEST_ID');
    }
    for (const grains of [0, -10, 1, 11, 2.5, '10', null, 1e9, Number.NaN, 1000]) {
      const response = await post('/api/account/buy', { request_id: REQUEST_ID, grains });
      assert.equal(response.status, 400, String(grains));
      assert.equal((await response.json()).code, 'INVALID_GRAINS');
    }
    for (const broken of [{ ...env, GRAIN_PRICE_NANOTON: '0' }, { ...env, GRAIN_PRICE_NANOTON: 'abc' }, { ...env, SAND_WORKER_SECRET: '' }]) {
      const response = await post('/api/account/buy', { request_id: REQUEST_ID, grains: 10 }, { environment: broken });
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, 'PAYMENTS_NOT_CONFIGURED');
    }
    assert.equal(calls.length, 0);
  });
});

test('buy sends no price at all — the database charges its own (audit2 M2), never one from the browser', async () => {
  const result = { replayed: false, grains: 50, cost_nanoton: '500000000', ton_balance: '500000000', grain_balance: 50 };
  await withUpstreams({ '/rpc/buy_grains': () => Response.json(result) }, async (calls) => {
    const response = await post('/api/account/buy', { request_id: REQUEST_ID.toUpperCase(), grains: 50, price_nanoton: '1' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), result);
    assert.equal(calls[0].headers.authorization, 'Bearer user-jwt');
    assert.deepEqual(calls[0].body, {
      p_request_id: REQUEST_ID,
      p_grains: 50,
      p_gateway_secret: env.SAND_WORKER_SECRET,
    });
  });
});

test('not enough TON comes back as 402 with the balance and the cost (the database\'s cost)', async () => {
  await withUpstreams({
    '/rpc/buy_grains': refusal(402, 'INSUFFICIENT_BALANCE', { details: JSON.stringify({ ton_balance: '30000000', cost_nanoton: '200000000' }) }),
  }, async () => {
    const response = await post('/api/account/buy', { request_id: REQUEST_ID, grains: 10 });
    assert.equal(response.status, 402);
    assert.deepEqual(await response.json(), {
      code: 'INSUFFICIENT_BALANCE', message: 'Не хватает денег на балансе.', ton_balance: '30000000', cost_nanoton: '200000000',
    });
  });
});

test('database refusals keep their code; unknown failures and outages become 502 without secrets', async () => {
  await withUpstreams({ '/rpc/buy_grains': refusal(403, 'SIGN_IN_REQUIRED') }, async () => {
    const response = await post('/api/account/buy', { request_id: REQUEST_ID, grains: 10 });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { code: 'SIGN_IN_REQUIRED', message: 'Войдите в профиль.' });
  });
  await withUpstreams({ '/rpc/buy_grains': () => Response.json({ code: '42501', message: 'Worker gateway required' }, { status: 403 }) }, async () => {
    const response = await post('/api/account/buy', { request_id: REQUEST_ID, grains: 10 });
    assert.equal(response.status, 502);
  });
  await withUpstreams({ '/rpc/buy_grains': () => { throw new Error(`down ${env.SAND_WORKER_SECRET} Bearer user-jwt`); } }, async () => {
    const response = await post('/api/account/buy', { request_id: REQUEST_ID, grains: 10 });
    assert.equal(response.status, 502);
    const text = await response.text();
    assert.match(text, /второй раз не спишется/);
    assert.equal(text.includes(env.SAND_WORKER_SECRET), false);
    assert.equal(text.includes('user-jwt'), false);
  });
});

test('TON top-up validates the amount, records the payment and returns the transfer', async () => {
  await withUpstreams({ '/rpc/create_topup': () => Response.json({ status: 'created' }) }, async (calls) => {
    for (const amount_nanoton of [undefined, 500000000, '499999999', '0', '-1', '0.5', '1e9', '10000000000001', ' 500000000', '0500000000']) {
      const response = await post('/api/account/topup', { amount_nanoton });
      assert.equal(response.status, 400, String(amount_nanoton));
      assert.equal((await response.json()).code, 'INVALID_AMOUNT');
    }
    assert.equal(calls.length, 0);

    const response = await post('/api/account/topup', { amount_nanoton: '1000000000' });
    assert.equal(response.status, 201);
    const result = await response.json();
    // For TON Connect: one message to the game wallet, the payment id as its comment.
    assert.match(result.payment_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(result, {
      payment_id: result.payment_id,
      currency: 'ton',
      message: {
        address: WALLET,
        amount_nanoton: '1000000000',
        payload: beginCell().storeUint(0, 32).storeStringTail(result.payment_id).endCell().toBoc().toString('base64'),
      },
    });
    assert.equal(calls[0].headers.authorization, 'Bearer user-jwt');
    assert.deepEqual(calls[0].body, {
      p_payment_id: result.payment_id,
      p_provider: 'ton',
      p_amount: '1000000000',
      p_credit_nanoton: null,
      p_gateway_secret: env.SAND_WORKER_SECRET,
    });
  });
});

test('TON top-up is off without a wallet and refused for a guest', async () => {
  await withUpstreams({ '/rpc/create_topup': refusal(403, 'SIGN_IN_REQUIRED') }, async (calls) => {
    let response = await post('/api/account/topup', { amount_nanoton: '500000000' }, { environment: { ...env, TON_WALLET_ADDRESS: undefined } });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'PAYMENTS_NOT_CONFIGURED');
    assert.equal(calls.length, 0);

    response = await post('/api/account/topup', { amount_nanoton: '500000000' });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'SIGN_IN_REQUIRED');
  });
});

test('account routes stay closed on the custom domain', async () => {
  for (const path of ['/api/config', '/api/account/profile', '/api/account/buy']) {
    const response = await worker.fetch(new Request(`https://burmalda.fans${path}`, { method: 'POST' }), env);
    assert.equal(response.status, 503);
  }
});

test('nickname: Unicode letters pass; markup, invisible characters and wrong lengths never reach the database', async () => {
  const saved = { signed_in: true, nickname: 'Вася Пупкин', ton_balance: '0', grain_balance: 0, identities: [] };
  await withUpstreams({ '/rpc/set_nickname': () => Response.json(saved) }, async (calls) => {
    for (const nickname of [
      '<img src=x onerror=alert(1)>', '<b>Вася</b>', '"; DROP TABLE', "it's", 'a&b', 'x', ' y ', '   ', '__', '--',
      'Вася\u202Eпупкин', 'zero\u200Bwidth', 'nul\u0000', 'bell\u0007', 'эмодзи😀', 'a'.repeat(21), 42, null, undefined, ['Вася'],
      // audit2 M5: letters that draw nothing or are drawn 3–4 letters wide, and the feed's own words.
      '\u3164\u3164', '\u3164.', '\uFFA0\uFFA0', '\u115F\u1160', '\uFDFA'.repeat(20), '\u{1242B}'.repeat(20),
      'Ваша песчинка', 'ваша  ПЕСЧИНКА', 'Вы', 'ВЫ',
    ]) {
      const response = await post('/api/account/nickname', { nickname });
      assert.equal(response.status, 400, JSON.stringify(nickname));
      assert.equal((await response.json()).code, 'INVALID_NICKNAME');
    }
    assert.equal(calls.length, 0);

    const response = await post('/api/account/nickname', { nickname: '  Вася   Пупкин ' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), saved);
    assert.deepEqual(calls[0].body, { p_nickname: 'Вася Пупкин', p_gateway_secret: env.SAND_WORKER_SECRET });
    assert.equal(calls[0].headers.authorization, 'Bearer user-jwt');

    // Tabs and line breaks are spaces like any other: collapsed into one.
    await post('/api/account/nickname', { nickname: 'tab\tand\nline' });
    assert.equal(calls.at(-1).body.p_nickname, 'tab and line');

    for (const ok of ['vovan228', 'Тёмный_Лорд', 'marina.k', 'Ли', 'Ωmega-7', 'é'.normalize('NFD') + 'mile']) {
      assert.equal((await post('/api/account/nickname', { nickname: ok })).status, 200, ok);
    }
  });
});
