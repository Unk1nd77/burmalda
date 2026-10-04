import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beginCell } from '@ton/core';
import worker from '../worker/index.js';
import { scanTonWallet } from '../worker/payments.js';

const WALLET = 'UQBTv_M24QMqbiyEhnjNCfYU50L2RfmH9JCUiTw1xpknCQqR';
const tonEnv = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SAND_WORKER_SECRET: 'test-worker-secret-that-is-longer-than-32-characters',
  PAYMENT_PROVIDER: 'ton',
  TON_WALLET_ADDRESS: WALLET,
  GRAIN_PRICE_NANOTON: '10000000',
  THROW_RATE_LIMITER: { limit: async () => ({ success: true }) },
  ASSETS: { fetch: async () => new Response('asset') },
};
const env = {
  ...tonEnv,
  PAYMENT_PROVIDER: 'trybit',
  GRAIN_PRICE_USD: '0.5',
  TRYBIT_API_KEY: 'test-trybit-api-key',
  TRYBIT_SHOP_ID: 'test-shop',
  TRYBIT_SECRET_KEY: 'test-trybit-postback-secret',
};
const PAYMENT_ID = '22222222-2222-4222-8222-222222222222';

const base64Url = (value) => Buffer.from(value).toString('base64url');
const signToken = (secret = env.TRYBIT_SECRET_KEY, exp = Math.floor(Date.now() / 1000) + 300) => {
  const unsigned = `${base64Url(JSON.stringify({ typ: 'JWT', alg: 'HS256' }))}.${base64Url(JSON.stringify({ id: 1, exp }))}`;
  return `${unsigned}.${createHmac('sha256', secret).update(unsigned).digest('base64url')}`;
};

const checkoutRequest = (body, headers = {}) => new Request('https://app.test/api/checkout', {
  method: 'POST',
  headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});
const postbackRequest = (body) => new Request('https://app.test/api/payments/postback', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

// Routes outbound fetches by URL and records them for assertions.
async function withUpstreams(routes, run) {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const calls = [];
  console.error = () => {};
  globalThis.fetch = async (url, init) => {
    const call = { url: String(url), headers: init.headers, body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    const route = Object.keys(routes).find((part) => call.url.includes(part));
    if (!route) throw new Error(`Unexpected upstream call: ${call.url}`);
    return routes[route](call);
  };
  try {
    await run(calls);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
}

test('checkout rejects unauthenticated, invalid and unconfigured requests before any upstream call', async () => {
  await withUpstreams({}, async (calls) => {
    let response = await worker.fetch(checkoutRequest({ grains: 5 }, { authorization: '' }), tonEnv);
    assert.equal(response.status, 401);

    for (const grains of [0, 1001, 2.5, '5', null, undefined]) {
      response = await worker.fetch(checkoutRequest({ grains }), tonEnv);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).code, 'INVALID_GRAINS');
    }

    for (const broken of [
      { ...tonEnv, TON_WALLET_ADDRESS: '' },
      { ...tonEnv, GRAIN_PRICE_NANOTON: '0' },
      { ...env, TRYBIT_API_KEY: undefined },
      { ...env, GRAIN_PRICE_USD: undefined },
    ]) {
      response = await worker.fetch(checkoutRequest({ grains: 5 }), broken);
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, 'PAYMENTS_NOT_CONFIGURED');
    }

    assert.equal(calls.length, 0);
  });
});

