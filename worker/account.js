import { Address, beginCell } from '@ton/core';
import {
  PACKS, TON_TOPUP_MAX_NANOTON, USDT_TOPUP_MAX_MICRO, UUID_RE, callRpc, formatTon, formatUsdt, gatewayConfigured, gatewayNotConfigured,
  grainPrice, json, logDependencyFailure, nanoToUsdtCeil, paymentsNotConfigured, rateMillionths, readUserJson, rpcRefusal, tonWallet,
  topupMinimum, upstreamUnavailable, usdtToNano, cleanNickname, withdrawMinimum,
} from './shared.js';
import { TRANSFER_GAS_NANOTON, USDT_MASTER, jettonTransferBody, rawOf, usdtHolding, usdtWalletOf } from './jetton.js';
import { currentTonUsdRate } from './rates.js';
import { telegramBotId } from './telegram.js';
import { starsOptions } from './stars.js';
import { testCoinsOn } from './test-coins.js';

export { cleanNickname, PACKS };

// Player profile: one balance per account, in TON (nanoTON; again since
// migration 027). Grains are bought from the balance; the balance is topped up
// by TON — or USDT on the TON network, credited as TON at the last known
// TON/USD rate — sent to the game wallet from the player's connected wallet,
// settled by the wallet scan in payments.js.
const TOPUP_TON_OPTIONS = [500000000n, 1000000000n, 5000000000n];
const TOPUP_USDT_OPTIONS = [1000000n, 5000000n, 10000000n];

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

// Amounts a top-up dialog offers: the quick buttons at or above the minimum.
function topupOptions(min, options) {
  const set = new Set([...options.filter((amount) => amount >= min)]);
  if (!set.size) set.add(min);
  return [...set].sort((a, b) => (a < b ? -1 : 1)).slice(0, 3);
}

// The database's money settings (027): fee, minimums, the last known TON/USD rate.
async function moneySettings(env) {
  if (!gatewayConfigured(env)) return null;
  try {
    const settings = await callRpc(env, 'get_money_settings', {});
    return settings.ok && settings.body && typeof settings.body === 'object' ? settings.body : null;
  } catch (error) {
    logDependencyFailure('supabase.get_money_settings', error, [env.SAND_WORKER_SECRET]);
    return null;
  }
}
const units = (value) => (/^\d{1,20}$/.test(String(value ?? '')) ? String(value) : null);

