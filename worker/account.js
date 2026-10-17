import { beginCell } from '@ton/core';
import {
  PACKS, UUID_RE, callRpc, formatTon, gatewayConfigured, gatewayNotConfigured, grainPrice, json, logDependencyFailure,
  paymentsNotConfigured, readUserJson, rpcRefusal, tonWallet, topupMinimum, upstreamUnavailable, cleanNickname,
} from './shared.js';
import { telegramBotId } from './telegram.js';
import { starsOptions } from './stars.js';
import { testCoinsOn } from './test-coins.js';

export { cleanNickname, PACKS };

// Player profile: one TON balance per account (migration 011). Grains are
// bought from the balance; the balance is topped up by a TON transfer to the
// game wallet (settled by the scheduled wallet scan in payments.js).
const TOPUP_TON_OPTIONS = [500000000n, 1000000000n, 5000000000n];
const TOPUP_MAX_NANOTON = 10n ** 13n; // 10 000 TON

const readAccountRequest = (request, env, scope = 'account') => readUserJson(request, env, { scope, retryHint: 'Повторите попытку.' });

// Runs an RPC for the player and turns the outcome into the API answer.
async function playerRpc(env, authorization, name, args, { status = 200, failure = 'Не получилось. Повторите попытку.' } = {}) {
  let result;
  try {
    result = await callRpc(env, name, args, authorization);
  } catch (error) {
    logDependencyFailure(`supabase.${name}`, error, [authorization, env.SAND_WORKER_SECRET]);
    return upstreamUnavailable(failure);
  }
  if (result.ok) return json(result.body, status);
  const refusal = rpcRefusal(result);
  if (refusal) return refusal;
  logDependencyFailure(`supabase.${name}`, new Error(`HTTP ${result.status}`), [authorization, env.SAND_WORKER_SECRET]);
  return upstreamUnavailable(failure);
}

// Amounts a top-up dialog offers: the minimum, 1 and 5 TON.
function topupOptions(min) {
  const options = new Set([min, ...TOPUP_TON_OPTIONS.filter((amount) => amount > min)]);
  return [...options].sort((a, b) => (a < b ? -1 : 1)).slice(0, 3);
}

// Public, no session: prices and which sign-in and top-up methods are on.
export function accountConfig(request, env) {
  if (request.method !== 'GET') return json({ code: 'METHOD_NOT_ALLOWED', message: 'GET required' }, 405);
  const price = grainPrice(env);
  const min = topupMinimum(env);
  const tonOn = Boolean(tonWallet(env) && min);
  return json({
    grain_price_nanoton: price ? price.toString() : null,
    packs: PACKS,
    topup: {
      ton: tonOn ? {
        min_nanoton: min.toString(), max_nanoton: TOPUP_MAX_NANOTON.toString(), amounts_nanoton: topupOptions(min).map(String),
      } : null,
      stars: starsOptions(env),
    },
    login: {
      ton: gatewayConfigured(env),
      telegram: telegramBotId(env) && gatewayConfigured(env) ? { bot_id: telegramBotId(env) } : null,
    },
    // «+1 TON (тест)» in the profile: TEST_COINS = "on" on a *.workers.dev host only (021).
    test_coins: testCoinsOn(request, env) && gatewayConfigured(env),
  }, 200, { 'cache-control': 'public, max-age=300' });
}

// body.google === true: the page is back from Google; only then may a Google
// session sign in to its profile (audit2 L2).
export async function profileGet(request, env) {
  const input = await readAccountRequest(request, env);
  if (input instanceof Response) return input;
  if (!gatewayConfigured(env)) return gatewayNotConfigured();
  return playerRpc(env, input.authorization, 'get_profile', input.body?.google === true ? { p_google_sign_in: true } : {});
}

const PROVIDERS = new Set(['ton', 'telegram', 'google']);

// Removes one sign-in method from the profile (never the last one; see migration 017).
export async function profileUnlink(request, env) {
  const input = await readAccountRequest(request, env);
  if (input instanceof Response) return input;
  const provider = input.body?.provider;
  if (!PROVIDERS.has(provider)) return json({ code: 'INVALID_PROVIDER', message: 'Unknown sign-in method' }, 400);
  if (!gatewayConfigured(env)) return gatewayNotConfigured();
  return playerRpc(env, input.authorization, 'unlink_identity', { p_provider: provider }, { failure: 'Не отвязалось. Повторите попытку.' });
}

// «Выйти на всех устройствах»: every other session of the profile leaves it.
export async function profileSignOutOthers(request, env) {
  const input = await readAccountRequest(request, env);
  if (input instanceof Response) return input;
  if (!gatewayConfigured(env)) return gatewayNotConfigured();
  return playerRpc(env, input.authorization, 'sign_out_other_sessions', {}, { failure: 'Не получилось. Повторите попытку.' });
}

