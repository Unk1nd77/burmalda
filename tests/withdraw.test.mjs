// Withdrawal requests and the owner's /admin page in the Worker (migration 019),
// no network: fetch is replaced, an unexpected upstream call fails the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Address, Cell } from '@ton/core';
import worker from '../worker/index.js';
import { friendlyAddress } from '../worker/withdrawals.js';

const ADMIN_TOKEN = 'local-admin-token-for-tests-only-0123456789';
const RAW = `0:${'ab'.repeat(32)}`;
const env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SAND_WORKER_SECRET: 'test-worker-secret-that-is-longer-than-32-characters',
  GRAIN_PRICE_NANOTON: '8000000',
  THROW_RATE_LIMITER: { limit: async () => ({ success: true }) },
  ASSETS: { fetch: async () => new Response('asset', { status: 404 }) },
};
// The game wallet: /admin prepares transfers from it and shows what it holds.
const GAME = 'UQBTv_M24QMqbiyEhnjNCfYU50L2RfmH9JCUiTw1xpknCQqR';
const GAME_RAW = Address.parse(GAME).toRawString();
const adminEnv = { ...env, ADMIN_TOKEN, TON_WALLET_ADDRESS: GAME };
const ORIGIN = 'https://burmalda.workers.dev';

// Replaces fetch with `reply(url, init)`; returns the recorded upstream calls.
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

const player = (path, body, headers = {}) => new Request(`${ORIGIN}${path}`, {
  method: 'POST',
  headers: { authorization: 'Bearer player.jwt', 'content-type': 'application/json', origin: ORIGIN, ...headers },
  body: JSON.stringify(body),
});
const admin = (path, body = {}, token = ADMIN_TOKEN, headers = {}) => new Request(`${ORIGIN}${path}`, {
  method: 'POST',
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', origin: ORIGIN, ...headers },
  body: JSON.stringify(body),
});

// ---------------------------------------------------------------- /admin

test('/admin is a plain 404 while ADMIN_TOKEN is not set (or too short); nothing reaches the database', async () => {
  await upstream(null, async () => {
    for (const token of [undefined, '', 'short-token']) {
      for (const path of ['/admin', '/admin/', '/admin/admin.js', '/admin/api/overview']) {
        const request = path.startsWith('/admin/api') ? admin(path, {}, ADMIN_TOKEN) : new Request(`${ORIGIN}${path}`);
        const response = await worker.fetch(request, { ...env, ADMIN_TOKEN: token });
        assert.equal(response.status, 404, `${path} with ${token}`);
      }
    }
  });
});

test('/admin page: served without data, noindex, no-store, with the CSP; unknown /admin paths are 404', async () => {
  await upstream(null, async () => {
    const page = await worker.fetch(new Request(`${ORIGIN}/admin`), adminEnv);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /^text\/html/);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.match(page.headers.get('x-robots-tag'), /noindex/);
    const html = await page.text();
    assert.match(html, /КАССА БУРМАЛДЫ/);
    assert.doesNotMatch(html, new RegExp(ADMIN_TOKEN));
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline script (CSP)');
    const script = await worker.fetch(new Request(`${ORIGIN}/admin/admin.js`), adminEnv);
    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type'), /javascript/);
    assert.doesNotMatch(await script.text(), /innerHTML/);
    assert.equal((await worker.fetch(new Request(`${ORIGIN}/admin/other`), adminEnv)).status, 404);
    assert.equal((await worker.fetch(admin('/admin/api/unknown'), adminEnv)).status, 404);
  });
});