// Public, no session: prices and which sign-in and top-up methods are on.
// Money is TON (nanoTON strings); USDT top-ups are credited as TON at the rate.
export async function accountConfig(request, env) {
  if (request.method !== 'GET') return json({ code: 'METHOD_NOT_ALLOWED', message: 'GET required' }, 405);
  const price = grainPrice(env);
  const min = topupMinimum(env);
  const on = Boolean(tonWallet(env) && min);
  const settings = await moneySettings(env);
  const rate = rateMillionths(settings?.ton_usd_rate) ? String(settings.ton_usd_rate) : null;
  const withdrawMin = withdrawMinimum(env);
  const usdtMin = on && rate ? nanoToUsdtCeil(min, rate) : null;
  return json({
    currency: 'TON',
    grain_price_nanoton: price ? price.toString() : null,
    packs: PACKS,
    // A withdrawal: at least min_nanoton; the player receives the amount minus fee_nanoton (the network fee).
    withdraw: withdrawMin ? {
      min_nanoton: units(settings?.withdraw_min_nanoton) ?? withdrawMin.toString(),
      fee_nanoton: units(settings?.withdraw_fee_nanoton),
    } : null,
    topup: {
      ton: on ? {
        min_nanoton: min.toString(), max_nanoton: TON_TOPUP_MAX_NANOTON.toString(),
        amounts_nanoton: topupOptions(min, TOPUP_TON_OPTIONS).map(String),
      } : null,
      // USDT (TON network): credited as TON at the last known rate (USD per TON, shown as «≈»).
      usdt: usdtMin ? {
        rate, min_micro: usdtMin.toString(), max_micro: USDT_TOPUP_MAX_MICRO.toString(),
        amounts_micro: topupOptions(usdtMin, TOPUP_USDT_OPTIONS).map(String), gas_nanoton: TRANSFER_GAS_NANOTON.toString(),
      } : null,
      stars: starsOptions(env),
    },
    login: {
      ton: gatewayConfigured(env),
      telegram: telegramBotId(env) && gatewayConfigured(env) ? { bot_id: telegramBotId(env) } : null,
    },
    // «+1 TON (тест)» in the profile: TEST_COINS = "on" on a *.workers.dev host only (021).
    test_coins: testCoinsOn(request, env) && gatewayConfigured(env),
  }, 200, { 'cache-control': 'public, max-age=60' });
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

  // The price is the database's own (migrations 018, 027); GRAIN_PRICE_NANOTON is what the page shows.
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

  // Not enough money: the numbers let the page say how much is missing.
  if (result.body?.hint === 'INSUFFICIENT_BALANCE') {
    let numbers = {};
    try { numbers = JSON.parse(result.body.details ?? '{}'); } catch { /* numbers stay unknown */ }
    return json({
      code: 'INSUFFICIENT_BALANCE',
      message: 'Не хватает денег на балансе.',
      ton_balance: /^\d+$/.test(numbers.ton_balance ?? '') ? numbers.ton_balance : null,
      cost_nanoton: /^\d{1,20}$/.test(numbers.cost_nanoton ?? '') ? numbers.cost_nanoton : (price * BigInt(body.grains)).toString(),
    }, 402);
  }
  const refusal = rpcRefusal(result);
  if (refusal) return refusal;
  logDependencyFailure('supabase.buy_grains', new Error(`HTTP ${result.status}`), [authorization, env.SAND_WORKER_SECRET]);
  return upstreamUnavailable('Покупка не подтверждена. Повторите — второй раз не спишется.');
}

const amountOf = (raw) => (typeof raw === 'string' && /^[1-9]\d{0,17}$/.test(raw) ? BigInt(raw) : null);

// The TON/USD rate in force (the database's last known reliable one), refreshed
// first when two sources agree now (026's machinery). null when unknown.
async function rateInForce(env, sensitive) {
  const fresh = await currentTonUsdRate().catch(() => null);
  try {
    const noted = await callRpc(env, 'update_ton_usd_rate', { p_rate: fresh?.rate ?? null, p_sources: fresh?.sources ?? null });
    if (noted.body?.refused === true) {
      console.error('[sand-jar rate] fresh TON/USD rate refused: more than 15 % from the last known one (younger than 6 h)', { offered: fresh?.rate, in_force: noted.body.rate });
    }
    return noted.ok && rateMillionths(noted.body?.rate) ? String(noted.body.rate) : null;
  } catch (error) {
    logDependencyFailure('supabase.update_ton_usd_rate', error, sensitive);
    return null;
  }
}

