import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';

const env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SAND_WORKER_SECRET: 'test-worker-secret-that-is-longer-than-32-characters',
  TON_WALLET_ADDRESS: 'UQBTv_M24QMqbiyEhnjNCfYU50L2RfmH9JCUiTw1xpknCQqR',
  GRAIN_PRICE_NANOTON: '8000000',
  TELEGRAM_BOT_TOKEN: '123456789:AAFakeTokenForLocalTestsOnly_0123456789',
  TELEGRAM_WEBHOOK_SECRET: 'local-webhook-secret-123',
  STAR_PRICE_NANOTON: '8000000', // the owner's rate (wrangler.jsonc): 1 star = 1 grain
  THROW_RATE_LIMITER: { limit: async () => ({ success: true }) },
  ASSETS: { fetch: async () => new Response('asset') },
};
const PAYMENT_ID = '66666666-6666-4666-8666-666666666666';

const invoiceRequest = (body, environment = env) => worker.fetch(new Request('https://app.test/api/account/stars', {
  method: 'POST',
  headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
  body: JSON.stringify(body),
}), environment);
const webhook = (update, secret = env.TELEGRAM_WEBHOOK_SECRET, environment = env) => worker.fetch(new Request('https://app.test/api/telegram/webhook', {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(secret === null ? {} : { 'x-telegram-bot-api-secret-token': secret }) },
  body: JSON.stringify(update),
}), environment);

async function withUpstreams(routes, run) {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const calls = [];
  const errors = [];
  console.error = (...args) => errors.push(args);
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    const route = Object.keys(routes).find((part) => call.url.includes(part));
    if (!route) throw new Error(`Unexpected upstream call: ${call.url}`);
    return routes[route](call);
  };
  try { await run(calls, errors); }
  finally { globalThis.fetch = originalFetch; console.error = originalError; }
}

// /api/config reads the database's money settings (027) as the Worker: the one call it may make.
const MONEY_SETTINGS = `${env.SUPABASE_URL}/rest/v1/rpc/get_money_settings`;
const moneySettings = { '/rpc/get_money_settings': () => Response.json({ ton_usd_rate: '2.5' }) };
const onlyMoneySettings = (calls) => {
  for (const call of calls) {
    assert.equal(call.url, MONEY_SETTINGS);
    assert.equal(call.headers.authorization, undefined);
  }
};
const config = async (environment) => {
  let body;
  await withUpstreams(moneySettings, async (calls) => {
    body = await (await worker.fetch(new Request('https://app.test/api/config'), environment)).json();
    onlyMoneySettings(calls);
  });
  return body;
};

const paid = (extra = {}) => ({
  update_id: 1,
  message: { message_id: 5, successful_payment: {
    currency: 'XTR', total_amount: 125, invoice_payload: PAYMENT_ID, telegram_payment_charge_id: 'charge-1', ...extra,
  } },
});

test('Stars are off unless the bot token, the webhook secret and the rate are all set', async () => {
  await withUpstreams(moneySettings, async (calls) => {
    for (const missing of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'STAR_PRICE_NANOTON']) {
      const environment = { ...env, [missing]: undefined };
      const response = await invoiceRequest({ stars: 125 }, environment);
      assert.equal(response.status, 503, missing);
      assert.equal((await response.json()).code, 'STARS_NOT_CONFIGURED');
      if (missing !== 'STAR_PRICE_NANOTON') {
        // Without the token or the webhook secret the webhook cannot be trusted at all.
        assert.equal((await webhook(paid(), env.TELEGRAM_WEBHOOK_SECRET, environment)).status, 503, missing);
      }
      const shown = await (await worker.fetch(new Request('https://app.test/api/config'), environment)).json();
      assert.equal(shown.topup.stars, null, missing);
    }
    // No Telegram call and no other RPC: only /api/config's money settings, once per config request.
    assert.equal(calls.length, 3);
    onlyMoneySettings(calls);
  });
});

test('a star rate above 0.1 TON is a typo: Stars stay off (audit2 L4)', async () => {
  for (const rate of ['100000001', '4000000000', '999999999999']) {
    const typo = await config({ ...env, STAR_PRICE_NANOTON: rate });
    assert.equal(typo.topup.stars, null, rate);
  }
  const top = await config({ ...env, STAR_PRICE_NANOTON: '100000000' });
  assert.equal(top.topup.stars.star_price_nanoton, '100000000');
});

