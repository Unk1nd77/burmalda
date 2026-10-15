import { Buffer } from 'node:buffer';
import {
  callRpc, cleanNickname, gatewayConfigured, gatewayNotConfigured, json, logDependencyFailure, readUserJson, rpcRefusal, upstreamUnavailable,
} from './shared.js';

// Telegram: signing in with the Login Widget, and (stars.js) paying with Stars.
// Everything here is off until the TELEGRAM_BOT_TOKEN secret is set.
// Login Widget data is good for 10 minutes and, in the database, signs in once (audit2 L9).
const LOGIN_MAX_AGE_SECONDS = 10 * 60;
const LOGIN_FIELDS = new Set(['id', 'first_name', 'last_name', 'username', 'photo_url', 'auth_date', 'hash']);
const encoder = new TextEncoder();

export const telegramConfigured = (env) => typeof env.TELEGRAM_BOT_TOKEN === 'string' && /^\d{3,20}:[\w-]{20,}$/.test(env.TELEGRAM_BOT_TOKEN);

// The bot's numeric id (the part of the token before ":") — public, the Login Widget needs it.
export const telegramBotId = (env) => (telegramConfigured(env) ? Number(env.TELEGRAM_BOT_TOKEN.split(':')[0]) : null);

export const telegramNotConfigured = () => json({ code: 'TELEGRAM_NOT_CONFIGURED', message: 'Вход через Telegram пока не настроен.' }, 503);

export const timingSafeEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

// Checks Login Widget data the way Telegram documents it
// (core.telegram.org/widgets/login#checking-authorization):
// secret_key = SHA256(bot_token); hash = hex(HMAC_SHA256(data_check_string, secret_key)),
// data_check_string = "key=value" of every received field but hash, sorted, joined by "\n".
// Returns the user, or throws an Error naming the failed check.
export async function verifyTelegramLogin(data, botToken, now = Date.now()) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('malformed');
  const entries = Object.entries(data);
  if (entries.some(([key, value]) => !LOGIN_FIELDS.has(key) || !['string', 'number'].includes(typeof value) || String(value).length > 512)) {
    throw new Error('malformed');
  }
  if (typeof data.hash !== 'string' || !/^[0-9a-f]{64}$/.test(data.hash)) throw new Error('malformed hash');
  if (!/^[1-9]\d{0,19}$/.test(String(data.id ?? ''))) throw new Error('malformed id');
  const authDate = Number(data.auth_date);
  if (!Number.isInteger(authDate)) throw new Error('malformed date');
  const age = now / 1000 - authDate;
  if (age > LOGIN_MAX_AGE_SECONDS || age < -300) throw new Error('expired');

  const checkString = entries
    .filter(([key]) => key !== 'hash')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  const secret = await crypto.subtle.digest('SHA-256', encoder.encode(botToken));
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = Buffer.from(await crypto.subtle.sign('HMAC', key, encoder.encode(checkString))).toString('hex');
  if (!timingSafeEqual(expected, data.hash)) throw new Error('bad signature');

  return {
    id: String(data.id),
    hash: data.hash,
    username: typeof data.username === 'string' ? data.username : null,
    firstName: typeof data.first_name === 'string' ? data.first_name : '',
    lastName: typeof data.last_name === 'string' ? data.last_name : '',
  };
}

export async function telegramLogin(request, env) {
  const input = await readUserJson(request, env, { scope: 'telegram', retryHint: 'Повторите попытку.' });
  if (input instanceof Response) return input;
  const { authorization, body } = input;
  if (!telegramConfigured(env)) return telegramNotConfigured();
  if (!gatewayConfigured(env)) return gatewayNotConfigured();

  let user;
  try {
    user = await verifyTelegramLogin(body?.auth, env.TELEGRAM_BOT_TOKEN);
  } catch (error) {
    return json({ code: 'INVALID_TELEGRAM_LOGIN', message: `Telegram не подтвердил вход: ${error.message}` }, 403);
  }

  // The label is shown only to the profile's owner. The nickname is never taken
  // from Telegram (audit2 M4): a new profile is «Игрок-XXXX» until the player picks one.
  const label = user.username ? `@${user.username}` : (cleanNickname(`${user.firstName} ${user.lastName}`) ?? null);
  let result;
  try {
    result = await callRpc(env, 'sign_in_telegram', {
      p_telegram_id: user.id,
      p_label: label,
      p_link: body?.link === true,
      p_auth_hash: user.hash,
    }, authorization);
  } catch (error) {
    logDependencyFailure('supabase.sign_in_telegram', error, [authorization, env.SAND_WORKER_SECRET, env.TELEGRAM_BOT_TOKEN]);
    return upstreamUnavailable('Вход не завершён. Повторите попытку.');
  }
  if (result.ok) return json(result.body);
  const refusal = rpcRefusal(result);
  if (refusal) return refusal;
  logDependencyFailure('supabase.sign_in_telegram', new Error(`HTTP ${result.status}`), [authorization, env.SAND_WORKER_SECRET]);
  return upstreamUnavailable('Вход не завершён. Повторите попытку.');
}