test('/admin API: no token → 404, wrong token → 403, a page from elsewhere → 403; none of them reach the database', async () => {
  await upstream(null, async () => {
    assert.equal((await worker.fetch(admin('/admin/api/overview', {}, null), adminEnv)).status, 404);
    assert.equal((await worker.fetch(admin('/admin/api/overview', {}, `${ADMIN_TOKEN}x`), adminEnv)).status, 403);
    assert.equal((await worker.fetch(admin('/admin/api/overview', {}, 'wrong'), adminEnv)).status, 403);
    assert.equal((await worker.fetch(admin('/admin/api/reject', { id: randomUUID() }, 'wrong'), adminEnv)).status, 403);
    const elsewhere = await worker.fetch(admin('/admin/api/overview', {}, ADMIN_TOKEN, { origin: 'https://evil.example' }), adminEnv);
    assert.equal(elsewhere.status, 403);
    const get = await worker.fetch(new Request(`${ORIGIN}/admin/api/overview`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }), adminEnv);
    assert.equal(get.status, 405);
  });
});

test('/admin is rate-limited like /api, before the token is even looked at', async () => {
  const keys = [];
  const limited = { ...adminEnv, THROW_RATE_LIMITER: { limit: async ({ key }) => { keys.push(key); return { success: false }; } } };
  await upstream(null, async () => {
    const page = await worker.fetch(new Request(`${ORIGIN}/admin`, { headers: { 'cf-connecting-ip': '203.0.113.9' } }), limited);
    assert.equal(page.status, 429);
    const api = await worker.fetch(admin('/admin/api/overview', {}, 'wrong-guess'), limited);
    assert.equal(api.status, 429);
  });
  assert.deepEqual(keys, ['admin:203.0.113.9', 'admin:unknown']);
});

// The /admin API's upstreams: the database by RPC name, toncenter for the game
// wallet's TON (getAddressBalance) and USDT (v3 jetton/wallets: none here).
const adminUpstream = (rpcs, tonNanoton = '5000000000') => (url) => {
  if (url.includes('/api/v2/getAddressBalance')) return rpcReply({ ok: true, result: tonNanoton });
  if (url.includes('/api/v3/jetton/wallets')) return rpcReply({ jetton_wallets: [] });
  const name = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
  if (!name || !rpcs[name]) throw new Error(`unexpected upstream call: ${url}`);
  const answer = rpcs[name];
  return typeof answer === 'function' ? answer() : rpcReply(answer);
};
const rpcNames = (calls) => calls.map((call) => /\/rpc\/([a-z_]+)$/.exec(call.url)?.[1]).filter(Boolean);
const commentOf = (payload) => {
  const slice = Cell.fromBase64(payload).beginParse();
  assert.equal(slice.loadUint(32), 0);
  return slice.loadStringTail();
};

test('/admin overview: the Worker asks the database as itself (gateway secret, no player JWT), adds the game wallet\'s holdings, the wallet age and each button\'s plan', async () => {
  const created = '2026-10-15T12:00:00.000Z';
  const rows = {
    withdrawals: [
      { id: randomUUID(), account_id: randomUUID(), nickname: 'Вася', kind: 'withdrawal', currency: 'TON', amount_nanoton: '4500000000', amount_to_send: '4490000000',
        destination: RAW, status: 'requested', tx_hash: null, created_at: created, decided_at: null, wallet_linked_at: '2026-10-15T02:00:00.000Z' },
      { id: randomUUID(), account_id: randomUUID(), nickname: 'Петя', kind: 'withdrawal', currency: 'TON', amount_nanoton: '100000000', amount_to_send: '90000000',
        destination: RAW, status: 'sent', tx_hash: 'abc', created_at: created, decided_at: created, wallet_linked_at: '2026-10-01T00:00:00.000Z' },
    ],
    reviews: [{ round_id: 7, winner_grain: 9, nickname: null, pot_nanoton: '5000000000', winnings_nanoton: '4500000000', commission_nanoton: '500000000', note: 'winning grain has no owner' }],
  };
  await upstream(adminUpstream({ admin_overview: rows }), async (calls) => {
    const response = await worker.fetch(admin('/admin/api/overview'), adminEnv);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.deepEqual(rpcNames(calls), ['admin_overview']);
    const [overview] = calls;
    assert.equal(overview.url, 'https://example.supabase.co/rest/v1/rpc/admin_overview');
    assert.equal(overview.init.headers.authorization, undefined);
    assert.deepEqual(overview.body, { p_limit: 300, p_gateway_secret: env.SAND_WORKER_SECRET });
    assert.ok(calls.some((call) => call.url.includes('/api/v2/getAddressBalance')));
    assert.ok(calls.some((call) => call.url.includes('/api/v3/jetton/wallets')));
    for (const call of calls) assert.doesNotMatch(JSON.stringify(call), new RegExp(ADMIN_TOKEN));

    assert.deepEqual(data.game, { address: GAME, raw: GAME_RAW, network: '-239', ton_nanoton: '5000000000', usdt_micro: '0' });
    const [fresh, old] = data.withdrawals;
    const friendly = friendlyAddress(RAW);
    assert.match(friendly, /^UQ[A-Za-z0-9_-]{46}$/);
    assert.equal(fresh.destination_friendly, friendly);
    // No ton:// link any more: the owner confirms a transfer the server prepares (/admin/api/prepare).
    assert.equal(fresh.transfer_url, undefined);
    assert.equal(fresh.wallet_age_ms, 10 * 3600 * 1000);
    assert.equal(fresh.fresh_wallet, true);   // linked 10 h before the request
    assert.equal(old.fresh_wallet, false);
    assert.deepEqual(fresh.plan, { state: 'ready', steps: 'pay', label: 'Выплатить 4,49 TON', text: '' });
    assert.equal(old.plan, null);
    assert.equal(data.reviews[0].round_id, 7);
  });
});