// Top-up from the player's connected wallet (TON Connect, 025–027). The player
// gives only the amount; everything else goes straight into the wallet's
// confirmation. The wallet scan credits what arrives, to the TON balance.
//   { currency: 'ton', amount_nanoton }: a plain TON transfer, credited 1:1.
//   { currency: 'usdt', amount_micro, from }: a USDT jetton transfer from the
//     connected wallet's USDT jetton wallet to the game wallet, the payment id
//     as the forward comment; credited as TON at the rate in force when it
//     arrives; refused here if it is worth less than the minimum now.
export async function topupTon(request, env) {
  const input = await readAccountRequest(request, env, 'topup');
  if (input instanceof Response) return input;
  const { authorization, body } = input;

  const address = tonWallet(env);
  const min = topupMinimum(env);
  if (!address || !min) return paymentsNotConfigured();
  const sensitive = [authorization, env.SAND_WORKER_SECRET, env.TONCENTER_API_KEY];

  if (body?.currency === 'usdt') {
    const amount = amountOf(body?.amount_micro);
    if (amount === null || amount > USDT_TOPUP_MAX_MICRO) {
      return json({ code: 'INVALID_AMOUNT', message: `Пополнение USDT — до ${formatUsdt(USDT_TOPUP_MAX_MICRO)} USDT.` }, 400);
    }
    const rate = await rateInForce(env, sensitive);
    if (!rate) return upstreamUnavailable('Курс TON сейчас не получить. Пополните в TON или повторите через минуту.');
    const worth = usdtToNano(amount, rate);
    if (worth < min) {
      return json({
        code: 'AMOUNT_TOO_SMALL',
        message: `Это ≈ ${formatTon(worth)} TON, а минимум — ${formatTon(min)} TON. Нужно от ${formatUsdt(nanoToUsdtCeil(min, rate))} USDT.`,
        rate,
      }, 400);
    }
    const from = rawOf(body?.from);
    if (!from) return json({ code: 'INVALID_WALLET', message: 'Кошелёк не подключён. Подключите его ещё раз.' }, 400);
    // Enough USDT on the wallet? Otherwise say so here, instead of a transfer
    // that the wallet's jetton wallet would refuse (and the TON fee lost).
    let jettonWallet = null;
    try {
      const holding = await usdtHolding(env, from);
      if (holding.balance < amount) {
        return json({
          code: 'USDT_NOT_ENOUGH',
          message: holding.balance > 0n
            ? `На подключённом кошельке ${formatUsdt(holding.balance)} USDT, а пополнение — на ${formatUsdt(amount)} USDT.`
            : 'На подключённом кошельке нет USDT (сеть TON). Пополните в TON.',
          balance_micro: holding.balance.toString(),
        }, 400);
      }
      jettonWallet = holding.address;
    } catch (error) {
      logDependencyFailure('toncenter.v3.jetton_wallets', error, sensitive);
    }
    if (!jettonWallet) {
      try {
        jettonWallet = await usdtWalletOf(env, from);
      } catch (error) {
        logDependencyFailure('toncenter.get_wallet_address', error, sensitive);
        return upstreamUnavailable('Сеть TON не ответила. Повторите попытку.');
      }
    }
    const paymentId = crypto.randomUUID();
    const created = await playerRpc(env, authorization, 'create_topup', {
      p_payment_id: paymentId, p_provider: 'usdt', p_amount: amount.toString(), p_credit_nanoton: null,
    }, { failure: 'Пополнение не создано. Повторите попытку.' });
    if (!created.ok) return created;
    return json({
      payment_id: paymentId,
      currency: 'usdt',
      amount_micro: amount.toString(),
      rate,
      worth_nanoton: worth.toString(),
      jetton_master: USDT_MASTER,
      // The one message the wallet sends: to the player's own USDT jetton wallet.
      message: {
        address: Address.parseRaw(jettonWallet).toString({ bounceable: true, urlSafe: true }),
        amount_nanoton: TRANSFER_GAS_NANOTON.toString(),
        payload: jettonTransferBody({ amount, destination: address, responseTo: from, comment: paymentId }),
      },
    }, 201);
  }

  const amount = amountOf(body?.amount_nanoton);
  if (amount === null || amount < min || amount > TON_TOPUP_MAX_NANOTON) {
    return json({
      code: 'INVALID_AMOUNT',
      message: `Пополнение — от ${formatTon(min)} до ${formatTon(TON_TOPUP_MAX_NANOTON)} TON.`,
    }, 400);
  }

  const paymentId = crypto.randomUUID();
  const created = await playerRpc(env, authorization, 'create_topup', {
    p_payment_id: paymentId, p_provider: 'ton', p_amount: amount.toString(), p_credit_nanoton: null,
  }, { failure: 'Пополнение не создано. Повторите попытку.' });
  if (!created.ok) return created;

  // For TON Connect only: `payload` is the comment as a message body (025).
  return json({
    payment_id: paymentId,
    currency: 'ton',
    message: {
      address,
      amount_nanoton: amount.toString(),
      payload: beginCell().storeUint(0, 32).storeStringTail(paymentId).endCell().toBoc().toString('base64'),
    },
  }, 201);
}