test('TON checkout records the payment and returns a transfer link with the payment ID as comment', async () => {
  await withUpstreams({
    '/rpc/create_payment': () => Response.json({ status: 'created' }),
  }, async (calls) => {
    const response = await worker.fetch(checkoutRequest({ grains: 25 }), tonEnv);
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.deepEqual(result, {
      payment_id: result.payment_id,
      provider: 'ton',
      grains: 25,
      address: WALLET,
      amount_nanoton: '250000000',
      amount_ton: '0.25',
      comment: result.payment_id,
      payload: beginCell().storeUint(0, 32).storeStringTail(result.payment_id).endCell().toBoc().toString('base64'),
      pay_url: `ton://transfer/${WALLET}?amount=250000000&text=${result.payment_id}`,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.authorization, 'Bearer user-jwt');
    assert.deepEqual(calls[0].body, {
      p_payment_id: result.payment_id,
      p_provider: 'ton',
      p_provider_ref: null,
      p_currency: 'TON',
      p_amount: '250000000',
      p_grains: 25,
      p_gateway_secret: tonEnv.SAND_WORKER_SECRET,
    });
  });
});

const tonTransaction = (overrides = {}) => ({
  transaction_id: { lt: '1', hash: 'tx-hash-1' },
  in_msg: { source: 'EQSender', value: '250000000', message: PAYMENT_ID, msg_data: { '@type': 'msg.dataText' } },
  out_msgs: [],
  ...overrides,
});

test('wallet scan settles only incoming text-comment transfers that name a payment', async () => {
  await withUpstreams({
    '/api/v2/getTransactions': () => Response.json({
      ok: true,
      result: [
        tonTransaction(),
        // Underpayment for another payment, upper-case comment with whitespace.
        tonTransaction({
          transaction_id: { lt: '2', hash: 'tx-hash-2' },
          in_msg: { source: 'EQSender', value: '5', message: ' 33333333-3333-4333-8333-333333333333\n'.toUpperCase(), msg_data: { '@type': 'msg.dataText' } },
        }),
        tonTransaction({ transaction_id: { lt: '3', hash: 'spam' }, in_msg: { source: 'EQSpam', value: '1', message: 'cheap spam', msg_data: { '@type': 'msg.dataText' } } }),
        tonTransaction({ transaction_id: { lt: '4', hash: 'raw' }, in_msg: { source: 'EQRaw', value: '9', message: PAYMENT_ID, msg_data: { '@type': 'msg.dataRaw' } } }),
        tonTransaction({ transaction_id: { lt: '5', hash: 'bounced' }, out_msgs: [{ value: '250000000' }] }),
        tonTransaction({ transaction_id: { lt: '6', hash: 'outgoing' }, in_msg: { source: '', value: '0', message: PAYMENT_ID, msg_data: { '@type': 'msg.dataText' } } }),
      ],
    }),
    '/rpc/confirm_ton_transfers': () => Response.json({ applied: 2 }),
  }, async (calls) => {
    assert.deepEqual(await scanTonWallet(tonEnv), { configured: true, matched: 2, applied: 2 });

    const [scan, rpc] = calls;
    assert.match(scan.url, new RegExp(`address=${WALLET}&limit=100$`));
    assert.equal(rpc.headers.authorization, undefined);
    assert.deepEqual(rpc.body, {
      p_transfers: [
        { payment_id: PAYMENT_ID, tx_hash: 'tx-hash-1', value: '250000000' },
        { payment_id: '33333333-3333-4333-8333-333333333333', tx_hash: 'tx-hash-2', value: '5' },
      ],
      p_gateway_secret: tonEnv.SAND_WORKER_SECRET,
    });
  });
});

test('wallet scan is a no-op when unconfigured, empty or when the explorer fails', async () => {
  await withUpstreams({
    '/api/v2/getTransactions': (call) => (call.headers['x-api-key'] === 'broken'
      ? new Response('{"ok":false}', { status: 500 })
      : Response.json({ ok: true, result: [] })),
  }, async (calls) => {
    assert.deepEqual(await scanTonWallet({ ...tonEnv, TON_WALLET_ADDRESS: '' }), { configured: false });
    assert.equal(calls.length, 0);
    assert.deepEqual(await scanTonWallet(tonEnv), { configured: true, matched: 0, applied: 0 });
    assert.deepEqual(await scanTonWallet({ ...tonEnv, TONCENTER_API_KEY: 'broken' }), { configured: true, error: true });
    assert.equal(calls.length, 2);
  });
});

test('scheduled handler runs the wallet scan', async () => {
  await withUpstreams({
    '/api/v2/getTransactions': () => Response.json({ ok: true, result: [] }),
  }, async (calls) => {
    const pending = [];
    await worker.scheduled({}, tonEnv, { waitUntil: (promise) => pending.push(promise) });
    await Promise.all(pending);
    assert.equal(calls.length, 1);
  });
});

test('Trybit checkout creates the invoice, records it with the user JWT and returns the pay link', async () => {
  await withUpstreams({
    '/v2/invoice/create': () => Response.json({ status: 'success', result: { uuid: 'INV-ABCD1234', link: 'https://pay.example/ABCD1234' } }),
    '/rpc/create_payment': () => Response.json({ status: 'created' }),
  }, async (calls) => {
    const response = await worker.fetch(checkoutRequest({ grains: 39 }), env);
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.pay_url, 'https://pay.example/ABCD1234');
    assert.equal(result.amount_usd, 19.5);

    const [invoice, rpc] = calls;
    assert.equal(invoice.headers.authorization, `Token ${env.TRYBIT_API_KEY}`);
    assert.deepEqual(invoice.body, { shop_id: env.TRYBIT_SHOP_ID, amount: 19.5, currency: 'USD', order_id: result.payment_id });
    assert.equal(rpc.headers.authorization, 'Bearer user-jwt');
    assert.deepEqual(rpc.body, {
      p_payment_id: result.payment_id,
      p_provider: 'trybit',
      p_provider_ref: 'ABCD1234',
      p_currency: 'USD',
      p_amount: 19.5,
      p_grains: 39,
      p_gateway_secret: env.SAND_WORKER_SECRET,
    });
  });
});

