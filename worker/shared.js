export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  },
});

export const edgeUnavailable = (retryHint = 'Повторите бросок.') => json({
  code: 'EDGE_UNAVAILABLE',
  message: `Сервис временно недоступен. ${retryHint}`,
}, 503);

const redactText = (value, sensitive = []) => {
  let text = String(value ?? '').replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  for (const item of sensitive) {
    if (typeof item === 'string' && item) text = text.split(item).join('[REDACTED]');
  }
  return text;
};

export function logDependencyFailure(operation, error, sensitive = []) {
  const original = error instanceof Error ? error : new Error(String(error));
  console.error('[sand-jar dependency failure]', {
    operation,
    error: {
      name: redactText(original.name, sensitive),
      message: redactText(original.message, sensitive),
      stack: redactText(original.stack || '', sensitive),
    },
  });
}

export async function readBodyText(request, limit = 4096) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new RangeError('Body too large');
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  } finally {
    reader.releaseLock();
  }
}

export async function readBody(request, limit = 4096) {
  const text = await readBodyText(request, limit);
  return text === null ? null : JSON.parse(text);
}

// Shared ingress checks for state-changing calls made by a signed-in browser:
// edge rate limit, Bearer token, same origin, JSON body. Returns a Response on
// rejection, otherwise the caller's authorization header and parsed body.
export async function readUserJson(request, env, { scope, retryHint, limit = 4096 }) {
  if (request.method !== 'POST') {
    return json({ code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, 405);
  }

  // Lightweight ingress protection only. No external verification participates
  // in the latency-sensitive throw path.
  if (typeof env.THROW_RATE_LIMITER?.limit !== 'function') return edgeUnavailable(retryHint);

  const ip = request.headers.get('cf-connecting-ip');
  try {
    const { success } = await env.THROW_RATE_LIMITER.limit({ key: `${scope}:${ip || 'unknown'}` });
    if (!success) {
      return json({
        code: 'RATE_LIMITED',
        message: 'Слишком много запросов с этой сети. Подождите минуту.',
        retry_after_seconds: 60,
      }, 429, { 'retry-after': '60' });
    }
  } catch (error) {
    logDependencyFailure('rate_limiter.limit', error);
    return edgeUnavailable(retryHint);
  }

  const authorization = request.headers.get('authorization') || '';
  if (!/^Bearer\s+\S+$/i.test(authorization)) {
    return json({ code: 'AUTH_REQUIRED', message: 'Authorization required' }, 401);
  }

  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) {
    return json({ code: 'ORIGIN_REJECTED', message: 'Same-origin request required' }, 403);
  }

  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
    return json({ code: 'INVALID_CONTENT_TYPE', message: 'JSON required' }, 415);
  }

  try {
    return { authorization, body: await readBody(request, limit) };
  } catch (error) {
    return error instanceof RangeError
      ? json({ code: 'BODY_TOO_LARGE', message: 'Body too large' }, 413)
      : json({ code: 'INVALID_JSON', message: 'Invalid JSON body' }, 400);
  }
}

export const gatewayConfigured = (env) => (
  typeof env.SAND_WORKER_SECRET === 'string' && env.SAND_WORKER_SECRET.length >= 32
);

// nanoTON (bigint) -> "0.5"
export const formatTon = (nano) => {
  const text = nano.toString().padStart(10, '0');
  return `${text.slice(0, -9)}.${text.slice(-9)}`.replace(/\.?0+$/, '');
};

// micro-USDT (bigint) -> "4.5" (USDT top-ups and the game wallet's USDT, 6 decimals).
export const formatUsdt = (micro) => {
  const text = micro.toString().padStart(7, '0');
  return `${text.slice(0, -6)}.${text.slice(-6)}`.replace(/\.?0+$/, '');
};

const positiveBigInt = (value, max = 10n ** 13n) => {
  if (!/^[1-9]\d{0,17}$/.test(String(value ?? ''))) return null;
  const number = BigInt(value);
  return number <= max ? number : null;
};

const setting = (value, fallback, max) => (value === undefined || value === '' ? fallback : positiveBigInt(value, max));

