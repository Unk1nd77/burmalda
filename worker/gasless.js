import { Buffer } from 'node:buffer';
import { Address, Cell, beginCell, external, internal, loadMessageRelaxed, storeMessage, storeMessageRelaxed } from '@ton/core';
import {
  UUID_RE, callRpc, gatewayConfigured, gatewayNotConfigured, json, logDependencyFailure, readUserJson, tonWallet,
  topupMaximum, topupMinimum, paymentsNotConfigured, upstreamUnavailable,
} from './shared.js';
import { TRANSFER_GAS_NANOTON, USDT_MASTER_RAW, jettonTransferBody, parseJettonTransfer, rawOf, usdtWalletOf } from './jetton.js';

// TEST ONLY — «gasless» USDT top-up through TonAPI's relayer (site/gasless-test.html).
// A player with USDT and zero TON pays: the relayer attaches the TON, takes its fee
// in USDT as a SEPARATE jetton transfer to itself; our transfer stays the full amount
// with the payment id in its forward payload, so the normal wallet scan credits it.
//
//   POST /api/gasless/estimate { payment_id, from, public_key }
//     payment_id — made by the normal POST /api/account/topup { currency: 'usdt', … }
//     -> { messages (for TON Connect signMessage), valid_until, commission_micro, relay_address, checks }
//   POST /api/gasless/send { public_key, internal_boc }
//     -> { protocol_name, external_hash }
//
// Only on a *.workers.dev host and only for a signed-in profile. TonAPI works
// without a key (a low per-IP limit, shared with everyone on Cloudflare's IPs);
// the secret TONAPI_KEY (set by the owner) lifts it. Remove with the test page.
const TONAPI = 'https://tonapi.io';
const SIGN_SECONDS_MAX = 600;

export function gaslessTestOn(request) {
  try {
    return new URL(request.url).hostname.endsWith('.workers.dev');
  } catch {
    return false;
  }
}

const hasKey = (env) => typeof env.TONAPI_KEY === 'string' && env.TONAPI_KEY.trim().length > 0;
const NO_KEY = 'TONAPI_KEY не задан: запросы к TonAPI идут без ключа (общий лимит ~1 запрос в 4 с на IP).';

const tonapiHeaders = (env) => ({
  accept: 'application/json',
  'content-type': 'application/json',
  ...(hasKey(env) ? { authorization: `Bearer ${env.TONAPI_KEY.trim()}` } : {}),
});

