import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker from '../worker/index.js';
import { scanTonWallet } from '../worker/payments.js';

const WALLET = 'UQBTv_M24QMqbiyEhnjNCfYU50L2RfmH9JCUiTw1xpknCQqR';
const tonEnv = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SAND_WORKER_SECRET: 'test-worker-secret-that-is-longer-than-32-characters',
  PAYMENT_PROVIDER: 'ton',
  TON_WALLET_ADDRESS: WALLET,
  GRAIN_PRICE_NANOTON: '8000000',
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

test('the old grain checkout is retired and never reaches upstream', async () => {
  await withUpstreams({}, async (calls) => {
    for (const environment of [tonEnv, env]) {
      const response = await worker.fetch(checkoutRequest({ grains: 5 }), environment);
      assert.equal(response.status, 410);
      assert.equal((await response.json()).code, 'CHECKOUT_REPLACED');
    }
    assert.equal(calls.length, 0);
  });
});

const tonTransaction = (overrides = {}) => ({
  transaction_id: { lt: '1', hash: 'tx-hash-1' },
  in_msg: { source: 'EQSender', value: '250000000', message: PAYMENT_ID, msg_data: { '@type': 'msg.dataText' } },
  out_msgs: [],
  ...overrides,
});

// A wallet history (newest first) served like toncenter: `limit`, and paging
// back from a transaction (inclusive) with `lt` + `hash`.
function toncenter(history) {
  return (call) => {
    const url = new URL(call.url);
    let start = 0;
    if (url.searchParams.has('lt')) {
      start = history.findIndex((tx) => tx.transaction_id.lt === url.searchParams.get('lt') && tx.transaction_id.hash === url.searchParams.get('hash'));
      if (start < 0) return Response.json({ ok: false }, { status: 500 });
    }
    return Response.json({ ok: true, result: history.slice(start, start + Number(url.searchParams.get('limit'))) });
  };
}
const dust = (n) => tonTransaction({
  transaction_id: { lt: String(n), hash: `dust-${n}` },
  in_msg: { source: 'EQSpam', value: '1', message: `spam ${n}`, msg_data: { '@type': 'msg.dataText' } },
});
const scanState = (state) => () => Response.json(state);

test('wallet scan settles only incoming text-comment transfers that name a payment, and saves its position', async () => {
  await withUpstreams({
    '/rpc/get_ton_scan_state': scanState({}),
    '/api/v2/getTransactions': () => Response.json({
      ok: true,
      result: [
        tonTransaction({ transaction_id: { lt: '6', hash: 'tx-hash-1' } }),
        // Underpayment for another payment, upper-case comment with whitespace.
        tonTransaction({
          transaction_id: { lt: '5', hash: 'tx-hash-2' },
          in_msg: { source: 'EQSender', value: '5', message: ' 33333333-3333-4333-8333-333333333333\n'.toUpperCase(), msg_data: { '@type': 'msg.dataText' } },
        }),
        tonTransaction({ transaction_id: { lt: '4', hash: 'spam' }, in_msg: { source: 'EQSpam', value: '1', message: 'cheap spam', msg_data: { '@type': 'msg.dataText' } } }),
        tonTransaction({ transaction_id: { lt: '3', hash: 'raw' }, in_msg: { source: 'EQRaw', value: '9', message: PAYMENT_ID, msg_data: { '@type': 'msg.dataRaw' } } }),
        tonTransaction({ transaction_id: { lt: '2', hash: 'bounced' }, out_msgs: [{ value: '250000000' }] }),
        tonTransaction({ transaction_id: { lt: '1', hash: 'outgoing' }, in_msg: { source: '', value: '0', message: PAYMENT_ID, msg_data: { '@type': 'msg.dataText' } } }),
      ],
    }),
    '/rpc/confirm_ton_transfers': () => Response.json({ applied: 2, failed: 0 }),
  }, async (calls) => {
    assert.deepEqual(await scanTonWallet(tonEnv), { configured: true, matched: 2, applied: 2, gaps: 0 });

    const [state, scan, rpc] = calls;
    assert.deepEqual(state.body, { p_gateway_secret: tonEnv.SAND_WORKER_SECRET });
    assert.match(scan.url, new RegExp(`address=${WALLET}&limit=100$`));
    assert.equal(rpc.headers.authorization, undefined);
    assert.deepEqual(rpc.body, {
      p_transfers: [
        { payment_id: PAYMENT_ID, tx_hash: 'tx-hash-1', value: '250000000', lt: '6' },
        { payment_id: '33333333-3333-4333-8333-333333333333', tx_hash: 'tx-hash-2', value: '5', lt: '5' },
      ],
      p_scan_state: { done_lt: '6', gaps: [] },
      // The smallest top-up transfer credited automatically (audit2 L1): TOPUP_MIN_NANOTON, 0.5 TON by default.
      p_min_nanoton: '500000000',
      p_gateway_secret: tonEnv.SAND_WORKER_SECRET,
    });
  });
});

test('a payment pushed below the newest 100 transactions by dust is still found (audit H3)', async () => {
  const history = [];
  for (let n = 1200; n > 1000; n--) history.push(dust(n)); // 200 newer dust transfers
  history.push(tonTransaction({ transaction_id: { lt: '1000', hash: 'real' }, in_msg: { source: 'EQPlayer', value: '500000000', message: PAYMENT_ID, msg_data: { '@type': 'msg.dataText' } } }));
  history.push(dust(900)); // already read last run
  await withUpstreams({
    '/rpc/get_ton_scan_state': scanState({ done_lt: '900', gaps: [] }),
    '/api/v2/getTransactions': toncenter(history),
    '/rpc/confirm_ton_transfers': () => Response.json({ applied: 1, failed: 0 }),
  }, async (calls) => {
    assert.deepEqual(await scanTonWallet(tonEnv), { configured: true, matched: 1, applied: 1, gaps: 0 });
    const pages = calls.filter((call) => call.url.includes('getTransactions'));
    assert.equal(pages.length, 3);
    assert.match(pages[1].url, /&lt=1101&hash=dust-1101$/);
    const rpc = calls.find((call) => call.url.includes('confirm_ton_transfers'));
    assert.deepEqual(rpc.body.p_transfers, [{ payment_id: PAYMENT_ID, tx_hash: 'real', value: '500000000', lt: '1000' }]);
    assert.deepEqual(rpc.body.p_scan_state, { done_lt: '1200', gaps: [] });
  });
});

