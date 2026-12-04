import {
  PACKS, UUID_RE, callRpc, formatTon, gatewayConfigured, grainPrice, grainsWord, json, logDependencyFailure, readBodyText,
  readUserJson, rpcRefusal, upstreamUnavailable,
} from './shared.js';
import { telegramConfigured, timingSafeEqual } from './telegram.js';

// Top-ups paid with Telegram Stars (migrations 015, 027). The player pays stars
// in Telegram; the balance gets TON at STAR_PRICE_NANOTON per star (the owner's
// rate: a star = a grain = 0.008 TON; the database checks it against
// settings.star_price_nanoton). One balance: stars never buy grains directly,
// they top up the TON balance. Off — 503 STARS_NOT_CONFIGURED — unless
// TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, STAR_PRICE_NANOTON and
// GRAIN_PRICE_NANOTON are all set.
const TELEGRAM_API = 'https://api.telegram.org';
const MAX_STARS = 100000;
// A star costs Telegram buyers ~0.013–0.02 USD; 0.1 TON per star is already far above that.
// A larger STAR_PRICE_NANOTON is a typo (audit2 L4) and leaves Stars off (the database refuses it too).
const MAX_STAR_PRICE_NANOTON = 100000000n;

const starsNotConfigured = () => json({ code: 'STARS_NOT_CONFIGURED', message: 'Оплата звёздами пока не подключена.' }, 503);

// The webhook can be read (bot token, its secret, the gateway): enough to credit
// stars Telegram already took, even when new Stars top-ups are switched off.
const webhookConfigured = (env) => telegramConfigured(env) && gatewayConfigured(env) &&
  typeof env.TELEGRAM_WEBHOOK_SECRET === 'string' && /^[A-Za-z0-9_-]{16,256}$/.test(env.TELEGRAM_WEBHOOK_SECRET);

// { rate, price, amounts, minStars } or null (new Stars top-ups off).
// The packs are the shop's grain packs (10 / 50 / 100): the stars whose TON
// buys that many grains — at a star = a grain, exactly 10 / 50 / 100 stars.
// The smallest pack is the minimum (the 0.5 TON minimum is for wallet transfers).
export function starsConfig(env) {
  if (!webhookConfigured(env)) return null;
  if (!/^[1-9]\d{0,11}$/.test(String(env.STAR_PRICE_NANOTON ?? ''))) return null;
  const rate = BigInt(env.STAR_PRICE_NANOTON);
  if (rate > MAX_STAR_PRICE_NANOTON) return null;
  const price = grainPrice(env);
  if (!price) return null;
  const amounts = [...new Set(PACKS.map((grains) => (BigInt(grains) * price + rate - 1n) / rate))]
    .filter((stars) => stars <= BigInt(MAX_STARS))
    .map(Number)
    .sort((a, b) => a - b);
  return amounts.length ? { rate, price, amounts, minStars: amounts[0] } : null;
}

// What the top-up dialog offers.
export function starsOptions(env) {
  const config = starsConfig(env);
  if (!config) return null;
  return { star_price_nanoton: config.rate.toString(), min_stars: config.minStars, amounts: config.amounts };
}

// «0.08 TON на баланс (10 песчинок)» when the TON buys whole grains, else just the TON.
function creditText(credit, price) {
  const ton = `${formatTon(credit)} TON`;
  if (credit % price !== 0n) return ton;
  const grains = Number(credit / price);
  return `${ton} (${grains} ${grainsWord(grains)})`;
}