test('/admin actions: reject / clear check their ids before the database; prepare / refund build the transfer from the database\'s reservation; «Отправлено» is gone', async () => {
  // Nothing reaches the database with a bad id or action. The old «Отправлено» (sent + tx hash) was
  // removed in 48dcfec: a withdrawal closes only when the wallet scan sees its transfer on chain.
  await upstream(null, async () => {
    for (const body of [{ id: randomUUID(), tx_hash: 'abc' }, { id: 'nope' }, {}]) {
      assert.equal((await worker.fetch(admin('/admin/api/sent', body), adminEnv)).status, 404);
    }
    for (const body of [{}, { id: 'nope' }, { id: 42 }, { id: `${randomUUID()}x` }]) {
      const response = await worker.fetch(admin('/admin/api/reject', body), adminEnv);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal((await response.json()).code, 'INVALID_ID');
    }
    for (const [body, code] of [
      [{ what: 'sent', id: randomUUID() }, 'INVALID_ACTION'],
      [{ id: randomUUID() }, 'INVALID_ACTION'],
      [{ what: 'pay', id: '42' }, 'INVALID_ID'],
      [{ what: 'swap', id: 'nope' }, 'INVALID_ID'],
      [{ what: 'refund', id: randomUUID() }, 'INVALID_ID'],
      [{ what: 'refund', id: '1'.repeat(19) }, 'INVALID_ID'],
      [{ what: 'refund', id: '4 2' }, 'INVALID_ID'],
    ]) {
      const response = await worker.fetch(admin('/admin/api/clear', body), adminEnv);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal((await response.json()).code, code, JSON.stringify(body));
    }
    // Without the game wallet the server cannot prepare a transfer.
    for (const path of ['/admin/api/prepare', '/admin/api/refund', '/admin/api/overview']) {
      const response = await worker.fetch(admin(path, { id: randomUUID() }), { ...adminEnv, TON_WALLET_ADDRESS: undefined });
      assert.equal(response.status, 503, path);
      assert.equal((await response.json()).code, 'PAYMENTS_NOT_CONFIGURED');
    }
  });

  const id = randomUUID();
  await upstream(adminUpstream({
    admin_reject_withdrawal: () => rpcReply({ code: 'PT409', message: 'decided', hint: 'WITHDRAWAL_DECIDED' }, 409),
    admin_clear_reservation: { cleared: true },
  }), async (calls) => {
    const refused = await worker.fetch(admin('/admin/api/reject', { id: id.toUpperCase() }), adminEnv);
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).code, 'WITHDRAWAL_DECIDED');
    assert.equal(calls[0].url, 'https://example.supabase.co/rest/v1/rpc/admin_reject_withdrawal');
    assert.equal(calls[0].init.headers.authorization, undefined);
    assert.deepEqual(calls[0].body, { p_withdrawal_id: id, p_gateway_secret: env.SAND_WORKER_SECRET });

    assert.equal((await worker.fetch(admin('/admin/api/clear', { what: 'pay', id: id.toUpperCase() }), adminEnv)).status, 200);
    assert.equal((await worker.fetch(admin('/admin/api/clear', { what: 'refund', id: '42' }), adminEnv)).status, 200);
    assert.deepEqual(calls.slice(1).map((call) => call.body), [
      { p_what: 'pay', p_withdrawal_id: id, p_transfer_id: null, p_gateway_secret: env.SAND_WORKER_SECRET },
      { p_what: 'refund', p_withdrawal_id: null, p_transfer_id: '42', p_gateway_secret: env.SAND_WORKER_SECRET },
    ]);
  });

  // prepare / refund: the request must be one the overview lists and ready; the amount and the
  // wallet then come from the database's reservation (admin_prepare_*), not from the page.
  const waiting = randomUUID();
  const overview = {
    withdrawals: [
      { id, kind: 'withdrawal', currency: 'TON', status: 'requested', amount_to_send: '4490000000', destination: RAW },
      { id: waiting, kind: 'withdrawal', currency: 'TON', status: 'requested', amount_to_send: '4490000000', destination: RAW, pay_sent_at: new Date().toISOString() },
    ],
    unidentified: [{ id: '42', currency: 'TON', value: '700000000', sender: RAW }],
  };
  await upstream(adminUpstream({
    admin_overview: overview,
    admin_prepare_pay: { amount_to_send: '4480000000', destination: RAW },
    admin_prepare_refund: { currency: 'TON', value: '700000000', sender: RAW },
  }), async (calls) => {
    for (const [path, body, status] of [
      ['/admin/api/prepare', { id: randomUUID() }, 404],
      ['/admin/api/prepare', { id: 'nope' }, 404],
      ['/admin/api/prepare', { id: waiting }, 409],   // passed to the wallet a minute ago: not offered twice
      ['/admin/api/refund', { id: '43' }, 404],
    ]) {
      const response = await worker.fetch(admin(path, body), adminEnv);
      assert.equal(response.status, status, JSON.stringify(body));
      assert.equal((await response.json()).code, 'NOT_READY');
    }
    assert.deepEqual(rpcNames(calls), ['admin_overview', 'admin_overview', 'admin_overview', 'admin_overview']);

    calls.length = 0;
    const pay = await worker.fetch(admin('/admin/api/prepare', { id: id.toUpperCase() }), adminEnv);
    assert.equal(pay.status, 200);
    const prepared = await pay.json();
    assert.deepEqual(rpcNames(calls), ['admin_overview', 'admin_prepare_pay']);
    assert.deepEqual(calls.at(-1).body, { p_withdrawal_id: id, p_gateway_secret: env.SAND_WORKER_SECRET });
    assert.equal(prepared.steps, 'pay');
    assert.equal(prepared.messages.length, 1);
    const [message] = prepared.messages;
    assert.equal(message.address, friendlyAddress(RAW));
    assert.equal(message.amount, '4480000000'); // the database's amount
    assert.equal(commentOf(message.payload), `w:${id}`);

    calls.length = 0;
    const refund = await worker.fetch(admin('/admin/api/refund', { id: '42' }), adminEnv);
    assert.equal(refund.status, 200);
    const back = await refund.json();
    assert.deepEqual(rpcNames(calls), ['admin_overview', 'admin_prepare_refund']);
    assert.deepEqual(calls.at(-1).body, { p_transfer_id: '42', p_gateway_secret: env.SAND_WORKER_SECRET });
    assert.equal(back.messages.length, 1);
    assert.equal(back.messages[0].address, friendlyAddress(RAW));
    assert.equal(back.messages[0].amount, '700000000');
    assert.equal(commentOf(back.messages[0].payload), 'r:42');
  });
});