test('a flood larger than one run is kept as a gap and finished on the next runs', async () => {
  const history = [];
  for (let n = 3000; n > 1000; n--) history.push(dust(n)); // 2000 dust transfers: more than 8 pages
  history.push(tonTransaction({ transaction_id: { lt: '1000', hash: 'real' }, in_msg: { source: 'EQPlayer', value: '500000000', message: PAYMENT_ID, msg_data: { '@type': 'msg.dataText' } } }));
  let saved = { done_lt: '999', gaps: [] };
  const errors = [];
  await withUpstreams({
    '/rpc/get_ton_scan_state': () => Response.json(saved),
    '/api/v2/getTransactions': toncenter(history),
    '/rpc/confirm_ton_transfers': (call) => { saved = call.body.p_scan_state; return Response.json({ applied: call.body.p_transfers.length, failed: 0 }); },
  }, async (calls) => {
    console.error = (...args) => errors.push(args[0]);
    const first = await scanTonWallet(tonEnv);
    assert.equal(first.gaps, 1);
    assert.equal(first.matched, 0);
    assert.equal(saved.done_lt, '3000');
    assert.deepEqual(saved.gaps, [{ from_lt: '2208', from_hash: 'dust-2208', until_lt: '999' }]);
    assert.match(errors.join(' '), /did not reach the saved position/);

    // The next runs: nothing new on top, the gap continues where it stopped until it is closed.
    const second = await scanTonWallet(tonEnv);
    assert.deepEqual(second, { configured: true, matched: 0, applied: 0, gaps: 1 });
    assert.deepEqual(saved.gaps, [{ from_lt: '1515', from_hash: 'dust-1515', until_lt: '999' }]);
    const third = await scanTonWallet(tonEnv);
    assert.deepEqual(third, { configured: true, matched: 1, applied: 1, gaps: 0 });
    assert.deepEqual(saved, { done_lt: '3000', gaps: [] });
    const transfers = calls.filter((call) => call.url.includes('confirm_ton_transfers')).flatMap((call) => call.body.p_transfers);
    assert.deepEqual(transfers.map((transfer) => transfer.tx_hash), ['real']);
  });
});

test('wallet scan is a no-op when unconfigured or idle, and saves nothing when the explorer fails', async () => {
  await withUpstreams({
    '/rpc/get_ton_scan_state': scanState({ done_lt: '7', gaps: [] }),
    '/api/v2/getTransactions': (call) => (call.headers['x-api-key'] === 'broken'
      ? new Response('{"ok":false}', { status: 500 })
      : Response.json({ ok: true, result: [tonTransaction({ transaction_id: { lt: '7', hash: 'old' } })] })),
  }, async (calls) => {
    assert.deepEqual(await scanTonWallet({ ...tonEnv, TON_WALLET_ADDRESS: '' }), { configured: false });
    assert.equal(calls.length, 0);
    // Nothing newer than the saved position: no write.
    assert.deepEqual(await scanTonWallet(tonEnv), { configured: true, matched: 0, applied: 0, gaps: 0 });
    assert.deepEqual(await scanTonWallet({ ...tonEnv, TONCENTER_API_KEY: 'broken' }), { configured: true, error: true });
    assert.equal(calls.filter((call) => call.url.includes('confirm_ton_transfers')).length, 0);
  });
  await withUpstreams({ '/rpc/get_ton_scan_state': () => new Response('{}', { status: 503 }) }, async (calls) => {
    assert.deepEqual(await scanTonWallet(tonEnv), { configured: true, error: true });
    assert.equal(calls.length, 1); // no explorer call without a known position
  });
});

test('scheduled handler runs the wallet scan', async () => {
  await withUpstreams({
    '/rpc/get_ton_scan_state': scanState({}),
    '/api/v2/getTransactions': () => Response.json({ ok: true, result: [] }),
  }, async (calls) => {
    const pending = [];
    await worker.scheduled({}, tonEnv, { waitUntil: (promise) => pending.push(promise) });
    await Promise.all(pending);
    assert.equal(calls.length, 2);
  });
});

test('a failed scan is loud: a FAILED log line (with the API-key hint) and a failed cron run', async () => {
  const lines = [];
  await withUpstreams({
    '/rpc/get_ton_scan_state': scanState({ done_lt: '7', gaps: [] }),
    '/api/v2/getTransactions': () => new Response('{"ok":false,"error":"Ratelimit exceed"}', { status: 429 }),
  }, async () => {
    const original = console.error;
    console.error = (...args) => lines.push(args);
    try {
      await assert.rejects(worker.scheduled({}, tonEnv, { waitUntil() {} }), /TON wallet scan failed/);
    } finally { console.error = original; }
  });
  const failed = lines.find(([text]) => String(text).includes('[sand-jar ton scan] FAILED'));
  assert.ok(failed, 'one FAILED line');
  assert.equal(failed[1].stage, 'toncenter.getTransactions');
  assert.match(failed[1].hint, /TONCENTER_API_KEY/);
  assert.ok(!JSON.stringify(lines).includes(tonEnv.SAND_WORKER_SECRET));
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
