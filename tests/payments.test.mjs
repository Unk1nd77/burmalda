import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Address, beginCell } from '@ton/core';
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
  const originalWarn = console.warn;
  const calls = [];
  console.error = () => {};
  console.warn = () => {};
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
    console.warn = originalWarn;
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

// The game wallet in raw form, and its USDT jetton wallet as the scan state keeps
// it (026): with it cached, a scan does not ask the USDT master again.
const GAME_RAW = Address.parse(WALLET).toRawString();
const USDT_WALLET = `0:${'ef'.repeat(32)}`;
const PLAYER = new Address(0, Buffer.alloc(32, 0xcd));
const PLAYER_RAW = PLAYER.toRawString();
const usdtCached = { usdt_wallet_owner: GAME_RAW, usdt_wallet: USDT_WALLET };
// No fresh TON/USD rate (the scan keeps the last known one) unless a test says otherwise.
const noRate = { rateNow: async () => null };
// toncenter v3: the game wallet's latest outgoing USDT transfers (none here).
const noJettonTransfers = () => Response.json({ jetton_transfers: [] });
// The public price sources of worker/rates.js (scheduled runs fetch them): all down here.
const RATE_HOSTS = ['api.kraken.com', 'api.coinbase.com', 'www.okx.com', 'api.bybit.com', 'api.kucoin.com', 'api.gateio.ws', 'api.bitget.com', 'api.binance.com', 'api.coingecko.com'];
const ratesDown = Object.fromEntries(RATE_HOSTS.map((host) => [host, () => new Response('{}', { status: 503 })]));

const tonTransaction = (overrides = {}) => ({
  transaction_id: { lt: '1', hash: 'tx-hash-1' },
  utime: 1760000000,
  in_msg: { source: PLAYER.toString(), value: '250000000', message: PAYMENT_ID, msg_data: { '@type': 'msg.dataText' } },
  out_msgs: [],
  ...overrides,
});
// What the scan passes to confirm_ton_transfers for an incoming TON transfer.
const tonTransfer = (fields) => ({ currency: 'TON', utime: 1760000000, sender: PLAYER_RAW, comment: null, ...fields });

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
  in_msg: { source: PLAYER.toString(), value: '1', message: `spam ${n}`, msg_data: { '@type': 'msg.dataText' } },
});
// The saved scan state, with the game's USDT jetton wallet already known.
const scanState = (state) => () => Response.json({ ...usdtCached, ...state });
// An excesses message (op 0xd53276db) — a contract talking, not money sent to the game.
const EXCESSES = beginCell().storeUint(0xd53276db, 32).storeUint(0, 64).endCell().toBoc().toString('base64');
const settled = (extra = {}) => ({ withdrawals_sent: 0, refunded: 0, swapped: 0, ...extra });