async function telegramApi(env, method, body) {
  const response = await fetch(`${TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true) throw new Error(`Telegram ${method} failed with HTTP ${response.status}`);
  return data.result;
}

// Player: a Stars invoice for `stars`.
export async function starsInvoice(request, env) {
  const input = await readUserJson(request, env, { scope: 'topup', retryHint: 'Повторите попытку.' });
  if (input instanceof Response) return input;
  const { authorization, body } = input;
  const config = starsConfig(env);
  if (!config) return starsNotConfigured();

  const stars = body?.stars;
  if (!Number.isInteger(stars) || stars < config.minStars || stars > MAX_STARS) {
    return json({ code: 'INVALID_AMOUNT', message: `Звёзд — от ${config.minStars} до ${MAX_STARS}.` }, 400);
  }
  const credit = BigInt(stars) * config.rate;
  const paymentId = crypto.randomUUID();
  const sensitive = [authorization, env.SAND_WORKER_SECRET, env.TELEGRAM_BOT_TOKEN];

  let created;
  try {
    created = await callRpc(env, 'create_topup', {
      p_payment_id: paymentId,
      p_provider: 'stars',
      p_amount: stars,
      p_credit_nanoton: credit.toString(),
    }, authorization);
  } catch (error) {
    logDependencyFailure('supabase.create_topup', error, sensitive);
    return upstreamUnavailable('Счёт не создан. Повторите попытку.');
  }
  if (!created.ok) {
    const refusal = rpcRefusal(created);
    if (refusal) return refusal;
    logDependencyFailure('supabase.create_topup', new Error(`HTTP ${created.status}`), sensitive);
    return upstreamUnavailable('Счёт не создан. Повторите попытку.');
  }

  let invoiceUrl;
  try {
    // Stars invoices: currency XTR, one price line, no provider token.
    invoiceUrl = await telegramApi(env, 'createInvoiceLink', {
      title: 'Пополнение баланса',
      description: `${creditText(credit, config.price)} на баланс профиля в Бурмалде`,
      payload: paymentId,
      currency: 'XTR',
      prices: [{ label: `${formatTon(credit)} TON`, amount: stars }],
    });
  } catch (error) {
    logDependencyFailure('telegram.createInvoiceLink', error, sensitive);
    return upstreamUnavailable('Telegram не выдал счёт. Повторите попытку.');
  }
  if (typeof invoiceUrl !== 'string' || !/^https:\/\/t\.me\//.test(invoiceUrl)) {
    logDependencyFailure('telegram.createInvoiceLink', new Error('unexpected invoice link'), sensitive);
    return upstreamUnavailable('Telegram не выдал счёт. Повторите попытку.');
  }

  return json({ payment_id: paymentId, provider: 'stars', stars, credit_nanoton: credit.toString(), invoice_url: invoiceUrl }, 201);
}

// Telegram → Worker. Only requests carrying the secret given to setWebhook are read.
export async function telegramWebhook(request, env) {
  if (request.method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, 405);
  if (!webhookConfigured(env)) return starsNotConfigured();
  if (!timingSafeEqual(request.headers.get('x-telegram-bot-api-secret-token') ?? '', env.TELEGRAM_WEBHOOK_SECRET)) {
    return json({ code: 'FORBIDDEN', message: 'Secret token required' }, 403);
  }

  let update;
  try {
    update = JSON.parse(await readBodyText(request, 65536) ?? '');
  } catch {
    return json({ code: 'INVALID_BODY', message: 'Invalid update' }, 400);
  }
  const sensitive = [env.SAND_WORKER_SECRET, env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_WEBHOOK_SECRET];

  // Before the stars are taken: is this still a payment we wait for, at this price?
  const query = update?.pre_checkout_query;
  if (query && typeof query === 'object') {
    let ok = false;
    // Stars switched off (no rate): no new payment is taken (audit2 L5).
    if (starsConfig(env) && query.currency === 'XTR' && UUID_RE.test(String(query.invoice_payload)) && Number.isInteger(query.total_amount)) {
      try {
        const result = await callRpc(env, 'check_stars_payment', { p_payment_id: query.invoice_payload, p_stars: query.total_amount });
        ok = result.ok && result.body?.ok === true;
      } catch (error) {
        logDependencyFailure('supabase.check_stars_payment', error, sensitive);
      }
    }
    // The answer rides on the webhook reply itself: no extra request to Telegram.
    return json({
      method: 'answerPreCheckoutQuery',
      pre_checkout_query_id: String(query.id ?? ''),
      ok,
      ...(ok ? {} : { error_message: 'Счёт устарел. Создайте новый в профиле игры.' }),
    });
  }

  // The stars were taken: credit the balance (idempotent by payment and charge id).
  const payment = update?.message?.successful_payment;
  if (payment && typeof payment === 'object') {
    if (payment.currency !== 'XTR' || !UUID_RE.test(String(payment.invoice_payload))
        || !Number.isInteger(payment.total_amount) || typeof payment.telegram_payment_charge_id !== 'string') {
      console.error('[sand-jar stars] unexpected successful_payment; check by hand', { payload: String(payment.invoice_payload ?? '') });
      return json({ ok: true });
    }
    let result;
    try {
      result = await callRpc(env, 'confirm_stars_payment', {
        p_payment_id: payment.invoice_payload,
        p_charge_id: payment.telegram_payment_charge_id,
        p_stars: payment.total_amount,
      });
    } catch (error) {
      logDependencyFailure('supabase.confirm_stars_payment', error, sensitive);
      return json({ code: 'UPSTREAM_UNAVAILABLE', message: 'Retry later' }, 502); // Telegram retries the update
    }
    if (!result.ok) {
      logDependencyFailure('supabase.confirm_stars_payment', new Error(`HTTP ${result.status}`), sensitive);
      return json({ code: 'UPSTREAM_UNAVAILABLE', message: 'Retry later' }, 502);
    }
    if (result.body?.applied !== true && result.body?.replayed !== true) {
      console.error('[sand-jar stars] paid stars not credited; check by hand', {
        payment_id: payment.invoice_payload, charge_id: payment.telegram_payment_charge_id, result: result.body,
      });
    }
    return json({ ok: true });
  }

  return json({ ok: true }); // other updates are not used
}
