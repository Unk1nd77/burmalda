// Withdrawal requests and the owner's /admin page in the Worker (migration 019),
// no network: fetch is replaced, an unexpected upstream call fails the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
const adminEnv = { ...env, ADMIN_TOKEN };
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

test('/admin overview: the Worker asks the database as itself (gateway secret, no player JWT) and adds the Tonkeeper link and the wallet age', async () => {
  const created = '2026-10-15T12:00:00.000Z';
  const rows = {
    withdrawals: [
      { id: randomUUID(), account_id: randomUUID(), nickname: 'Вася', amount_nanoton: '4500000000', destination: RAW,
        status: 'requested', tx_hash: null, created_at: created, decided_at: null, wallet_linked_at: '2026-10-15T02:00:00.000Z' },
      { id: randomUUID(), account_id: randomUUID(), nickname: 'Петя', amount_nanoton: '100000000', destination: RAW,
        status: 'sent', tx_hash: 'abc', created_at: created, decided_at: created, wallet_linked_at: '2026-10-01T00:00:00.000Z' },
    ],
    reviews: [{ round_id: 7, winner_grain: 9, nickname: null, pot_nanoton: '5000000000', winnings_nanoton: '4500000000', commission_nanoton: '500000000', note: 'winning grain has no owner' }],
  };
  await upstream(() => rpcReply(rows), async (calls) => {
    const response = await worker.fetch(admin('/admin/api/overview'), adminEnv);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://example.supabase.co/rest/v1/rpc/admin_overview');
    assert.equal(calls[0].init.headers.authorization, undefined);
    assert.equal(calls[0].body.p_gateway_secret, env.SAND_WORKER_SECRET);
    assert.doesNotMatch(JSON.stringify(calls[0]), new RegExp(ADMIN_TOKEN));
    const [fresh, old] = data.withdrawals;
    const friendly = friendlyAddress(RAW);
    assert.match(friendly, /^UQ[A-Za-z0-9_-]{46}$/);
    assert.equal(fresh.destination_friendly, friendly);
    assert.equal(fresh.transfer_url, `ton://transfer/${friendly}?amount=4500000000`);
    assert.equal(fresh.wallet_age_ms, 10 * 3600 * 1000);
    assert.equal(fresh.fresh_wallet, true);   // linked 10 h before the request
    assert.equal(old.fresh_wallet, false);
    assert.equal(data.reviews[0].round_id, 7);
  });
});

test('/admin «Отправлено» / «Отклонить»: ids and tx hashes are checked before the database; refusals come back with their code', async () => {
  await upstream(null, async () => {
    assert.equal((await worker.fetch(admin('/admin/api/sent', { id: 'nope' }), adminEnv)).status, 400);
    assert.equal((await worker.fetch(admin('/admin/api/reject', {}), adminEnv)).status, 400);
    const badHash = await worker.fetch(admin('/admin/api/sent', { id: randomUUID(), tx_hash: 'has spaces <b>' }), adminEnv);
    assert.equal(badHash.status, 400);
    assert.equal((await badHash.json()).code, 'INVALID_TX_HASH');
  });
  const id = randomUUID();
  await upstream((url) => (url.endsWith('admin_reject_withdrawal')
    ? rpcReply({ code: 'PT409', message: 'decided', hint: 'WITHDRAWAL_DECIDED' }, 409)
    : rpcReply({ id, status: 'sent', changed: true })), async (calls) => {
    const sent = await worker.fetch(admin('/admin/api/sent', { id, tx_hash: '  Ab12+/=_-cd  ' }), adminEnv);
    assert.equal(sent.status, 200);
    assert.deepEqual(calls[0].body, { p_withdrawal_id: id, p_tx_hash: 'Ab12+/=_-cd', p_gateway_secret: env.SAND_WORKER_SECRET });
    const noHash = await worker.fetch(admin('/admin/api/sent', { id, tx_hash: '' }), adminEnv);
    assert.equal(noHash.status, 200);
    assert.equal(calls[1].body.p_tx_hash, null);
    const refused = await worker.fetch(admin('/admin/api/reject', { id }), adminEnv);
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).code, 'WITHDRAWAL_DECIDED');
    assert.equal(calls[2].url, 'https://example.supabase.co/rest/v1/rpc/admin_reject_withdrawal');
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

test('«Вывести»: a valid request goes to request_withdrawal as the player, with the minimum; wallets come back as UQ…', async () => {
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
      p_request_id: requestId, p_amount_nanoton: '4500000000', p_min_nanoton: '100000000', p_gateway_secret: env.SAND_WORKER_SECRET,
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
  ];
  for (const [reply, status, code, message] of replies) {
    await upstream(() => reply.clone(), async () => {
      const response = await worker.fetch(player('/api/account/withdraw', { request_id: randomUUID(), amount_nanoton: '2000000000' }), env);
      assert.equal(response.status, status);
      const data = await response.json();
      assert.equal(data.code, code);
      assert.equal(data.message, message);
      if (code === 'NOT_WITHDRAWABLE') assert.equal(data.withdrawable_nanoton, '1500000000');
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
