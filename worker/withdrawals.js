import { Address } from '@ton/core';
import {
  UUID_RE, callRpc, formatTon, gatewayConfigured, gatewayNotConfigured, json, logDependencyFailure,
  readUserJson, rpcRefusal, upstreamUnavailable, withdrawMinimum,
} from './shared.js';

// Withdrawal requests (migrations 019, 027): only winnings, in TON (nanoTON),
// only to the profile's linked TON wallet, and only as a request — the owner
// confirms the TON transfer in /admin (worker/admin.js). Nothing here sends money.
const WITHDRAW_MAX_NANOTON = 10n ** 13n;

// Raw "0:<hex>" -> the user-friendly non-bounceable form wallets show (UQ…).
export function friendlyAddress(raw) {
  try {
    return Address.parseRaw(raw).toString({ bounceable: false, urlSafe: true });
  } catch {
    return null;
  }
}

// The database's answer with the wallets in the form players know.
function withFriendlyWallets(state) {
  if (!state || typeof state !== 'object') return state;
  return {
    ...state,
    wallet: typeof state.wallet === 'string' ? friendlyAddress(state.wallet) : null,
    items: Array.isArray(state.items)
      ? state.items.map((item) => ({ ...item, destination: friendlyAddress(item.destination) }))
      : [],
    ...(state.withdrawal ? { withdrawal: { ...state.withdrawal, destination: friendlyAddress(state.withdrawal.destination) } } : {}),
  };
}

const notConfigured = () => json({ code: 'WITHDRAW_NOT_CONFIGURED', message: 'Вывод пока не настроен.' }, 503);

// «Вывод» in the profile: how much may be withdrawn, the wallet, the requests.
export async function withdrawalsGet(request, env) {
  const input = await readUserJson(request, env, { scope: 'account', retryHint: 'Повторите попытку.' });
  if (input instanceof Response) return input;
  const min = withdrawMinimum(env);
  if (!min) return notConfigured();
  if (!gatewayConfigured(env)) return gatewayNotConfigured();
  let result;
  try {
    result = await callRpc(env, 'get_withdrawals', {}, input.authorization);
  } catch (error) {
    logDependencyFailure('supabase.get_withdrawals', error, [input.authorization, env.SAND_WORKER_SECRET]);
    return upstreamUnavailable();
  }
  if (result.ok) return json({ min_nanoton: min.toString(), ...withFriendlyWallets(result.body) });
  const refusal = rpcRefusal(result);
  if (refusal) return refusal;
  logDependencyFailure('supabase.get_withdrawals', new Error(`HTTP ${result.status}`), [input.authorization, env.SAND_WORKER_SECRET]);
  return upstreamUnavailable();
}

// «Вывести»: { request_id, amount_nanoton }. The amount leaves the balance at
// once; a repeated request_id is the same request (never taken twice).
export async function withdrawRequest(request, env) {
  const input = await readUserJson(request, env, { scope: 'withdraw', retryHint: 'Повторите попытку.' });
  if (input instanceof Response) return input;
  const { authorization, body } = input;

  const requestId = body?.request_id;
  if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) {
    return json({ code: 'INVALID_REQUEST_ID', message: 'Valid request_id required' }, 400);
  }
  const min = withdrawMinimum(env);
  if (!min) return notConfigured();
  const raw = body?.amount_nanoton;
  const amount = typeof raw === 'string' && /^[1-9]\d{0,17}$/.test(raw) ? BigInt(raw) : null;
  if (amount === null || amount > WITHDRAW_MAX_NANOTON) {
    return json({ code: 'INVALID_AMOUNT', message: 'Укажите сумму в TON.' }, 400);
  }
  if (amount < min) {
    return json({ code: 'AMOUNT_TOO_SMALL', message: `Минимум для вывода — ${formatTon(min)} TON.`, min_nanoton: min.toString() }, 400);
  }
  if (!gatewayConfigured(env)) return gatewayNotConfigured();

  const failure = 'Заявка не подтверждена. Повторите — второй раз не спишется.';
  let result;
  try {
    result = await callRpc(env, 'request_withdrawal', {
      p_request_id: requestId.toLowerCase(),
      p_amount_nanoton: amount.toString(),
    }, authorization);
  } catch (error) {
    logDependencyFailure('supabase.request_withdrawal', error, [authorization, env.SAND_WORKER_SECRET]);
    return upstreamUnavailable(failure);
  }
  if (result.ok) return json({ min_nanoton: min.toString(), ...withFriendlyWallets(result.body) }, result.body?.replayed ? 200 : 201);

  if (result.body?.hint === 'NOT_WITHDRAWABLE') {
    let numbers = {};
    try { numbers = JSON.parse(result.body.details ?? '{}'); } catch { /* the number stays unknown */ }
    const left = /^\d{1,20}$/.test(numbers.withdrawable_nanoton ?? '') ? numbers.withdrawable_nanoton : null;
    return json({
      code: 'NOT_WITHDRAWABLE',
      message: left === null ? 'Вывести можно только выигрыш.' : `Вывести можно только выигрыш: сейчас ${formatTon(BigInt(left))} TON.`,
      withdrawable_nanoton: left,
    }, 402);
  }
  if (result.body?.hint === 'AMOUNT_TOO_SMALL') {
    let numbers = {};
    try { numbers = JSON.parse(result.body.details ?? '{}'); } catch { /* the number stays unknown */ }
    const dbMin = /^\d{1,20}$/.test(numbers.min_nanoton ?? '') ? BigInt(numbers.min_nanoton) : min;
    return json({ code: 'AMOUNT_TOO_SMALL', message: `Минимум для вывода — ${formatTon(dbMin)} TON.`, min_nanoton: dbMin.toString() }, 400);
  }
  const refusal = rpcRefusal(result);
  if (refusal) return refusal;
  logDependencyFailure('supabase.request_withdrawal', new Error(`HTTP ${result.status}`), [authorization, env.SAND_WORKER_SECRET]);
  return upstreamUnavailable(failure);
}