async function tonapi(env, path, body = null) {
  const response = await fetch(`${TONAPI}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: tonapiHeaders(env),
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { ok: response.ok, status: response.status, data, text: text.slice(0, 500) };
}

// TonAPI refused: its own words, plus a hint when the key is missing and it is a rate limit.
function relayerRefused(env, step, result) {
  const said = typeof result.data?.error === 'string' ? result.data.error : result.text || `HTTP ${result.status}`;
  const keyHint = result.status === 429 || result.status === 401 || result.status === 403
    ? (hasKey(env) ? ' Проверьте TONAPI_KEY.' : ' TONAPI_KEY не задан — задайте ключ (секрет Worker).')
    : '';
  return json({
    code: 'RELAYER_REFUSED', step, tonapi_status: result.status, tonapi_error: said.slice(0, 400),
    message: `TonAPI (${step}) отказал: HTTP ${result.status} — ${said.slice(0, 300)}.${keyHint}`,
    tonapi_key: hasKey(env),
  }, 502);
}

// A cell from TonAPI ("format: cell": hex, sometimes base64) or from the page (base64).
function cellOf(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    return Cell.fromBoc(Buffer.from(value, /^[0-9a-fA-F]+$/.test(value) ? 'hex' : 'base64'))[0];
  } catch {
    return null;
  }
}

const friendly = (raw) => Address.parse(raw).toString({ bounceable: true, urlSafe: true });

async function gate(request, env, scope, limit) {
  if (!gaslessTestOn(request)) return json({ code: 'NOT_FOUND', message: 'API route not found' }, 404);
  const input = await readUserJson(request, env, { scope, retryHint: 'Повторите попытку.', limit });
  if (input instanceof Response) return input;
  if (!gatewayConfigured(env)) return gatewayNotConfigured();
  // Signed-in profiles only (the top-up itself requires one too: require_account).
  let profile;
  try {
    profile = await callRpc(env, 'get_profile', {}, input.authorization);
  } catch (error) {
    logDependencyFailure('supabase.get_profile', error, [input.authorization, env.SAND_WORKER_SECRET]);
    return upstreamUnavailable('Профиль не прочитан. Повторите попытку.');
  }
  if (!profile.ok || profile.body?.signed_in !== true) {
    return json({ code: 'SIGN_IN_REQUIRED', message: 'Войдите в профиль на главной странице этого сайта и вернитесь.' }, 401);
  }
  return input;
}

const publicKeyOf = (value) => (typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value) ? value.toLowerCase() : null);

export async function gaslessEstimate(request, env) {
  const input = await gate(request, env, 'gasless', 4096);
  if (input instanceof Response) return input;
  const { body } = input;
  const game = tonWallet(env);
  const amount = topupMinimum(env);
  if (!game || !amount || !topupMaximum(env)) return paymentsNotConfigured();

  const paymentId = typeof body?.payment_id === 'string' && UUID_RE.test(body.payment_id) ? body.payment_id.toLowerCase() : null;
  const from = rawOf(body?.from);
  const publicKey = publicKeyOf(body?.public_key);
  if (!paymentId) return json({ code: 'INVALID_PAYMENT_ID', message: 'Нет номера платежа: сначала создайте пополнение.' }, 400);
  if (!from) return json({ code: 'INVALID_WALLET', message: 'Кошелёк не подключён.' }, 400);
  if (!publicKey) {
    return json({ code: 'NO_PUBLIC_KEY', message: 'Кошелёк не сообщил публичный ключ (account.publicKey) — gasless без него невозможен.' }, 400);
  }
  const sensitive = [input.authorization, env.SAND_WORKER_SECRET, env.TONAPI_KEY, env.TONCENTER_API_KEY];

  let jettonWallet;
  try {
    jettonWallet = await usdtWalletOf(env, from);
  } catch (error) {
    logDependencyFailure('toncenter.get_wallet_address', error, sensitive);
    return upstreamUnavailable('Сеть TON не ответила. Повторите попытку.');
  }

  let config;
  try {
    config = await tonapi(env, '/v2/gasless/config');
  } catch (error) {
    logDependencyFailure('tonapi.gasless.config', error, sensitive);
    return upstreamUnavailable(`TonAPI не ответил (config).${hasKey(env) ? '' : ` ${NO_KEY}`}`);
  }
  if (!config.ok) return relayerRefused(env, 'config', config);
  const relay = rawOf(config.data?.relay_address);
  const usdtAccepted = Array.isArray(config.data?.gas_jettons) && config.data.gas_jettons.some((jetton) => rawOf(jetton?.master_id) === USDT_MASTER_RAW);
  if (!relay) return json({ code: 'RELAYER_REFUSED', message: 'TonAPI не дал адрес релейера.' }, 502);
  if (!usdtAccepted) return json({ code: 'RELAYER_REFUSED', message: 'TonAPI сейчас не берёт комиссию в USDT (нет в gas_jettons).' }, 502);

  // Our usual transfer (the same builder as /api/account/topup), but the excess TON
  // goes back to the relayer (TonAPI's docs: it lowers the commission) — the player
  // has no TON in this flow anyway.
  const transfer = Cell.fromBase64(jettonTransferBody({ amount, destination: game, responseTo: relay, comment: paymentId }));
  const message = beginCell().store(storeMessageRelaxed(internal({
    to: Address.parseRaw(jettonWallet), bounce: true, value: TRANSFER_GAS_NANOTON, body: transfer,
  }))).endCell();

  let estimate;
  try {
    estimate = await tonapi(env, `/v2/gasless/estimate/${USDT_MASTER_RAW}`, {
      wallet_address: from,
      wallet_public_key: publicKey,
      throw_error_if_not_enough_jettons: true,
      messages: [{ boc: message.toBoc().toString('hex') }],
    });
  } catch (error) {
    logDependencyFailure('tonapi.gasless.estimate', error, sensitive);
    return upstreamUnavailable(`TonAPI не ответил (estimate).${hasKey(env) ? '' : ` ${NO_KEY}`}`);
  }
  if (!estimate.ok) return relayerRefused(env, 'estimate', estimate);
  const params = estimate.data;
  if (!Array.isArray(params?.messages) || !params.messages.length || params.messages.length > 4) {
    return json({ code: 'RELAYER_REFUSED', message: 'TonAPI вернул пустой или странный список сообщений.' }, 502);
  }

  // What we let the wallet sign: our transfer unchanged (amount, game wallet,
  // the payment id as the comment) plus only USDT transfers to the relayer.
  const gameRaw = rawOf(game);
  let ours = 0, fee = 0n;
  const messages = [];
  for (const item of params.messages) {
    const to = rawOf(item?.address);
    const payload = item?.payload ? cellOf(item.payload) : null;
    const parsed = payload ? parseJettonTransfer(payload.toBoc().toString('base64')) : null;
    if (to !== jettonWallet || !parsed || !/^\d{1,12}$/.test(String(item.amount))) {
      return json({ code: 'RELAYER_CHANGED', message: 'Релейер вернул сообщение не на ваш USDT-кошелёк — подписывать не даём.', relayer_messages: params.messages }, 502);
    }
    if (parsed.destination === gameRaw) {
      if (parsed.amount !== amount || parsed.comment.toLowerCase() !== paymentId) {
        return json({
          code: 'RELAYER_CHANGED',
          message: `Релейер изменил наш перевод (сумма ${parsed.amount} вместо ${amount}, комментарий «${parsed.comment}»).`,
        }, 502);
      }
      ours += 1;
    } else if (parsed.destination === relay) {
      fee += parsed.amount;
    } else {
      return json({ code: 'RELAYER_CHANGED', message: `Релейер добавил перевод на чужой адрес ${parsed.destination}.` }, 502);
    }
    const stateInit = item?.stateInit ? cellOf(item.stateInit) : null;
    messages.push({
      address: friendly(to),
      amount: String(item.amount),
      payload: payload.toBoc().toString('base64'),
      ...(stateInit ? { stateInit: stateInit.toBoc().toString('base64') } : {}),
    });
  }
  if (ours !== 1) return json({ code: 'RELAYER_CHANGED', message: `Наш перевод встречается ${ours} раз(а) вместо одного.` }, 502);

  const now = Math.floor(Date.now() / 1000);
  const validUntil = Number.isInteger(params.valid_until) && params.valid_until > now
    ? Math.min(params.valid_until, now + SIGN_SECONDS_MAX) : now + 300;
  return json({
    payment_id: paymentId,
    protocol_name: typeof params.protocol_name === 'string' ? params.protocol_name : null,
    relay_address: friendly(relay),
    commission_micro: /^\d{1,20}$/.test(String(params.commission ?? '')) ? String(params.commission) : null,
    fee_transfer_micro: fee.toString(),
    amount_micro: amount.toString(),
    valid_until: validUntil,
    messages,
    checks: {
      comment_kept: true, amount_kept: true, our_transfer_to: friendly(gameRaw), jetton_wallet: friendly(jettonWallet),
    },
    tonapi_key: hasKey(env),
    note: hasKey(env) ? null : NO_KEY,
  });
}

export async function gaslessSend(request, env) {
  // A signed internal message may carry the wallet's StateInit (a never-used wallet): room for it.
  const input = await gate(request, env, 'gasless', 16384);
  if (input instanceof Response) return input;
  const { body } = input;
  const publicKey = publicKeyOf(body?.public_key);
  const signed = typeof body?.internal_boc === 'string' && body.internal_boc.length < 12000 ? cellOf(body.internal_boc) : null;
  if (!publicKey) return json({ code: 'NO_PUBLIC_KEY', message: 'Нет публичного ключа кошелька.' }, 400);
  if (!signed) return json({ code: 'INVALID_BOC', message: 'Кошелёк вернул не BoC (internalBoc).' }, 400);

  // The docs' step 5: the signed internal message, re-wrapped as an external one.
  let wrapped;
  try {
    const { info, body: messageBody, init } = loadMessageRelaxed(signed.beginParse());
    if (info.type !== 'internal' || !Address.isAddress(info.dest)) throw new Error('not an internal message');
    wrapped = beginCell().store(storeMessage(external({ to: info.dest, init: init ?? undefined, body: messageBody }))).endCell();
  } catch (error) {
    return json({ code: 'INVALID_BOC', message: `Подписанное сообщение не читается: ${error.message}` }, 400);
  }

  const sensitive = [input.authorization, env.SAND_WORKER_SECRET, env.TONAPI_KEY];
  // TonAPI's docs: the relayer may refuse for a moment while it watches the chain — retry.
  let result = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 2000));
    try {
      result = await tonapi(env, '/v2/gasless/send', { wallet_public_key: publicKey, boc: wrapped.toBoc().toString('hex') });
    } catch (error) {
      logDependencyFailure('tonapi.gasless.send', error, sensitive);
      result = null;
      continue;
    }
    if (result.ok || result.status === 400 || result.status === 401 || result.status === 403) break;
  }
  if (!result) return upstreamUnavailable(`TonAPI не ответил (send).${hasKey(env) ? '' : ` ${NO_KEY}`}`);
  if (!result.ok) return relayerRefused(env, 'send', result);
  return json({
    sent: true,
    protocol_name: typeof result.data?.protocol_name === 'string' ? result.data.protocol_name : null,
    external_hash: typeof result.data?.external === 'string' ? result.data.external : null,
    tonapi_key: hasKey(env),
  });
}