test('the closed custom domain never shows /admin', async () => {
  await upstream(null, async () => {
    const page = await worker.fetch(new Request('https://burmalda.fans/admin'), { ...adminEnv, ASSETS: { fetch: async () => { throw new Error('asset'); } } });
    assert.equal(page.status, 200);
    assert.doesNotMatch(await page.text(), /КАССА/);
  });
});

test('wrangler.jsonc: /admin runs the Worker first; WITHDRAW_MIN_NANOTON is 0.1 TON; ADMIN_TOKEN is not a required secret', () => {
  const config = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const runFirst = JSON.parse(/"run_worker_first":\s*(\[[^\]]*\])/.exec(config)[1]);
  assert.ok(runFirst.includes('/admin') && runFirst.includes('/admin/*'));
  assert.match(config, /"WITHDRAW_MIN_NANOTON":\s*"100000000"/);
  assert.doesNotMatch(/"required":\s*\[[^\]]*\]/.exec(config)[0], /ADMIN_TOKEN/);
});

// ------------------------------------------------------- player endpoints

test('«Вывести»: the request id and the amount are checked before the database', async () => {
  await upstream(null, async () => {
    const cases = [
      [{ amount_nanoton: '1000000000' }, 400, 'INVALID_REQUEST_ID'],
      [{ request_id: 'x', amount_nanoton: '1000000000' }, 400, 'INVALID_REQUEST_ID'],
      [{ request_id: randomUUID(), amount_nanoton: 1000000000 }, 400, 'INVALID_AMOUNT'],
      [{ request_id: randomUUID(), amount_nanoton: '1.5' }, 400, 'INVALID_AMOUNT'],
      [{ request_id: randomUUID(), amount_nanoton: '-5' }, 400, 'INVALID_AMOUNT'],
      [{ request_id: randomUUID(), amount_nanoton: '0' }, 400, 'INVALID_AMOUNT'],
      [{ request_id: randomUUID(), amount_nanoton: '10000000000001' }, 400, 'INVALID_AMOUNT'],
      [{ request_id: randomUUID(), amount_nanoton: '99999999' }, 400, 'AMOUNT_TOO_SMALL'],
    ];
    for (const [body, status, code] of cases) {
      const response = await worker.fetch(player('/api/account/withdraw', body), env);
      assert.equal(response.status, status, JSON.stringify(body));
      const answer = await response.json();
      assert.equal(answer.code, code, JSON.stringify(body));
      if (code === 'AMOUNT_TOO_SMALL') assert.equal(answer.message, 'Минимум для вывода — 0.1 TON.');
    }
    // A higher minimum from WITHDRAW_MIN_NANOTON; a broken one switches withdrawals off.
    const higher = await worker.fetch(player('/api/account/withdraw', { request_id: randomUUID(), amount_nanoton: '400000000' }),
      { ...env, WITHDRAW_MIN_NANOTON: '500000000' });
    assert.equal((await higher.json()).code, 'AMOUNT_TOO_SMALL');
    const broken = await worker.fetch(player('/api/account/withdraw', { request_id: randomUUID(), amount_nanoton: '400000000' }),
      { ...env, WITHDRAW_MIN_NANOTON: 'abc' });
    assert.equal(broken.status, 503);
    // The usual ingress rules: a session, same origin, JSON, POST.
    assert.equal((await worker.fetch(player('/api/account/withdraw', {}, { authorization: '' }), env)).status, 401);
    assert.equal((await worker.fetch(player('/api/account/withdraw', {}, { origin: 'https://evil.example' }), env)).status, 403);
    assert.equal((await worker.fetch(new Request(`${ORIGIN}/api/account/withdraw`), env)).status, 405);
  });
});