// The grain packs the shop sells, and the Stars packs the top-up offers (in grains).
export const PACKS = [10, 50, 100];

// «песчинка / песчинки / песчинок» for a count.
export const grainsWord = (count) => {
  const n10 = count % 10, n100 = count % 100;
  return n10 === 1 && n100 !== 11 ? 'песчинка' : n10 >= 2 && n10 <= 4 && (n100 < 10 || n100 >= 20) ? 'песчинки' : 'песчинок';
};

// Price of one grain in nanoTON (GRAIN_PRICE_NANOTON, what the page shows; the
// database charges its own, sand_private.settings.grain_price_nanoton, migration 027), or null.
export const grainPrice = (env) => positiveBigInt(env.GRAIN_PRICE_NANOTON, 10n ** 10n);

// Smallest top-up, nanoTON: 0.5 TON unless TOPUP_MIN_NANOTON says otherwise. A USDT
// top-up must be worth it at the rate. The database checks its own (027).
export const topupMinimum = (env) => setting(env.TOPUP_MIN_NANOTON, 500000000n);

// Largest TON top-up: 10 000 TON; largest USDT top-up: 100 000 USDT.
export const TON_TOPUP_MAX_NANOTON = 10n ** 13n;
export const USDT_TOPUP_MAX_MICRO = 10n ** 11n;

// Smallest withdrawal: 0.1 TON unless WITHDRAW_MIN_NANOTON says otherwise; null when broken.
export const withdrawMinimum = (env) => setting(env.WITHDRAW_MIN_NANOTON, 100000000n);

// A TON/USD rate ("1.34", USD per TON, up to 12 decimals) -> millionths (bigint), or null.
export const rateMillionths = (rate) => (/^\d{1,3}(\.\d{1,12})?$/.test(String(rate ?? ''))
  ? BigInt(Math.round(Number(rate) * 1e6)) || null : null);

// micro-USDT -> nanoTON at a rate (USD per TON), rounded down — as the database credits it.
export const usdtToNano = (micro, rate) => {
  const r = rateMillionths(rate);
  return r ? (micro * 1000000000n) / r : null;
};

// nanoTON -> the micro-USDT worth at least that much at a rate (rounded up).
export const nanoToUsdtCeil = (nano, rate) => {
  const r = rateMillionths(rate);
  return r ? (nano * r + 999999999n) / 1000000000n : null;
};

// The game wallet that receives TON and USDT, or null when payments are off.
export function tonWallet(env) {
  if (!gatewayConfigured(env)) return null;
  if (typeof env.TON_WALLET_ADDRESS !== 'string' || !/^[A-Za-z0-9_-]{48}$/.test(env.TON_WALLET_ADDRESS)) return null;
  if (!grainPrice(env)) return null;
  return env.TON_WALLET_ADDRESS;
}

// Calls a Supabase RPC with the gateway secret, as the player (authorization)
// or, without it, as the Worker itself. Throws only on transport failure.
export async function callRpc(env, name, args, authorization = null) {
  const response = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: {
      ...(authorization ? { authorization } : {}),
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ ...args, p_gateway_secret: env.SAND_WORKER_SECRET }),
    signal: AbortSignal.timeout(8000),
  });
  let body = null;
  try { body = await response.json(); } catch { /* empty or not JSON */ }
  return { ok: response.ok, status: response.status, body };
}