test('Trybit checkout hides provider failures and never leaks secrets', async () => {
  await withUpstreams({
    '/v2/invoice/create': () => { throw new Error(env.TRYBIT_API_KEY); },
  }, async () => {
    const response = await worker.fetch(checkoutRequest({ grains: 5 }), env);
    assert.equal(response.status, 502);
    const text = await response.text();
    assert.match(text, /UPSTREAM_UNAVAILABLE/);
    assert.equal(text.includes(env.TRYBIT_API_KEY), false);
  });
});

test('postback with a bad, foreign or expired token never reaches Trybit or the database', async () => {
  await withUpstreams({}, async (calls) => {
    const expired = Math.floor(Date.now() / 1000) - 1;
    for (const token of [undefined, 'not-a-jwt', signToken('another-secret'), signToken(env.TRYBIT_SECRET_KEY, expired)]) {
      const response = await worker.fetch(postbackRequest({ status: 'success', invoice_id: 'ABCD1234', token }), env);
      assert.equal(response.status, 403);
    }
    assert.equal(calls.length, 0);
  });
});

test('postback confirms a paid invoice from the provider state, not from the request body', async () => {
  await withUpstreams({
    '/v2/invoice/merchant/info': () => Response.json({
      status: 'success',
      result: [{ uuid: 'INV-ABCD1234', status: 'paid', received_usd: 19.99, test_mode: false }],
    }),
    '/rpc/confirm_payment': () => Response.json({ found: true, payment_id: 'p', replayed: false }),
  }, async (calls) => {
    const response = await worker.fetch(postbackRequest({ status: 'success', invoice_id: 'ABCD1234', token: signToken() }), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { message: 'Postback received', applied: true });

    const [info, rpc] = calls;
    assert.deepEqual(info.body, { uuids: ['INV-ABCD1234'] });
    assert.equal(rpc.headers.authorization, undefined);
    assert.deepEqual(rpc.body, {
      p_invoice_id: 'ABCD1234',
      p_received: 19.99,
      p_test_mode: false,
      p_gateway_secret: env.SAND_WORKER_SECRET,
    });
  });
});

test('postback accepts the form-encoded format and reports a replay as not applied', async () => {
  await withUpstreams({
    '/v2/invoice/merchant/info': () => Response.json({ status: 'success', result: [{ uuid: 'INV-ABCD1234', status: 'overpaid', received_usd: '25.5', test_mode: true }] }),
    '/rpc/confirm_payment': () => Response.json({ found: true, payment_id: 'p', replayed: true }),
  }, async (calls) => {
    const response = await worker.fetch(new Request('https://app.test/api/payments/postback', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ status: 'success', invoice_id: 'ABCD1234', token: signToken() }).toString(),
    }), env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).applied, false);
    assert.equal(calls[1].body.p_received, 25.5);
    assert.equal(calls[1].body.p_test_mode, true);
  });
});

test('postback for an unpaid or unknown invoice does not touch the database', async () => {
  await withUpstreams({
    '/v2/invoice/merchant/info': (call) => Response.json({
      status: 'success',
      result: call.body.uuids[0] === 'INV-PART1234' ? [{ uuid: 'INV-PART1234', status: 'partial' }] : [],
    }),
  }, async (calls) => {
    let response = await worker.fetch(postbackRequest({ invoice_id: 'PART1234', token: signToken() }), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { message: 'Postback received', applied: false, invoice_status: 'partial' });

    response = await worker.fetch(postbackRequest({ invoice_id: 'NONE1234', token: signToken() }), env);
    assert.equal(response.status, 404);

    response = await worker.fetch(postbackRequest({ invoice_id: '../etc', token: signToken() }), env);
    assert.equal(response.status, 400);

    assert.equal(calls.length, 2);
  });
});

test('payment routes stay closed on the custom domain', async () => {
  const response = await worker.fetch(new Request('https://burmalda.fans/api/payments/postback', { method: 'POST' }), env);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'SITE_NOT_LIVE');
});

test('checkout asks for a wallet when the database refuses a session without one', async () => {
  await withUpstreams({
    '/rpc/create_payment': () => Response.json({ code: '28000', message: 'Wallet required' }, { status: 403 }),
  }, async () => {
    const response = await worker.fetch(checkoutRequest({ grains: 5 }), tonEnv);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'WALLET_REQUIRED');
  });
});
