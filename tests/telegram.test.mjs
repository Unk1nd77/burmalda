import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import worker from '../worker/index.js';
import { verifyTelegramLogin } from '../worker/telegram.js';

const BOT_TOKEN = '123456789:AAFakeTokenForLocalTestsOnly_0123456789';
const env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SAND_WORKER_SECRET: 'test-worker-secret-that-is-longer-than-32-characters',
  TON_WALLET_ADDRESS: 'UQBTv_M24QMqbiyEhnjNCfYU50L2RfmH9JCUiTw1xpknCQqR',
  GRAIN_PRICE_NANOTON: '8000000',
  TELEGRAM_BOT_TOKEN: BOT_TOKEN,
  THROW_RATE_LIMITER: { limit: async () => ({ success: true }) },
  ASSETS: { fetch: async () => new Response('asset') },
};

// Signs Login Widget data exactly as Telegram's documentation describes, with node:crypto
// (independent of the Worker's WebCrypto code).
export function signLogin(fields, token = BOT_TOKEN) {
  const checkString = Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join('\n');
  const secret = createHash('sha256').update(token).digest();
  return { ...fields, hash: createHmac('sha256', secret).update(checkString).digest('hex') };
}
const now = () => Math.floor(Date.now() / 1000);
const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));
const user = (extra = {}) => ({ id: 987654321, first_name: 'Вася', username: 'vasya_ton', auth_date: now(), ...extra });

const post = (path, body, environment = env) => worker.fetch(new Request(`https://app.test${path}`, {
  method: 'POST',
  headers: { authorization: 'Bearer user-jwt', 'content-type': 'application/json' },
  body: JSON.stringify(body),
}), environment);

async function withSupabase(handler, run) {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const calls = [];
  console.error = () => {};
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    return handler(call);
  };
  try { await run(calls); }
  finally { globalThis.fetch = originalFetch; console.error = originalError; }
}

test('a correctly signed Login Widget payload is accepted', async () => {
  const signed = signLogin(user({ last_name: 'Пупкин', photo_url: 'https://t.me/i/userpic/320/x.jpg' }));
  assert.deepEqual(await verifyTelegramLogin(signed, BOT_TOKEN), {
    id: '987654321', hash: signed.hash, username: 'vasya_ton', firstName: 'Вася', lastName: 'Пупкин',
  });
});

test('forged, tampered, stale or malformed Login Widget payloads are rejected', async () => {
  const good = signLogin(user());
  const cases = {
    'signed with another bot token': signLogin(user(), '999:AnotherTokenAnotherTokenAnother123'),
    'id changed after signing': { ...good, id: 1 },
    'username changed after signing': { ...good, username: 'admin' },
    'field added after signing': { ...good, last_name: 'X' },
    'field removed after signing': without(good, 'username'),
    'hash missing': without(good, 'hash'),
    'hash in upper case': { ...good, hash: good.hash.toUpperCase() },
    'older than an hour': signLogin(user({ auth_date: now() - 3601 })),
    // audit2 L9: the widget data is good for 10 minutes, not an hour.
    'older than 10 minutes': signLogin(user({ auth_date: now() - 601 })),
    'from the future': signLogin(user({ auth_date: now() + 3600 })),
    'unknown field': signLogin(user({ is_admin: 'true' })),
    'object value': signLogin(user({ first_name: { a: 1 } })),
    'not an object': 'id=1',
    'array': [good],
    'null': null,
    'bad id': signLogin(user({ id: '0x10' })),
  };
  for (const [name, data] of Object.entries(cases)) {
    await assert.rejects(verifyTelegramLogin(data, BOT_TOKEN), Error, name);
  }
});

