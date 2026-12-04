// Night audit 2 (15.10) as regression tests for the Worker, no network (fetch
// is replaced; an unexpected upstream call fails the test). "M5 …", "L4 …",
// "L5 …" were failing FINDINGs of the audit and now check the fix; "HOLDS …"
// tests check defences that already held.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import worker from '../worker/index.js';
import { cleanNickname } from '../worker/shared.js';
import { starsConfig } from '../worker/stars.js';
import { verifyTelegramLogin } from '../worker/telegram.js';

const BOT_TOKEN = '123456789:AAFakeTokenForLocalTestsOnly_0123456789';
const env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SAND_WORKER_SECRET: 'test-worker-secret-that-is-longer-than-32-characters',
  TON_WALLET_ADDRESS: 'UQBTv_M24QMqbiyEhnjNCfYU50L2RfmH9JCUiTw1xpknCQqR',
  GRAIN_PRICE_NANOTON: '8000000',
  TELEGRAM_BOT_TOKEN: BOT_TOKEN,
  TELEGRAM_WEBHOOK_SECRET: 'local-webhook-secret-123',
  STAR_PRICE_NANOTON: '8000000',
  THROW_RATE_LIMITER: { limit: async () => ({ success: true }) },
  ASSETS: { fetch: async () => new Response('asset') },
};

const signLogin = (fields, token = BOT_TOKEN) => {
  const checkString = Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join('\n');
  const secret = createHash('sha256').update(token).digest();
  return { ...fields, hash: createHmac('sha256', secret).update(checkString).digest('hex') };
};
const now = () => Math.floor(Date.now() / 1000);
// /api/config reads the database's money settings (027) as the Worker — the one call it makes
// (refused here like any other: the config is still served, without the database's numbers).
const MONEY_SETTINGS = `${env.SUPABASE_URL}/rest/v1/rpc/get_money_settings`;

async function noNetwork(run) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(String(url)); throw new Error(`network call in an audit test: ${url}`); };
  try { await run(calls); } finally { globalThis.fetch = originalFetch; }
}

test('M5: the Worker nickname rule refuses invisible names, «Ваша песчинка» and glyphs that are 3–4 letters wide', () => {
  const accepted = Object.entries({
    hangulFiller: '\u3164\u3164',
    fillerPlusDot: '\u3164.',
    halfwidthFiller: '\uFFA0\uFFA0',
    choseongFiller: '\u115F\u1160',
    ownGrainLabel: 'Ваша песчинка',
    arabicLigature: '\uFDFA'.repeat(20),
    cuneiform: '\u{1242B}'.repeat(20),
  }).filter(([, nick]) => cleanNickname(nick) !== null).map(([name]) => name);
  assert.deepEqual(accepted, []);
});

test('HOLDS: the Worker nickname rule refuses markup, bidi controls and zero-width; a line separator becomes a plain space', () => {
  for (const nick of ['<b>x</b>', 'a\u202Eb', 'a\u200Bb', 'a\u0085b', 'a\u0000b', 'x', 'a'.repeat(21), '"><svg onload=1>', '  ']) {
    assert.equal(cleanNickname(nick), null, JSON.stringify(nick));
  }
  assert.equal(cleanNickname('a\u2028b'), 'a b');
});

test('L4: a STAR_PRICE_NANOTON above 0.1 TON per star (a typo like 4000000000 = 4 TON/star) leaves Stars off', () => {
  const config = starsConfig({ ...env, STAR_PRICE_NANOTON: '4000000000' });
  // A sane ceiling: Telegram sells a star for ~0.013–0.02 USD; 0.1 TON per star is already ~10x that.
  assert.equal(config, null, `accepted rate ${config?.rate} nanoTON per star, min ${config?.minStars} stars`);
});

test('HOLDS: Telegram login data with a newline trick cannot change the signed id', async () => {
  // Suppose Telegram let a name carry "\nid=1": the signed string would hold both lines.
  const authDate = now();
  const signed = signLogin({ auth_date: authDate, first_name: 'A\nid=1', id: 2 });
  await assert.rejects(verifyTelegramLogin({ auth_date: authDate, first_name: 'A', id: '1\nid=2', hash: signed.hash }, BOT_TOKEN));
  await assert.rejects(verifyTelegramLogin({ auth_date: authDate, first_name: 'A', id: 1, hash: signed.hash }, BOT_TOKEN));
  // Wrong bot token, stale, future, unknown field, no hash: all refused.
  await assert.rejects(verifyTelegramLogin(signLogin({ auth_date: authDate, id: 5 }, '1:other'), BOT_TOKEN));
  await assert.rejects(verifyTelegramLogin(signLogin({ auth_date: authDate - 3601, id: 5 }), BOT_TOKEN));
  await assert.rejects(verifyTelegramLogin(signLogin({ auth_date: authDate - 601, id: 5 }), BOT_TOKEN)); // L9: 10 minutes
  await assert.rejects(verifyTelegramLogin(signLogin({ auth_date: authDate + 600, id: 5 }), BOT_TOKEN));
  await assert.rejects(verifyTelegramLogin(signLogin({ auth_date: authDate, id: 5, is_admin: 1 }), BOT_TOKEN));
  await assert.rejects(verifyTelegramLogin({ auth_date: authDate, id: 5 }, BOT_TOKEN));
  assert.equal((await verifyTelegramLogin(signLogin({ auth_date: authDate, id: 5 }), BOT_TOKEN)).id, '5');
});