// What players see for the database's refusals (the RPCs put a code in HINT).
const REFUSALS = {
  AUTH_REQUIRED: 'Сессия не готова. Обновите страницу.',
  SIGN_IN_REQUIRED: 'Войдите в профиль.',
  INSUFFICIENT_BALANCE: 'Не хватает денег на балансе.',
  IDENTITY_TAKEN: 'Этот способ входа уже привязан к другому профилю.',
  PROVIDER_ALREADY_LINKED: 'К профилю уже привязан другой вход этого типа.',
  TOO_MANY_PAYMENTS: 'Слишком много неоплаченных пополнений. Попробуйте через час.',
  REQUEST_ID_REUSED: 'Повторите покупку.',
  INVALID_NICKNAME: 'Ник: от 2 до 20 букв, цифр, пробелов, «_», «-» или «.».',
  REAUTH_REQUIRED: 'Чтобы привязать новый способ входа, войдите заново: выйдите из профиля и войдите снова — после входа на привязку есть 10 минут.',
  LAST_SIGN_IN_METHOD: 'Это единственный способ входа — его нельзя отвязать.',
  OWN_SIGN_IN_METHOD: 'Через этот способ вы вошли на этом устройстве — его отсюда не отвязать.',
  OLDER_SIGN_IN_METHOD: 'Этот способ привязан раньше того, которым вы вошли. Отвязать его можно, только войдя через него или через более ранний способ.',
  NOT_LINKED: 'Этот способ входа не привязан.',
  TELEGRAM_LOGIN_REUSED: 'Эти данные Telegram уже использованы. Войдите через Telegram ещё раз.',
  INVALID_TELEGRAM_LOGIN: 'Telegram не подтвердил вход. Войдите ещё раз.',
  WALLET_REQUIRED: 'Сначала привяжите TON-кошелёк — выводим только на него.',
  NOTHING_TO_SWAP: 'Для этой выплаты обменивать нечего.',
  SWAP_PENDING: 'Обмен уже отправлен — ждём блокчейн (до 15 минут).',
  NOT_WITHDRAWABLE: 'Вывести можно только выигрыш.',
  AMOUNT_TOO_SMALL: 'Сумма меньше минимума для вывода.',
  WITHDRAWAL_DECIDED: 'Эта заявка уже обработана.',
  WITHDRAWAL_NOT_FOUND: 'Заявка не найдена.',
  INVALID_TX_HASH: 'Хэш транзакции: только латинские буквы, цифры и + / = _ -.',
};

// A refusal the database explained -> the same code for the browser; anything
// else (null) is an upstream failure for the caller to log and report.
export function rpcRefusal(result) {
  const code = result.body?.hint;
  if (typeof code !== 'string' || !/^[A-Z][A-Z_]{2,39}$/.test(code)) return null;
  const status = result.status >= 400 && result.status < 500 ? result.status : 400;
  return json({ code, message: REFUSALS[code] ?? code }, status);
}

export const upstreamUnavailable = (message = 'Сервис временно недоступен. Повторите попытку.') => json({ code: 'UPSTREAM_UNAVAILABLE', message }, 502);
export const paymentsNotConfigured = () => json({ code: 'PAYMENTS_NOT_CONFIGURED', message: 'Оплата пока не настроена.' }, 503);
export const gatewayNotConfigured = () => json({ code: 'GATEWAY_NOT_CONFIGURED', message: 'Worker gateway is not configured' }, 503);

// "Letters" that draw nothing (Hangul fillers) or one glyph as wide as 3–4
// letters (Arabic ligatures U+FDF0–U+FDFF, cuneiform, hieroglyphs) — audit2 M5.
export const NICKNAME_BLOCKED = /[\u115F\u1160\u3164\uFFA0\uFDF0-\uFDFF]|\p{Script=Cuneiform}|\p{Script=Egyptian_Hieroglyphs}/u;
// What the feed writes itself: «Ваша песчинка» on the player's own rows, «Я» in their avatar.
export const NICKNAME_RESERVED = new Set(['ваша песчинка', 'я', 'вы']);

// 2–20 letters (any alphabet), digits, spaces, "_", "-" or "."; at least one
// letter or digit; spaces trimmed and collapsed. Everything else — markup,
// quotes, control and invisible characters, emoji — is refused, not cleaned;
// so are invisible or very wide letters and the feed's own words.
// Same rule in site/profile.js.
export function cleanNickname(value) {
  if (typeof value !== 'string' || value.length > 200) return null;
  const nick = value.normalize('NFC').trim().replace(/\s+/g, ' ');
  const length = Array.from(nick).length;
  if (length < 2 || length > 20 || !/^[\p{L}\p{N} _.-]+$/u.test(nick) || !/[\p{L}\p{N}]/u.test(nick)) return null;
  if (NICKNAME_BLOCKED.test(nick) || NICKNAME_RESERVED.has(nick.toLowerCase())) return null;
  return nick;
}