test('wallet scan passes every incoming plain transfer (payment named or not) to the database, never contract messages, and saves its position', async () => {
  const rate = { rate: '2.500000', sources: ['okx', 'bybit'] };
  await withUpstreams({
    '/rpc/get_ton_scan_state': scanState({}),
    '/api/v2/getTransactions': () => Response.json({
      ok: true,
      result: [
        tonTransaction({ transaction_id: { lt: '6', hash: 'tx-hash-1' } }),
        // Underpayment for another payment, upper-case comment with whitespace.
        tonTransaction({
          transaction_id: { lt: '5', hash: 'tx-hash-2' },
          in_msg: { source: PLAYER.toString(), value: '5', message: ' 33333333-3333-4333-8333-333333333333\n'.toUpperCase(), msg_data: { '@type': 'msg.dataText' } },
        }),
        // No payment named: still passed on (the database credits a linked sender or lists it for a refund).
        tonTransaction({ transaction_id: { lt: '4', hash: 'spam' }, in_msg: { source: PLAYER.toString(), value: '1', message: 'cheap spam', msg_data: { '@type': 'msg.dataText' } } }),
        tonTransaction({ transaction_id: { lt: '3', hash: 'raw' }, in_msg: { source: PLAYER.toString(), value: '9', message: '', msg_data: { '@type': 'msg.dataRaw', body: EXCESSES } } }),
        tonTransaction({ transaction_id: { lt: '2', hash: 'bounced' }, out_msgs: [{ value: '250000000' }] }),
        tonTransaction({ transaction_id: { lt: '1', hash: 'outgoing' }, in_msg: { source: '', value: '0', message: PAYMENT_ID, msg_data: { '@type': 'msg.dataText' } } }),
      ],
    }),
    '/api/v3/jetton/transfers': noJettonTransfers,
    '/rpc/confirm_ton_transfers': () => Response.json({ applied: 2, failed: 0 }),
  }, async (calls) => {
    assert.deepEqual(await scanTonWallet(tonEnv, { rateNow: async () => rate }),
      { configured: true, matched: 3, applied: 2, gaps: 0, ...settled() });

    const [state, scan, jettons, rpc] = calls;
    assert.equal(calls.length, 4); // the USDT jetton wallet is known: get_wallet_address is not asked
    assert.deepEqual(state.body, { p_gateway_secret: tonEnv.SAND_WORKER_SECRET });
    assert.match(scan.url, new RegExp(`address=${WALLET}&limit=100$`));
    assert.match(jettons.url, /\/api\/v3\/jetton\/transfers\?owner_address=.*&direction=out&/);
    assert.equal(rpc.headers.authorization, undefined);
    assert.deepEqual(rpc.body, {
      p_transfers: [
        tonTransfer({ payment_id: PAYMENT_ID, tx_hash: 'tx-hash-1', value: '250000000', lt: '6', comment: PAYMENT_ID }),
        tonTransfer({ payment_id: '33333333-3333-4333-8333-333333333333', tx_hash: 'tx-hash-2', value: '5', lt: '5', comment: '33333333-3333-4333-8333-333333333333' }),
        tonTransfer({ payment_id: null, tx_hash: 'spam', value: '1', lt: '4', comment: 'cheap spam' }),
      ],
      p_outgoing: [],
      p_ton_rate: rate,
      p_scan_state: { done_lt: '6', gaps: [] },
      // Below the smallest top-up (audit2 L1): TOPUP_MIN_NANOTON, 0.5 TON by default — not credited, refund only.
      p_min_nanoton: '500000000',
      p_gateway_secret: tonEnv.SAND_WORKER_SECRET,
    });
  });
});

test('the first scan asks the USDT master for the game\'s USDT jetton wallet and has it saved; without an answer nothing is read or saved', async () => {
  const walletCell = beginCell().storeAddress(Address.parseRaw(USDT_WALLET)).endCell().toBoc().toString('base64');
  await withUpstreams({
    '/rpc/get_ton_scan_state': () => Response.json({ done_lt: '7', gaps: [] }),
    '/api/v2/runGetMethod': () => Response.json({ ok: true, result: { exit_code: 0, stack: [['cell', { bytes: walletCell }]] } }),
    '/api/v2/getTransactions': () => Response.json({ ok: true, result: [] }),
    '/api/v3/jetton/transfers': noJettonTransfers,
    '/rpc/confirm_ton_transfers': () => Response.json({ applied: 0 }),
  }, async (calls) => {
    assert.deepEqual(await scanTonWallet(tonEnv, noRate), { configured: true, matched: 0, applied: 0, gaps: 0, ...settled() });
    const ask = calls.find((call) => call.url.includes('runGetMethod'));
    assert.equal(ask.body.method, 'get_wallet_address');
    const rpc = calls.find((call) => call.url.includes('confirm_ton_transfers'));
    assert.deepEqual(rpc.body.p_usdt_wallet, { owner: GAME_RAW, wallet: USDT_WALLET });
    assert.deepEqual(rpc.body.p_scan_state, { done_lt: '7', gaps: [] });
  });
  // The game wallet changed: the cached jetton wallet belongs to another owner, so it is asked again.
  await withUpstreams({
    '/rpc/get_ton_scan_state': () => Response.json({ done_lt: '7', gaps: [], usdt_wallet_owner: PLAYER_RAW, usdt_wallet: USDT_WALLET }),
    '/api/v2/runGetMethod': () => Response.json({ ok: false }, { status: 500 }),
  }, async (calls) => {
    assert.deepEqual(await scanTonWallet(tonEnv, noRate), { configured: true, error: true });
    assert.deepEqual(calls.map((call) => new URL(call.url).pathname), ['/rest/v1/rpc/get_ton_scan_state', '/api/v2/runGetMethod']);
  });
});