test('HOLDS: without TELEGRAM_BOT_TOKEN Telegram login, Stars and the webhook are really off (no upstream call)', async () => {
  await noNetwork(async (calls) => {
    const off = { ...env, TELEGRAM_BOT_TOKEN: undefined };
    const post = (path, body, headers = {}) => worker.fetch(new Request(`https://app.test${path}`, {
      method: 'POST', headers: { authorization: 'Bearer jwt', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    }), off);
    assert.equal((await post('/api/account/telegram', { auth: signLogin({ auth_date: now(), id: 5 }) })).status, 503);
    assert.equal((await post('/api/account/stars', { stars: 125 })).status, 503);
    assert.equal((await post('/api/telegram/webhook', { message: { successful_payment: {} } }, { 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET })).status, 503);
    const config = await (await worker.fetch(new Request('https://app.test/api/config'), off)).json();
    assert.equal(config.login.telegram, null);
    assert.equal(config.topup.stars, null);
    assert.deepEqual(calls, [MONEY_SETTINGS]);
  });
});

test('HOLDS: the webhook ignores everything without the exact secret header; /api/config shows the bot id, never the token', async () => {
  await noNetwork(async (calls) => {
    for (const secret of [null, '', 'local-webhook-secret-12', 'local-webhook-secret-1234', 'LOCAL-WEBHOOK-SECRET-123']) {
      const response = await worker.fetch(new Request('https://app.test/api/telegram/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(secret === null ? {} : { 'x-telegram-bot-api-secret-token': secret }) },
        body: JSON.stringify({ message: { successful_payment: { currency: 'XTR', total_amount: 125, invoice_payload: '66666666-6666-4666-8666-666666666666', telegram_payment_charge_id: 'c' } } }),
      }), env);
      assert.equal(response.status, 403, String(secret));
    }
    const text = await (await worker.fetch(new Request('https://app.test/api/config'), env)).text();
    assert.equal(text.includes('AAFakeToken'), false);
    assert.equal(text.includes(env.TELEGRAM_WEBHOOK_SECRET), false);
    assert.match(text, /"bot_id":123456789/);
    assert.deepEqual(calls, [MONEY_SETTINGS]);
  });
});

test('HOLDS: new money endpoints refuse bad amounts before any database call', async () => {
  await noNetwork(async (calls) => {
    const post = (path, body) => worker.fetch(new Request(`https://app.test${path}`, {
      method: 'POST', headers: { authorization: 'Bearer jwt', 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), env);
    for (const amount of [500000000, '499999999', '0', '-500000000', '5e8', '500000000.5', '10000000000001', ' 500000000', null]) {
      assert.equal((await post('/api/account/topup', { amount_nanoton: amount })).status, 400, String(amount));
    }
    for (const stars of [9, 0, -1, 10.5, '10', 100001, 1e300]) {
      assert.equal((await post('/api/account/stars', { stars })).status, 400, String(stars));
    }
    const rid = '11111111-1111-4111-8111-111111111111';
    for (const grains of [0, -10, 1, 11, 1000, '10', 10.5, null]) {
      assert.equal((await post('/api/account/buy', { request_id: rid, grains })).status, 400, String(grains));
    }
    assert.deepEqual(calls, []);
  });
});

test('L5: switching Stars off (rate removed) while invoices are out: the webhook still credits successful_payment', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(String(url)); return new Response(JSON.stringify({ found: true, applied: true }), { status: 200 }); };
  try {
    const response = await worker.fetch(new Request('https://app.test/api/telegram/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 1, message: { successful_payment: {
        currency: 'XTR', total_amount: 125, invoice_payload: '66666666-6666-4666-8666-666666666666', telegram_payment_charge_id: 'charge-1' } } }),
    }), { ...env, STAR_PRICE_NANOTON: undefined });
    assert.equal(response.status, 200, `webhook answered ${response.status}; confirm_stars_payment called: ${calls.some((u) => u.includes('confirm_stars_payment'))}`);
  } finally { globalThis.fetch = originalFetch; }
});