test('«Вывести»: a valid request goes to request_withdrawal as the player (the database keeps its own minimum); wallets come back as UQ…', async () => {
  const requestId = randomUUID();
  const state = {
    withdrawable_nanoton: '0', ton_balance: '0', wallet: RAW, replayed: false,
    items: [{ id: requestId, amount_nanoton: '4500000000', destination: RAW, status: 'requested' }],
    withdrawal: { id: requestId, amount_nanoton: '4500000000', destination: RAW, status: 'requested' },
  };
  await upstream(() => rpcReply(state), async (calls) => {
    const response = await worker.fetch(player('/api/account/withdraw', { request_id: requestId.toUpperCase(), amount_nanoton: '4500000000' }), env);
    assert.equal(response.status, 201);
    const data = await response.json();
    assert.equal(calls[0].url, 'https://example.supabase.co/rest/v1/rpc/request_withdrawal');
    assert.equal(calls[0].init.headers.authorization, 'Bearer player.jwt');
    assert.deepEqual(calls[0].body, {
      p_request_id: requestId, p_amount_nanoton: '4500000000', p_gateway_secret: env.SAND_WORKER_SECRET,
    });
    assert.equal(data.wallet, friendlyAddress(RAW));
    assert.equal(data.items[0].destination, friendlyAddress(RAW));
    assert.equal(data.withdrawal.destination, friendlyAddress(RAW));
    assert.equal(data.min_nanoton, '100000000');
  });
});