export async function profileSignOut(request, env) {
  const input = await readAccountRequest(request, env);
  if (input instanceof Response) return input;
  if (!gatewayConfigured(env)) return gatewayNotConfigured();
  return playerRpc(env, input.authorization, 'sign_out_profile', {});
}

export async function profileNickname(request, env) {
  const input = await readAccountRequest(request, env);
  if (input instanceof Response) return input;
  const nickname = cleanNickname(input.body?.nickname);
  if (!nickname) {
    return json({ code: 'INVALID_NICKNAME', message: 'Ник: от 2 до 20 букв, цифр, пробелов, «_», «-» или «.».' }, 400);
  }
  if (!gatewayConfigured(env)) return gatewayNotConfigured();
  return playerRpc(env, input.authorization, 'set_nickname', { p_nickname: nickname }, { failure: 'Ник не сохранён. Повторите попытку.' });
}

export async function buyGrains(request, env) {
  const input = await readAccountRequest(request, env, 'buy');
  if (input instanceof Response) return input;
  const { authorization, body } = input;

  const requestId = body?.request_id;
  if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) {
    return json({ code: 'INVALID_REQUEST_ID', message: 'Valid request_id required' }, 400);
  }
  if (!PACKS.includes(body?.grains)) {
    return json({ code: 'INVALID_GRAINS', message: `grains must be one of ${PACKS.join(', ')}` }, 400);
  }
  const price = grainPrice(env);
  if (!gatewayConfigured(env) || !price) return paymentsNotConfigured();

  // The price is the database's own (migration 018); GRAIN_PRICE_NANOTON is what the page shows.
  let result;
  try {
    result = await callRpc(env, 'buy_grains', {
      p_request_id: requestId.toLowerCase(),
      p_grains: body.grains,
    }, authorization);
  } catch (error) {
    logDependencyFailure('supabase.buy_grains', error, [authorization, env.SAND_WORKER_SECRET]);
    // The purchase may have gone through: the same request_id is safe to repeat.
    return upstreamUnavailable('Покупка не подтверждена. Повторите — второй раз не спишется.');
  }
  if (result.ok) return json(result.body);

  // Not enough TON: the numbers let the page say how much is missing.
  if (result.body?.hint === 'INSUFFICIENT_TON') {
    let numbers = {};
    try { numbers = JSON.parse(result.body.details ?? '{}'); } catch { /* numbers stay unknown */ }
    return json({
      code: 'INSUFFICIENT_TON',
      message: 'Не хватает TON на балансе.',
      ton_balance: /^\d+$/.test(numbers.ton_balance ?? '') ? numbers.ton_balance : null,
      cost_nanoton: /^\d{1,20}$/.test(numbers.cost_nanoton ?? '') ? numbers.cost_nanoton : (price * BigInt(body.grains)).toString(),
    }, 402);
  }
  const refusal = rpcRefusal(result);
  if (refusal) return refusal;
  logDependencyFailure('supabase.buy_grains', new Error(`HTTP ${result.status}`), [authorization, env.SAND_WORKER_SECRET]);
  return upstreamUnavailable('Покупка не подтверждена. Повторите — второй раз не спишется.');
}

// Top-up by a TON transfer from the player's connected wallet (TON Connect).
// The player gives only the amount; the address and the comment (the payment
// id, as a ready message body) go straight into the wallet's confirmation, so
// nothing is copied or typed by hand. The wallet scan credits what arrives.
export async function topupTon(request, env) {
  const input = await readAccountRequest(request, env, 'topup');
  if (input instanceof Response) return input;
  const { authorization, body } = input;

  const address = tonWallet(env);
  const min = topupMinimum(env);
  if (!address || !min) return paymentsNotConfigured();

  const raw = body?.amount_nanoton;
  const amount = typeof raw === 'string' && /^[1-9]\d{0,17}$/.test(raw) ? BigInt(raw) : null;
  if (amount === null || amount < min || amount > TOPUP_MAX_NANOTON) {
    return json({
      code: 'INVALID_AMOUNT',
      message: `Пополнение — от ${formatTon(min)} до ${formatTon(TOPUP_MAX_NANOTON)} TON.`,
    }, 400);
  }

  const paymentId = crypto.randomUUID();
  const created = await playerRpc(env, authorization, 'create_topup', {
    p_payment_id: paymentId,
    p_provider: 'ton',
    p_amount: amount.toString(),
    p_credit_nanoton: null,
  }, { failure: 'Пополнение не создано. Повторите попытку.' });
  if (!created.ok) return created;

  // For TON Connect only: `payload` is the comment as a message body. No ton://
  // link and no comment to copy — there is no manual transfer (025).
  return json({
    payment_id: paymentId,
    provider: 'ton',
    address,
    amount_nanoton: amount.toString(),
    amount_ton: formatTon(amount),
    payload: beginCell().storeUint(0, 32).storeStringTail(paymentId).endCell().toBoc().toString('base64'),
  }, 201);
}