test('a payment pushed below the newest 100 transactions by dust is still found (audit H3)', async () => {
  const history = [];
  for (let n = 1200; n > 1000; n--) history.push(dust(n)); // 200 newer dust transfers
  history.push(tonTransaction({ transaction_id: { lt: '1000', hash: 'real' }, in_msg: { source: PLAYER.toString(), value: '500000000', message: PAYMENT_ID, msg_data: { '@type': 'msg.dataText' } } }));
  history.push(dust(900)); // already read last run
  await withUpstreams({
    '/rpc/get_ton_scan_state': scanState({ done_lt: '900', gaps: [] }),
    '/api/v2/getTransactions': toncenter(history),
    '/api/v3/jetton/transfers': noJettonTransfers,
    '/rpc/confirm_ton_transfers': () => Response.json({ applied: 1, failed: 0 }),
  }, async (calls) => {
    // Every dust transfer goes to the database too (below the minimum: never credited).
    assert.deepEqual(await scanTonWallet(tonEnv, noRate), { configured: true, matched: 201, applied: 1, gaps: 0, ...settled() });
    const pages = calls.filter((call) => call.url.includes('getTransactions'));
    assert.equal(pages.length, 3);
    assert.match(pages[1].url, /&lt=1101&hash=dust-1101$/);
    const rpc = calls.find((call) => call.url.includes('confirm_ton_transfers'));
    const named = rpc.body.p_transfers.filter((transfer) => transfer.payment_id);
    assert.deepEqual(named, [tonTransfer({ payment_id: PAYMENT_ID, tx_hash: 'real', value: '500000000', lt: '1000', comment: PAYMENT_ID })]);
    assert.equal(rpc.body.p_transfers.some((transfer) => transfer.tx_hash === 'dust-900'), false);
    assert.equal(new Set(rpc.body.p_transfers.map((transfer) => transfer.tx_hash)).size, 201);
    assert.deepEqual(rpc.body.p_scan_state, { done_lt: '1200', gaps: [] });
  });
});

test('a flood larger than one run is kept as a gap and finished on the next runs', async () => {
  const history = [];
  for (let n = 3000; n > 1000; n--) history.push(dust(n)); // 2000 dust transfers: more than 8 pages
  history.push(tonTransaction({ transaction_id: { lt: '1000', hash: 'real' }, in_msg: { source: PLAYER.toString(), value: '500000000', message: PAYMENT_ID, msg_data: { '@type': 'msg.dataText' } } }));
  let saved = { done_lt: '999', gaps: [] };
  const errors = [];
  await withUpstreams({
    '/rpc/get_ton_scan_state': () => Response.json({ ...usdtCached, ...saved }),
    '/api/v2/getTransactions': toncenter(history),
    '/api/v3/jetton/transfers': noJettonTransfers,
    '/rpc/confirm_ton_transfers': (call) => {
      saved = call.body.p_scan_state;
      return Response.json({ applied: call.body.p_transfers.filter((transfer) => transfer.payment_id).length, failed: 0 });
    },
  }, async (calls) => {
    console.error = (...args) => errors.push(args[0]);
    const first = await scanTonWallet(tonEnv, noRate);
    assert.deepEqual(first, { configured: true, matched: 793, applied: 0, gaps: 1, ...settled() });
    assert.equal(saved.done_lt, '3000');
    assert.deepEqual(saved.gaps, [{ from_lt: '2208', from_hash: 'dust-2208', until_lt: '999' }]);
    assert.match(errors.join(' '), /did not reach the saved position/);

    // The next runs: nothing new on top, the gap continues where it stopped until it is closed.
    const second = await scanTonWallet(tonEnv, noRate);
    assert.deepEqual(second, { configured: true, matched: 693, applied: 0, gaps: 1, ...settled() });
    assert.deepEqual(saved.gaps, [{ from_lt: '1515', from_hash: 'dust-1515', until_lt: '999' }]);
    const third = await scanTonWallet(tonEnv, noRate);
    assert.deepEqual(third, { configured: true, matched: 515, applied: 1, gaps: 0, ...settled() });
    assert.deepEqual(saved, { done_lt: '3000', gaps: [] });
    const transfers = calls.filter((call) => call.url.includes('confirm_ton_transfers')).flatMap((call) => call.body.p_transfers);
    assert.deepEqual(transfers.filter((transfer) => transfer.payment_id).map((transfer) => transfer.tx_hash), ['real']);
    // Every transaction of the flood reached the database exactly once over the three runs.
    assert.equal(transfers.length, 2001);
    assert.equal(new Set(transfers.map((transfer) => transfer.tx_hash)).size, 2001);
  });
});

