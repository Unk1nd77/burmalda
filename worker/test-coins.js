import {
  UUID_RE, callRpc, gatewayConfigured, gatewayNotConfigured, json, logDependencyFailure, readUserJson, rpcRefusal,
  upstreamUnavailable,
} from './shared.js';

// Test coins until launch (migration 021, the owner's «вариант А»): «+1 TON (тест)»
// in the profile. Only with the Worker var TEST_COINS = "on" AND on a
// *.workers.dev host — never on the custom domain (which is closed anyway).
// Everywhere else /api/test-coins does not exist (404).
export function testCoinsOn(request, env) {
  if (env.TEST_COINS !== 'on') return false;
  try {
    return new URL(request.url).hostname.endsWith('.workers.dev');
  } catch {
    return false;
  }
}

// POST /api/test-coins { request_id, amount_nanoton }: test TON (up to 10 TON) to the signed-in profile's balance.
export async function testCoins(request, env) {
  if (!testCoinsOn(request, env)) return json({ code: 'NOT_FOUND', message: 'API route not found' }, 404);
  const input = await readUserJson(request, env, { scope: 'test-coins', retryHint: 'Повторите попытку.' });
  if (input instanceof Response) return input;
  const { authorization, body } = input;

  const requestId = body?.request_id;
  if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) {
    return json({ code: 'INVALID_REQUEST_ID', message: 'Valid request_id required' }, 400);
  }
  const amount = body?.amount_nanoton;
  if (typeof amount !== 'string' || !/^[1-9]\d{0,10}$/.test(amount) || BigInt(amount) > 10000000000n) {
    return json({ code: 'INVALID_AMOUNT', message: 'Тестовое пополнение: от 0 до 10 TON.' }, 400);
  }
  if (!gatewayConfigured(env)) return gatewayNotConfigured();

  const failure = 'Тестовые монеты не зачислены. Повторите — второй раз не зачислится.';
  let result;
  try {
    result = await callRpc(env, 'grant_test_coins', { p_request_id: requestId.toLowerCase(), p_amount_nanoton: amount }, authorization);
  } catch (error) {
    logDependencyFailure('supabase.grant_test_coins', error, [authorization, env.SAND_WORKER_SECRET]);
    return upstreamUnavailable(failure);
  }
  if (result.ok) return json(result.body, result.body?.replayed ? 200 : 201);
  const refusal = rpcRefusal(result);
  if (refusal) return refusal;
  logDependencyFailure('supabase.grant_test_coins', new Error(`HTTP ${result.status}`), [authorization, env.SAND_WORKER_SECRET]);
  return upstreamUnavailable(failure);
}

// POST /api/account/test-login { method, link }: the dev site's sign-in without a
// wallet, Telegram or Google — like the prototype (migration 023). One test
// profile per method; the same guard as test coins.
const TEST_METHODS = new Set(['ton', 'telegram', 'google']);
export async function testLogin(request, env) {
  if (!testCoinsOn(request, env)) return json({ code: 'NOT_FOUND', message: 'API route not found' }, 404);
  const input = await readUserJson(request, env, { scope: 'test-login', retryHint: 'Повторите попытку.' });
  if (input instanceof Response) return input;
  const { authorization, body } = input;
  if (!TEST_METHODS.has(body?.method)) return json({ code: 'INVALID_IDENTITY', message: 'Неизвестный способ входа.' }, 400);
  if (!gatewayConfigured(env)) return gatewayNotConfigured();

  const failure = 'Вход не завершён. Повторите попытку.';
  let result;
  try {
    result = await callRpc(env, 'sign_in_test', { p_method: body.method, p_link: body?.link === true }, authorization);
  } catch (error) {
    logDependencyFailure('supabase.sign_in_test', error, [authorization, env.SAND_WORKER_SECRET]);
    return upstreamUnavailable(failure);
  }
  if (result.ok) return json(result.body);
  const refusal = rpcRefusal(result);
  if (refusal) return refusal;
  logDependencyFailure('supabase.sign_in_test', new Error(`HTTP ${result.status}`), [authorization, env.SAND_WORKER_SECRET]);
  return upstreamUnavailable(failure);
}