test('Telegram sign-in is off without the bot token, and never touches the database then', async () => {
  const MONEY_SETTINGS = `${env.SUPABASE_URL}/rest/v1/rpc/get_money_settings`;
  await withSupabase(() => Response.json({}), async (calls) => {
    const response = await post('/api/account/telegram', { auth: signLogin(user()) }, { ...env, TELEGRAM_BOT_TOKEN: undefined });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'TELEGRAM_NOT_CONFIGURED');
    assert.equal(calls.length, 0);
    // /api/config reads only the money settings (027), as the Worker: no sign-in RPC, no Telegram.
    const config = await (await worker.fetch(new Request('https://app.test/api/config'), { ...env, TELEGRAM_BOT_TOKEN: undefined })).json();
    assert.equal(config.login.telegram, null);
    assert.deepEqual(calls.map((call) => call.url), [MONEY_SETTINGS]);
    assert.equal(calls[0].headers.authorization, undefined);
  });
  await withSupabase(() => Response.json({}), async (calls) => {
    const config = await (await worker.fetch(new Request('https://app.test/api/config'), env)).json();
    assert.deepEqual(config.login.telegram, { bot_id: 123456789 });
    assert.deepEqual(calls.map((call) => call.url), [MONEY_SETTINGS]);
  });
});

test('a forged sign-in is refused before the database; a real one signs the session in', async () => {
  const profile = { signed_in: true, nickname: 'Игрок-1A2B', ton_balance: '0', grain_balance: 0, identities: [{ provider: 'telegram', label: '@vasya_ton' }], created: true, returning: false };
  await withSupabase(() => Response.json(profile), async (calls) => {
    const forged = await post('/api/account/telegram', { auth: { ...signLogin(user()), id: 1 } });
    assert.equal(forged.status, 403);
    assert.equal((await forged.json()).code, 'INVALID_TELEGRAM_LOGIN');
    assert.equal(calls.length, 0);

    const response = await post('/api/account/telegram', { auth: signLogin(user()), link: true });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), profile);
    assert.match(calls[0].url, /\/rpc\/sign_in_telegram$/);
    assert.equal(calls[0].headers.authorization, 'Bearer user-jwt');
    // No nickname from Telegram (audit2 M4); the data's hash makes it single-use in the database (L9).
    const signed = calls[0].body;
    assert.deepEqual(Object.keys(signed).sort(), ['p_auth_hash', 'p_gateway_secret', 'p_label', 'p_link', 'p_telegram_id']);
    assert.equal(signed.p_telegram_id, '987654321');
    assert.equal(signed.p_label, '@vasya_ton');
    assert.equal(signed.p_link, true);
    assert.match(signed.p_auth_hash, /^[0-9a-f]{64}$/);
    assert.equal(signed.p_gateway_secret, env.SAND_WORKER_SECRET);
  });
});

test('a Telegram name never becomes a nickname, and one with markup not even a label', async () => {
  await withSupabase(() => Response.json({ signed_in: true }), async (calls) => {
    await post('/api/account/telegram', { auth: signLogin({ id: 5, first_name: '<img src=x onerror=alert(1)>', auth_date: now() }) });
    assert.equal('p_nickname' in calls[0].body, false);
    assert.equal(calls[0].body.p_label, null);
    await post('/api/account/telegram', { auth: signLogin({ id: 6, first_name: 'Иван', last_name: 'Петров', auth_date: now() }) });
    assert.equal('p_nickname' in calls[1].body, false);
  });
});

test('used Login Widget data comes back with a clear message', async () => {
  await withSupabase(() => Response.json({ code: 'PT409', message: 'x', hint: 'TELEGRAM_LOGIN_REUSED' }, { status: 409 }), async () => {
    const response = await post('/api/account/telegram', { auth: signLogin(user()) });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { code: 'TELEGRAM_LOGIN_REUSED', message: 'Эти данные Telegram уже использованы. Войдите через Telegram ещё раз.' });
  });
});

test('a profile conflict keeps its code for the page', async () => {
  await withSupabase(() => Response.json({ code: 'PT409', message: 'x', hint: 'IDENTITY_TAKEN' }, { status: 409 }), async () => {
    const response = await post('/api/account/telegram', { auth: signLogin(user()), link: true });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'IDENTITY_TAKEN');
  });
});