test('wallet scan is a no-op when unconfigured or idle, and saves nothing when the explorer fails', async () => {
  await withUpstreams({
    '/rpc/get_ton_scan_state': scanState({ done_lt: '7', gaps: [] }),
    '/api/v2/getTransactions': (call) => (call.headers['x-api-key'] === 'broken'
      ? new Response('{"ok":false}', { status: 500 })
      : Response.json({ ok: true, result: [tonTransaction({ transaction_id: { lt: '7', hash: 'old' } })] })),
    '/api/v3/jetton/transfers': noJettonTransfers,
  }, async (calls) => {
    assert.deepEqual(await scanTonWallet({ ...tonEnv, TON_WALLET_ADDRESS: '' }, noRate), { configured: false });
    assert.equal(calls.length, 0);
    // Nothing newer than the saved position, no fresh rate: no write.
    assert.deepEqual(await scanTonWallet(tonEnv, noRate), { configured: true, matched: 0, applied: 0, gaps: 0 });
    assert.deepEqual(await scanTonWallet({ ...tonEnv, TONCENTER_API_KEY: 'broken' }, noRate), { configured: true, error: true });
    assert.equal(calls.filter((call) => call.url.includes('confirm_ton_transfers')).length, 0);
  });
  await withUpstreams({ '/rpc/get_ton_scan_state': () => new Response('{}', { status: 503 }) }, async (calls) => {
    assert.deepEqual(await scanTonWallet(tonEnv, noRate), { configured: true, error: true });
    assert.equal(calls.length, 1); // no explorer call without a known position
  });
  // The database refuses the batch: reported as an error, the position is not moved by the Worker.
  await withUpstreams({
    '/rpc/get_ton_scan_state': scanState({ done_lt: '7', gaps: [] }),
    '/api/v2/getTransactions': () => Response.json({ ok: true, result: [tonTransaction({ transaction_id: { lt: '8', hash: 'new' } })] }),
    '/api/v3/jetton/transfers': noJettonTransfers,
    '/rpc/confirm_ton_transfers': () => new Response('{}', { status: 500 }),
  }, async () => {
    assert.deepEqual(await scanTonWallet(tonEnv, noRate), { configured: true, matched: 1, error: true });
  });
});

test('scheduled handler runs the wallet scan', async () => {
  await withUpstreams({
    '/rpc/get_ton_scan_state': scanState({}),
    '/api/v2/getTransactions': () => Response.json({ ok: true, result: [] }),
    '/api/v3/jetton/transfers': noJettonTransfers,
    ...ratesDown,
  }, async (calls) => {
    const pending = [];
    await worker.scheduled({}, tonEnv, { waitUntil: (promise) => pending.push(promise) });
    await Promise.all(pending);
    const toGame = calls.filter((call) => !RATE_HOSTS.includes(new URL(call.url).hostname));
    // Idle (no transfers, no agreed rate): the state is read, the wallet and its USDT read, nothing written.
    assert.deepEqual(toGame.map((call) => new URL(call.url).pathname), ['/rest/v1/rpc/get_ton_scan_state', '/api/v2/getTransactions', '/api/v3/jetton/transfers']);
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