test('Stars switched off (rate removed) with invoices still out: paid stars are credited, new checkouts refused (audit2 L5)', async () => {
  const off = { ...env, STAR_PRICE_NANOTON: undefined };
  await withUpstreams({ '/rpc/confirm_stars_payment': () => Response.json({ found: true, applied: true }) }, async (calls) => {
    const response = await webhook(paid(), env.TELEGRAM_WEBHOOK_SECRET, off);
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /confirm_stars_payment/);
  });
  await withUpstreams({}, async (calls) => {
    const response = await webhook({ update_id: 2, pre_checkout_query: {
      id: 'q1', currency: 'XTR', total_amount: 125, invoice_payload: '66666666-6666-4666-8666-666666666666' } }, env.TELEGRAM_WEBHOOK_SECRET, off);
    assert.equal(response.status, 200);
    const answer = await response.json();
    assert.equal(answer.method, 'answerPreCheckoutQuery');
    assert.equal(answer.ok, false);
    assert.equal(calls.length, 0);
  });
});

test('config offers the grain packs in stars: at 1 star = 1 grain, 10 / 50 / 100 stars, the smallest pack is the minimum', async () => {
  const offer = await config(env);
  assert.deepEqual(offer.topup.stars, { star_price_nanoton: '8000000', min_stars: 10, amounts: [10, 50, 100] });
  assert.equal(offer.grain_price_nanoton, '8000000');
  // The 0.5 TON minimum is for TON transfers: it does not raise the Stars minimum.
  assert.equal(offer.topup.ton.min_nanoton, '500000000');

  // Another rate: the stars whose TON buys each pack (rounded up).
  const half = await config({ ...env, STAR_PRICE_NANOTON: '4000000' });
  assert.deepEqual(half.topup.stars, { star_price_nanoton: '4000000', min_stars: 20, amounts: [20, 100, 200] });
  const odd = await config({ ...env, STAR_PRICE_NANOTON: '3000000' });
  assert.deepEqual(odd.topup.stars.amounts, [27, 134, 267]);
  // Without a grain price there are no packs to offer: Stars stay off.
  const noPrice = await config({ ...env, GRAIN_PRICE_NANOTON: undefined });
  assert.equal(noPrice.topup.stars, null);
});

test('an invoice records the top-up first, then asks Telegram for an XTR invoice link', async () => {
  await withUpstreams({
    '/rpc/create_topup': () => Response.json({ status: 'created' }),
    '/createInvoiceLink': () => Response.json({ ok: true, result: 'https://t.me/$invoice-slug' }),
  }, async (calls) => {
    for (const stars of [9, 0, -10, 2.5, '10', null, 100001]) {
      const response = await invoiceRequest({ stars });
      assert.equal(response.status, 400, String(stars));
      assert.equal((await response.json()).code, 'INVALID_AMOUNT');
    }
    assert.equal(calls.length, 0);

    // The smallest pack: 10 stars = 10 grains' worth of TON (0.08) on the balance.
    const response = await invoiceRequest({ stars: 10 });
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.deepEqual(result, { payment_id: result.payment_id, provider: 'stars', stars: 10, credit_nanoton: '80000000', invoice_url: 'https://t.me/$invoice-slug' });

    const [record, invoice] = calls;
    assert.equal(record.headers.authorization, 'Bearer user-jwt');
    assert.deepEqual(record.body, {
      p_payment_id: result.payment_id, p_provider: 'stars', p_amount: 10, p_credit_nanoton: '80000000',
      p_gateway_secret: env.SAND_WORKER_SECRET,
    });
    assert.equal(invoice.url, `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/createInvoiceLink`);
    assert.equal(invoice.body.currency, 'XTR');
    assert.equal(invoice.body.payload, result.payment_id);
    assert.deepEqual(invoice.body.prices, [{ label: '0.08 TON', amount: 10 }]);
    assert.equal(invoice.body.description, '0.08 TON (10 песчинок) на баланс профиля в Бурмалде');
    assert.equal('provider_token' in invoice.body, false);
  });
});