test('«Вывести»: the database\'s refusals reach the page with a Russian message and the numbers', async () => {
  const replies = [
    [rpcReply({ code: 'PT402', message: 'Only winnings', hint: 'NOT_WITHDRAWABLE', details: '{"withdrawable_nanoton": "1500000000"}' }, 402),
      402, 'NOT_WITHDRAWABLE', 'Вывести можно только выигрыш: сейчас 1.5 TON.'],
    [rpcReply({ code: 'PT409', message: 'Link a TON wallet first', hint: 'WALLET_REQUIRED' }, 409),
      409, 'WALLET_REQUIRED', 'Сначала привяжите TON-кошелёк — выводим только на него.'],
    [rpcReply({ code: 'PT403', message: 'Sign-in required', hint: 'SIGN_IN_REQUIRED' }, 403), 403, 'SIGN_IN_REQUIRED', 'Войдите в профиль.'],
    // The database's own minimum (027) may be above the Worker's pre-check: its number is shown.
    [rpcReply({ code: 'PT400', message: 'Too small', hint: 'AMOUNT_TOO_SMALL', details: '{"min_nanoton": "2500000000"}' }, 400),
      400, 'AMOUNT_TOO_SMALL', 'Минимум для вывода — 2.5 TON.'],
  ];
  for (const [reply, status, code, message] of replies) {
    await upstream(() => reply.clone(), async () => {
      const response = await worker.fetch(player('/api/account/withdraw', { request_id: randomUUID(), amount_nanoton: '2000000000' }), env);
      assert.equal(response.status, status);
      const data = await response.json();
      assert.equal(data.code, code);
      assert.equal(data.message, message);
      if (code === 'NOT_WITHDRAWABLE') assert.equal(data.withdrawable_nanoton, '1500000000');
      if (code === 'AMOUNT_TOO_SMALL') assert.equal(data.min_nanoton, '2500000000');
    });
  }
  // The database did not answer: the same request id is safe to repeat.
  await upstream(() => { throw new Error('down'); }, async () => {
    const response = await worker.fetch(player('/api/account/withdraw', { request_id: randomUUID(), amount_nanoton: '2000000000' }), env);
    assert.equal(response.status, 502);
    assert.match((await response.json()).message, /второй раз не спишется/);
  });
});

test('the profile\'s «Вывод» reads get_withdrawals as the player and adds the minimum', async () => {
  await upstream(() => rpcReply({ withdrawable_nanoton: '4500000000', ton_balance: '6500000000', wallet: null, items: [] }), async (calls) => {
    const response = await worker.fetch(player('/api/account/withdrawals', {}), env);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(calls[0].url, 'https://example.supabase.co/rest/v1/rpc/get_withdrawals');
    assert.equal(calls[0].init.headers.authorization, 'Bearer player.jwt');
    assert.deepEqual(data, { withdrawable_nanoton: '4500000000', ton_balance: '6500000000', wallet: null, items: [], min_nanoton: '100000000' });
  });
});