test('a guest gets no invoice, and a Telegram failure never leaks the bot token', async () => {
  await withUpstreams({
    '/rpc/create_topup': () => Response.json({ code: 'PT403', message: 'x', hint: 'SIGN_IN_REQUIRED' }, { status: 403 }),
  }, async (calls) => {
    const response = await invoiceRequest({ stars: 125 });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'SIGN_IN_REQUIRED');
    assert.equal(calls.length, 1);
  });
  await withUpstreams({
    '/rpc/create_topup': () => Response.json({ status: 'created' }),
    '/createInvoiceLink': () => { throw new Error(`fetch failed for bot${env.TELEGRAM_BOT_TOKEN}`); },
  }, async (calls, errors) => {
    const response = await invoiceRequest({ stars: 125 });
    assert.equal(response.status, 502);
    assert.equal((await response.text()).includes(env.TELEGRAM_BOT_TOKEN), false);
    assert.equal(JSON.stringify(errors).includes(env.TELEGRAM_BOT_TOKEN), false);
  });
});

test('the webhook reads nothing without the right secret header', async () => {
  await withUpstreams({}, async (calls) => {
    for (const secret of [null, '', 'wrong-secret-wrong', `${env.TELEGRAM_WEBHOOK_SECRET}x`]) {
      const response = await webhook(paid(), secret);
      assert.equal(response.status, 403);
    }
    assert.equal(calls.length, 0);
    const get = await worker.fetch(new Request('https://app.test/api/telegram/webhook'), env);
    assert.equal(get.status, 405);
  });
});

test('pre-checkout: answered in the webhook reply, yes only for a waiting payment at its price', async () => {
  await withUpstreams({
    '/rpc/check_stars_payment': (call) => Response.json({ ok: call.body.p_stars === 125 }),
  }, async (calls) => {
    const query = (extra = {}) => ({ update_id: 2, pre_checkout_query: { id: 'q1', currency: 'XTR', total_amount: 125, invoice_payload: PAYMENT_ID, ...extra } });
    assert.deepEqual(await (await webhook(query())).json(), { method: 'answerPreCheckoutQuery', pre_checkout_query_id: 'q1', ok: true });
    const refused = await (await webhook(query({ total_amount: 1 }))).json();
    assert.equal(refused.ok, false);
    assert.match(refused.error_message, /Создайте новый/);
    // Not stars, or not our payload: refused without asking the database.
    assert.equal((await (await webhook(query({ currency: 'USD' }))).json()).ok, false);
    assert.equal((await (await webhook(query({ invoice_payload: 'x' }))).json()).ok, false);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].body, { p_payment_id: PAYMENT_ID, p_stars: 125, p_gateway_secret: env.SAND_WORKER_SECRET });
    assert.equal(calls[0].headers.authorization, undefined);
  });
});

test('successful payment credits through the database; repeats are harmless; outages make Telegram retry', async () => {
  let answer = { found: true, applied: true };
  await withUpstreams({ '/rpc/confirm_stars_payment': () => Response.json(answer) }, async (calls, errors) => {
    let response = await webhook(paid());
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0].body, { p_payment_id: PAYMENT_ID, p_charge_id: 'charge-1', p_stars: 125, p_gateway_secret: env.SAND_WORKER_SECRET });

    // Telegram delivers the same update again: the database says "replayed", the webhook still says 200.
    answer = { found: true, applied: false, replayed: true };
    response = await webhook(paid());
    assert.equal(response.status, 200);
    assert.equal(errors.length, 0);

    // Paid but not credited (e.g. a price mismatch): logged for a person, 200 so Telegram stops.
    answer = { found: true, applied: false, mismatch: true };
    response = await webhook(paid({ total_amount: 1 }));
    assert.equal(response.status, 200);
    assert.match(String(errors.at(-1)?.[0]), /not credited/);

    // Junk successful_payment: no database call.
    const before = calls.length;
    response = await webhook(paid({ currency: 'USD' }));
    assert.equal(response.status, 200);
    assert.equal(calls.length, before);

    // Other updates are ignored.
    response = await webhook({ update_id: 9, message: { text: '/start' } });
    assert.equal(response.status, 200);
    assert.equal(calls.length, before);
  });
  await withUpstreams({ '/rpc/confirm_stars_payment': () => new Response('{}', { status: 503 }) }, async () => {
    assert.equal((await webhook(paid())).status, 502);
  });
});
