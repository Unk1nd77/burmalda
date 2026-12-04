import { Address } from '@ton/core';
import {
  UUID_RE, callRpc, gatewayConfigured, gatewayNotConfigured, json, logDependencyFailure, readBody, rpcRefusal, tonWallet,
  upstreamUnavailable, usdtToNano,
} from './shared.js';
import { withSecurityHeaders } from './security-headers.js';
import { friendlyAddress } from './withdrawals.js';
import { TRANSFER_GAS_NANOTON, commentBody, jettonTransferBody, rawOf, tonBalanceOf, usdtHolding } from './jetton.js';
import { STONFI_PTON_WALLET, STONFI_ROUTER, SWAP_GAS_NANOTON, quoteUsdtToTon, swapMessage } from './stonfi.js';

// The owner's page (migrations 019, 025, 027): payout requests (round winners,
// made by the server at the round's end) and withdrawal requests to pay,
// unidentified incoming transfers to send back, rounds whose payout needs a
// person, and the till. The server PREPARES each transfer; the owner CONFIRMS
// it in the GAME wallet, connected here through TON Connect (the page refuses
// any other wallet). No key is ever on the server. Nothing here marks money as
// sent: the wallet scan (worker/payments.js) sees the transfers on chain.
// A round's payout may carry the USDT that came in during the round: it is
// swapped into TON on STON.fi (worker/stonfi.js) — in the same confirmation as
// the payout when the game wallet already has the TON, else first the swap,
// then the payout once the TON is there.
// Served only when the ADMIN_TOKEN secret is set (32+ characters); otherwise
// every /admin path is a plain 404. The page holds no data: it asks
// /admin/api/* with the token as a Bearer header (missing → 404, wrong → 403).
const FRESH_WALLET_MS = 24 * 60 * 60 * 1000;
// Left on the game wallet after a transfer, for the network fees.
export const RESERVE_NANOTON = 10000000n;
// Every transfer /admin prepares is reserved in the database first (review H2):
// no second one while the reservation is open. After this long (the messages
// are valid 5 minutes) the owner may clear it, having checked the chain.
const SENT_WAIT_MS = 15 * 60 * 1000;
const MAINNET = '-239';

export const adminConfigured = (env) => typeof env.ADMIN_TOKEN === 'string' && env.ADMIN_TOKEN.length >= 32;

const notFound = () => json({ code: 'NOT_FOUND', message: 'Not found' }, 404);
const refused = (message, status = 409) => json({ code: 'NOT_READY', message }, status, PRIVATE_HEADERS);
const PRIVATE_HEADERS = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer' };

// Compares digests, so the time taken says nothing about the token.
async function sameToken(given, expected) {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([given, expected].map((value) => crypto.subtle.digest('SHA-256', encoder.encode(value))));
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function rateLimited(request, env) {
  if (typeof env.THROW_RATE_LIMITER?.limit !== 'function') {
    return json({ code: 'EDGE_UNAVAILABLE', message: 'Сервис временно недоступен.' }, 503);
  }
  try {
    const { success } = await env.THROW_RATE_LIMITER.limit({ key: `admin:${request.headers.get('cf-connecting-ip') || 'unknown'}` });
    if (success) return null;
  } catch (error) {
    logDependencyFailure('rate_limiter.limit', error);
    return json({ code: 'EDGE_UNAVAILABLE', message: 'Сервис временно недоступен.' }, 503);
  }
  return json({ code: 'RATE_LIMITED', message: 'Слишком много запросов. Подождите минуту.', retry_after_seconds: 60 }, 429, { 'retry-after': '60' });
}

// nanoTON / micro-USDT -> «3,59 TON» / «4,4 USDT» (for the owner's texts).
const money = (units, digits, unit) => {
  const one = 10n ** BigInt(digits);
  const fraction = (units % one).toString().padStart(digits, '0').replace(/0+$/, '');
  return `${(units / one).toString()}${fraction ? `,${fraction}` : ''} ${unit}`;
};
export const tonText = (nano) => money(nano, 9, 'TON');
export const usdtText = (micro) => money(micro, 6, 'USDT');
const big = (value) => (/^\d{1,30}$/.test(String(value ?? '')) ? BigInt(value) : 0n);
const reserved = (at) => Number.isFinite(Date.parse(at));
const sentRecently = (at, now) => reserved(at) && now - Date.parse(at) < SENT_WAIT_MS;
const minutesAgo = (at, now) => Math.max(0, Math.round((now - Date.parse(at)) / 60000));
const CHECK = 'Проверьте в tonviewer исходящие переводы кошелька игры: если перевода нет — нажмите «Я проверил — перевода нет».';

// What the game wallet holds now: { ton, usdt } (null when toncenter does not answer).
async function gameHoldings(env, address) {
  const sensitive = [env.SAND_WORKER_SECRET, env.TONCENTER_API_KEY];
  const [ton, usdt] = await Promise.all([
    tonBalanceOf(env, address).catch((error) => { logDependencyFailure('toncenter.getAddressBalance', error, sensitive); return null; }),
    usdtHolding(env, address).then((holding) => holding.balance).catch((error) => { logDependencyFailure('toncenter.v3.jetton_wallets', error, sensitive); return null; }),
  ]);
  return { ton, usdt };
}

// What the button of a request does now, from the request and the game wallet:
// { state: 'ready' | 'waiting' | 'blocked', steps: 'both' | 'swap' | 'pay', label, text }.
// clear: the reservations the owner may clear now ('pay', 'swap').
export function payoutPlan(item, { ton, usdt }, now = Date.now()) {
  if (item.status !== 'requested') return null;
  if (item.currency !== 'TON') return { state: 'blocked', text: 'Заявка в USDT (до 027): выплат в USDT больше нет — отклоните её, деньги вернутся игроку в TON.' };
  if (reserved(item.pay_sent_at)) {
    return sentRecently(item.pay_sent_at, now)
      ? { state: 'waiting', text: `Выплата передана в кошелёк ${minutesAgo(item.pay_sent_at, now)} мин назад — ждём её в блокчейне. Второй раз не предлагаем.` }
      : { state: 'stuck', clear: ['pay'], text: `Выплата передана в кошелёк ${minutesAgo(item.pay_sent_at, now)} мин назад, в блокчейне её нет. ${CHECK}` };
  }
  const pay = big(item.amount_to_send);
  const swapUnits = item.kind === 'payout' && !item.swap_tx_hash ? big(item.usdt_micro) : 0n;
  const swapReserved = swapUnits > 0n && reserved(item.swap_sent_at);
  const swapWaiting = swapReserved && sentRecently(item.swap_sent_at, now);
  const swapStuck = swapReserved && !swapWaiting;
  if (ton === null) return { state: 'blocked', text: 'Не получилось узнать баланс кошелька игры — нажмите «Обновить».' };
  const canSwap = swapUnits > 0n && !swapReserved && usdt !== null && usdt >= swapUnits;
  if (canSwap) {
    if (ton >= pay + SWAP_GAS_NANOTON + RESERVE_NANOTON) {
      return { state: 'ready', steps: 'both', label: `Обменять ${usdtText(swapUnits)} → TON и выплатить ${tonText(pay)}`,
        text: 'Одно подтверждение в кошельке: обмен USDT раунда на STON.fi и выплата победителю.' };
    }
    if (ton >= SWAP_GAS_NANOTON + RESERVE_NANOTON) {
      return { state: 'ready', steps: 'swap', label: `Шаг 1: обменять ${usdtText(swapUnits)} → TON`,
        text: `На кошельке игры ${tonText(ton)}, на выплату нужно ${tonText(pay + SWAP_GAS_NANOTON + RESERVE_NANOTON)}: сначала обмен, потом «Выплатить».` };
    }
    return { state: 'blocked', text: `На кошельке игры ${tonText(ton)}, нужно ${tonText(SWAP_GAS_NANOTON + RESERVE_NANOTON)} (газ обмена).` };
  }
  const notes = [];
  const clear = swapStuck ? ['swap'] : undefined;
  if (swapWaiting) notes.push('Обмен передан в кошелёк — TON придёт через минуту-две.');
  else if (swapStuck) notes.push(`Обмен передан в кошелёк ${minutesAgo(item.swap_sent_at, now)} мин назад, в блокчейне его нет. ${CHECK}`);
  else if (swapUnits > 0n && usdt !== null && usdt < swapUnits) notes.push(`USDT раунда (${usdtText(swapUnits)}) на кошельке нет (там ${usdtText(usdt)}) — выплата без обмена.`);
  if (ton >= pay + RESERVE_NANOTON) return { state: 'ready', steps: 'pay', label: `Выплатить ${tonText(pay)}`, text: notes.join(' '), clear };
  return { state: swapWaiting ? 'waiting' : 'blocked', text: `${notes.join(' ')} На кошельке игры ${tonText(ton)}, нужно ${tonText(pay + RESERVE_NANOTON)}.`.trim(), clear };
}

// A refund of an unidentified transfer, in its own currency.
export function refundPlan(item, { ton, usdt }, now = Date.now()) {
  if (!item.sender || !/^\d{1,18}$/.test(item.id ?? '')) return { state: 'blocked', text: 'Отправитель не записан — вернуть некуда.' };
  if (reserved(item.refund_sent_at)) {
    return sentRecently(item.refund_sent_at, now)
      ? { state: 'waiting', text: 'Возврат передан в кошелёк — ждём блокчейн. Второй раз не предлагаем.' }
      : { state: 'stuck', clear: ['refund'], text: `Возврат передан в кошелёк ${minutesAgo(item.refund_sent_at, now)} мин назад, в блокчейне его нет. ${CHECK}` };
  }
  if (ton === null) return { state: 'blocked', text: 'Не получилось узнать баланс кошелька игры.' };
  const value = big(item.value);
  if (item.currency === 'USDT') {
    if (usdt === null || usdt < value) return { state: 'blocked', text: `На кошельке игры ${usdt === null ? '?' : usdtText(usdt)}, нужно ${usdtText(value)}.` };
    if (ton < TRANSFER_GAS_NANOTON + RESERVE_NANOTON) return { state: 'blocked', text: `На кошельке игры ${tonText(ton)}, нужно ${tonText(TRANSFER_GAS_NANOTON + RESERVE_NANOTON)} на газ.` };
    return { state: 'ready', label: `Вернуть ${usdtText(value)}` };
  }
  if (ton < value + RESERVE_NANOTON) return { state: 'blocked', text: `На кошельке игры ${tonText(ton)}, нужно ${tonText(value + RESERVE_NANOTON)}.` };
  return { state: 'ready', label: `Вернуть ${tonText(value)}` };
}

// A plain TON transfer with a comment, to a player's wallet (non-bounceable: it may be new).
const tonMessage = (destinationRaw, amount, comment) => ({
  address: friendlyAddress(destinationRaw), amount: amount.toString(), payload: commentBody(comment),
});

async function ownerCall(env, token, name, args) {
  let result;
  try {
    result = await callRpc(env, name, args);
  } catch (error) {
    logDependencyFailure(`supabase.${name}`, error, [token, env.SAND_WORKER_SECRET]);
    return { response: upstreamUnavailable() };
  }
  if (result.ok) return { body: result.body };
  const refusal = rpcRefusal(result);
  if (refusal) return { response: refusal };
  logDependencyFailure(`supabase.${name}`, new Error(`HTTP ${result.status}`), [token, env.SAND_WORKER_SECRET]);
  return { response: upstreamUnavailable() };
}

const rateOf = (data) => (data?.ton_usd_rate && typeof data.ton_usd_rate === 'object' ? data.ton_usd_rate : null);

// A withdrawal row for the owner: the wallet as wallets show it, how old the
// wallet link was, and what its button does now.
function forOwner(item, holdings, now) {
  const walletAgeMs = Date.parse(item.created_at) - Date.parse(item.wallet_linked_at);
  return {
    ...item,
    destination_friendly: friendlyAddress(item.destination),
    wallet_age_ms: Number.isFinite(walletAgeMs) ? walletAgeMs : null,
    fresh_wallet: !Number.isFinite(walletAgeMs) || walletAgeMs < FRESH_WALLET_MS,
    plan: payoutPlan(item, holdings, now),
  };
}

async function adminApi(request, env, action) {
  if (!['overview', 'reject', 'prepare', 'refund', 'clear'].includes(action)) return notFound();
  if (request.method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, 405);

  const authorization = request.headers.get('authorization') || '';
  const token = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
  if (!token) return notFound();
  if (!await sameToken(token, env.ADMIN_TOKEN)) return json({ code: 'FORBIDDEN', message: 'Неверный токен.' }, 403);

  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) {
    return json({ code: 'ORIGIN_REJECTED', message: 'Same-origin request required' }, 403);
  }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
    return json({ code: 'INVALID_CONTENT_TYPE', message: 'JSON required' }, 415);
  }
  let body;
  try { body = await readBody(request); }
  catch { return json({ code: 'INVALID_JSON', message: 'Invalid JSON body' }, 400); }
  if (!gatewayConfigured(env)) return gatewayNotConfigured();

  if (action === 'reject') {
    const id = body?.id;
    if (typeof id !== 'string' || !UUID_RE.test(id)) return json({ code: 'INVALID_ID', message: 'Нет такой заявки.' }, 400);
    const { body: result, response } = await ownerCall(env, token, 'admin_reject_withdrawal', { p_withdrawal_id: id.toLowerCase() });
    return response ?? json(result, 200, PRIVATE_HEADERS);
  }
  // «Я проверил в tonviewer — перевода нет»: clears a reservation older than 15 minutes.
  if (action === 'clear') {
    const what = body?.what;
    if (!['swap', 'pay', 'refund'].includes(what)) return json({ code: 'INVALID_ACTION', message: 'Неизвестное действие.' }, 400);
    const id = String(body?.id ?? '');
    if (what === 'refund' ? !/^\d{1,18}$/.test(id) : !UUID_RE.test(id)) return json({ code: 'INVALID_ID', message: 'Нет такой заявки.' }, 400);
    const { body: result, response } = await ownerCall(env, token, 'admin_clear_reservation', {
      p_what: what, p_withdrawal_id: what === 'refund' ? null : id.toLowerCase(), p_transfer_id: what === 'refund' ? id : null,
    });
    return response ?? json(result, 200, PRIVATE_HEADERS);
  }

  const address = tonWallet(env);
  if (!address) return json({ code: 'PAYMENTS_NOT_CONFIGURED', message: 'TON_WALLET_ADDRESS не задан.' }, 503);
  const gameRaw = rawOf(address);
  const { body: data, response } = await ownerCall(env, token, 'admin_overview', { p_limit: 300 });
  if (response) return response;
  const holdings = await gameHoldings(env, address);
  const now = Date.now();
  const withdrawals = Array.isArray(data?.withdrawals) ? data.withdrawals : [];
  const unidentified = Array.isArray(data?.unidentified) ? data.unidentified : [];

  if (action === 'overview') {
    return json({
      game: {
        address: Address.parse(address).toString({ bounceable: false, urlSafe: true }), raw: gameRaw, network: MAINNET,
        ton_nanoton: holdings.ton?.toString() ?? null, usdt_micro: holdings.usdt?.toString() ?? null,
      },
      ton_usd_rate: rateOf(data),
      cash: data?.cash ?? null,
      withdrawals: withdrawals.map((item) => forOwner(item, holdings, now)),
      reviews: Array.isArray(data?.reviews) ? data.reviews : [],
      unidentified: unidentified.map((item) => ({
        ...item, sender_friendly: typeof item.sender === 'string' ? friendlyAddress(item.sender) : null,
        plan: refundPlan(item, holdings, now),
      })),
      dust: Number.isInteger(data?.dust) ? data.dust : 0,
    }, 200, PRIVATE_HEADERS);
  }

  if (action === 'refund') {
    const item = unidentified.find((row) => row.id === String(body?.id ?? ''));
    if (!item) return refused('Такого перевода нет среди неопознанных.', 404);
    const plan = refundPlan(item, holdings, now);
    if (plan.state !== 'ready') return refused(plan.text);
    const jettonWallet = rawOf(data?.usdt_jetton_wallet ?? '');
    if (item.currency === 'USDT' && !jettonWallet) return refused('USDT-кошелёк игры ещё не известен (сканер не записал его).');
    // Reserved in the database first: what to send comes from there (H2).
    const reservedRefund = await ownerCall(env, token, 'admin_prepare_refund', { p_transfer_id: item.id });
    if (reservedRefund.response) return reservedRefund.response;
    const { currency, value: rawValue, sender } = reservedRefund.body;
    const value = big(rawValue);
    if (currency === 'USDT') {
      return json({
        label: plan.label,
        messages: [{
          address: Address.parseRaw(jettonWallet).toString({ bounceable: true, urlSafe: true }),
          amount: TRANSFER_GAS_NANOTON.toString(),
          payload: jettonTransferBody({ amount: value, destination: sender, responseTo: gameRaw, comment: `r:${item.id}` }),
        }],
      }, 200, PRIVATE_HEADERS);
    }
    return json({ label: plan.label, messages: [tonMessage(sender, value, `r:${item.id}`)] }, 200, PRIVATE_HEADERS);
  }

  // prepare: the transfer(s) of one payout / withdrawal request, built now.
  const id = String(body?.id ?? '').toLowerCase();
  const item = withdrawals.find((row) => row.id === id);
  if (!item) return refused('Такой заявки нет.', 404);
  const plan = payoutPlan(item, holdings, now);
  if (!plan || plan.state !== 'ready') return refused(plan?.text || 'Эта заявка уже обработана.');
  let pay = big(item.amount_to_send);
  let destination = item.destination;
  const messages = [];
  if (plan.steps !== 'pay') {
    const units = big(item.usdt_micro);
    const jettonWallet = rawOf(data?.usdt_jetton_wallet ?? '');
    if (!jettonWallet) return refused('USDT-кошелёк игры ещё не известен (сканер не записал его).');
    let quote;
    try {
      quote = await quoteUsdtToTon(units, {
        expectedNano: usdtToNano(units, rateOf(data)?.rate),
        router: env.STONFI_ROUTER || STONFI_ROUTER, ptonWallet: env.STONFI_PTON_WALLET || STONFI_PTON_WALLET,
      });
    } catch (error) {
      logDependencyFailure('stonfi.swap.simulate', error, [token, env.SAND_WORKER_SECRET]);
      return refused(error.message || 'STON.fi не ответил. Повторите через минуту.', 502);
    }
    if (plan.steps === 'both' && holdings.ton < pay + quote.gas + RESERVE_NANOTON) return refused('TON на кошельке игры не хватает на газ обмена и выплату — обновите страницу.');
    // Reserved in the database first (the swap, and the payout with it when both go in one request).
    const prepared = await ownerCall(env, token, 'admin_prepare_swap', {
      p_withdrawal_id: id, p_router: quote.router, p_pton: quote.ptonWallet, p_with_pay: plan.steps === 'both',
    });
    if (prepared.response) return prepared.response;
    if (big(prepared.body.usdt_micro) !== units) return refused('USDT выплаты изменился — обновите страницу.');
    pay = big(prepared.body.amount_to_send);
    destination = prepared.body.destination;
    messages.push(swapMessage({ gameWallet: gameRaw, gameJettonWallet: jettonWallet, quote, units, queryId: prepared.body.query_id }));
    plan.quote = `STON.fi: ${usdtText(units)} → ≈ ${tonText(quote.askUnits)}, не меньше ${tonText(quote.minOut)} (иначе обмен отменится и USDT вернётся).`;
  }
  if (plan.steps === 'pay') {
    const reservedPay = await ownerCall(env, token, 'admin_prepare_pay', { p_withdrawal_id: id });
    if (reservedPay.response) return reservedPay.response;
    pay = big(reservedPay.body.amount_to_send);
    destination = reservedPay.body.destination;
  }
  if (plan.steps !== 'swap') messages.push(tonMessage(destination, pay, `w:${item.id}`));
  return json({ steps: plan.steps, label: plan.label, quote: plan.quote ?? null, messages }, 200, PRIVATE_HEADERS);
}

export async function handleAdmin(request, env) {
  if (!adminConfigured(env)) return notFound();
  const limited = await rateLimited(request, env);
  if (limited) return limited;

  const { pathname } = new URL(request.url);
  if (pathname === '/admin' || pathname === '/admin/') {
    if (request.method !== 'GET') return json({ code: 'METHOD_NOT_ALLOWED', message: 'GET required' }, 405);
    return withSecurityHeaders(new Response(ADMIN_HTML, {
      headers: { 'content-type': 'text/html; charset=utf-8', ...PRIVATE_HEADERS },
    }));
  }
  if (pathname === '/admin/admin.js') {
    if (request.method !== 'GET') return json({ code: 'METHOD_NOT_ALLOWED', message: 'GET required' }, 405);
    return new Response(ADMIN_JS, {
      headers: { 'content-type': 'text/javascript; charset=utf-8', 'x-content-type-options': 'nosniff', ...PRIVATE_HEADERS },
    });
  }
  const api = /^\/admin\/api\/([a-z]+)$/.exec(pathname);
  if (api) return adminApi(request, env, api[1]);
  return notFound();
}

const ADMIN_HTML = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>Бурмалда · касса</title>
  <style>
    :root { --bg: #0C0C0B; --panel: #17160F; --line: #3a3622; --ink: #F4F1E6; --dim: #a39f8c; --yellow: #FFC629; --red: #FF4D3D; --green: #6BE38C; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
    main { max-width: 1100px; margin: 0 auto; padding: 20px 16px 60px; }
    h1 { margin: 0 0 4px; font-size: 28px; letter-spacing: .02em; color: var(--bg); background: var(--yellow); display: inline-block; padding: 2px 10px; transform: rotate(-1.5deg); }
    h2 { margin: 28px 0 10px; font-size: 18px; color: var(--yellow); text-transform: uppercase; letter-spacing: .06em; }
    p { color: var(--dim); }
    button, .btn { font: inherit; font-weight: 700; border: 2px solid var(--yellow); background: transparent; color: var(--yellow); padding: 6px 12px; cursor: pointer; text-decoration: none; display: inline-block; }
    button.primary { background: var(--yellow); color: var(--bg); }
    button.danger { border-color: var(--red); color: var(--red); }
    button:disabled { opacity: .4; cursor: default; }
    input { font: inherit; background: var(--panel); color: var(--ink); border: 1px solid var(--line); padding: 6px 8px; min-width: 0; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .card { background: var(--panel); border: 1px solid var(--line); padding: 12px; margin: 10px 0; display: grid; gap: 8px; }
    .card.done { opacity: .6; }
    .amount { font-size: 22px; font-weight: 800; color: var(--yellow); }
    .wallet { font-family: ui-monospace, Menlo, monospace; font-size: 13px; word-break: break-all; }
    .flag { color: var(--bg); background: var(--red); font-weight: 800; padding: 1px 6px; }
    .status { font-weight: 700; }
    .status.sent { color: var(--green); } .status.rejected { color: var(--red); } .status.requested { color: var(--yellow); }
    .bad { color: var(--red); font-weight: 800; } .good { color: var(--green); font-weight: 800; }
    .till { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 8px; }
    .till div { background: var(--panel); border: 1px solid var(--line); padding: 10px; }
    .till b { display: block; font-size: 20px; }
    code { color: var(--yellow); }
    .muted { color: var(--dim); font-size: 13px; }
    #msg { min-height: 1.4em; color: var(--yellow); }
  </style>
</head>
<body>
  <main>
    <h1>КАССА БУРМАЛДЫ</h1>
    <p>Всё в TON. Сервер готовит каждый перевод, вы подтверждаете его в кошельке игры. Отмечать ничего не нужно: касса сама видит перевод в блокчейне (1–2 минуты).</p>
    <form id="login" class="row" hidden>
      <input id="token" type="password" autocomplete="current-password" placeholder="ADMIN_TOKEN" size="40" required>
      <button class="primary" type="submit">Войти</button>
    </form>
    <div id="panel" hidden>
      <div class="row"><button id="reload" type="button">Обновить</button><button id="logout" type="button">Выйти</button></div>
      <p id="msg" role="status"></p>
      <h2>Кошелёк игры</h2>
      <div class="wallet" id="gameAddress"></div>
      <div class="row"><button class="primary" id="connect" type="button">Подключить кошелёк игры</button><button id="disconnect" type="button" hidden>Отключить</button><span id="walletState" class="muted"></span></div>
      <p class="muted">Подключается только кошелёк игры (адрес выше, сеть mainnet) — с любым другим кнопки выплат не работают. Подключение касса хранит отдельно: на странице игры кошелёк игры подключённым не появится.</p>
      <h2>Касса</h2>
      <div class="till" id="till"></div>
      <h2>Выплаты и заявки на вывод</h2>
      <p class="muted">Каждый перевод касса отмечает как «переданный в кошелёк» до того, как кошелёк его откроет: повторно та же кнопка не появится, пока блокчейн его не покажет. Не дошёл за 15 минут — проверьте в tonviewer и нажмите «Я проверил — перевода нет». «Выплата» — победитель раунда (сервер создал её сам, на привязанный кошелёк, комиссия сети 0,01 TON из приза). «Вывод» — игрок попросил сам. Кнопка показывает ровно то, что уйдёт: TON — сумма к отправке; если к выплате приложен USDT раунда — его обмен на TON через STON.fi (TON придёт на кошелёк игры). Хватает TON на кошельке — обмен и выплата одним подтверждением; не хватает — сначала обмен, потом «Выплатить».</p>
      <div id="withdrawals"></div>
      <h2>Неопознанные переводы</h2>
      <p class="muted">Пришли без платежа и не с кошелька игрока, или меньше минимума (0,5 TON или USDT дешевле). Никому не зачисляются — только назад отправителю, в той же валюте, с комментарием <code>r:…</code>. Деньги с биржи лучше сначала уточнить: возврат на адрес биржи может потеряться.</p>
      <div id="unidentified"></div>
      <h2>Раунды на ручной разбор</h2>
      <p class="muted">У выигравшей песчинки нет хозяина — выплата не сделана. Выплатить вручную: в SQL-редакторе Supabase
        <code>SELECT sand_private.pay_round_manually(&lt;раунд&gt;, '&lt;id профиля&gt;');</code> (см. docs/account-setup.md).</p>
      <div id="reviews"></div>
    </div>
  </main>
  <script src="/admin/admin.js"></script>
</body>
</html>
`;

// Runs in the owner's browser. Everything from the server is set as text.
const ADMIN_JS = `'use strict';
(() => {
  const KEY = 'burmalda-admin-token';
  const $ = (id) => document.getElementById(id);
  let token = '';
  try { token = sessionStorage.getItem(KEY) || ''; } catch (e) { token = ''; }
  let data = null, tc = null, tcLoading = null, busy = false;

  // Amounts come in the currency's own unit: nanoTON (9 decimals) or micro-USDT (6).
  const money = (units, currency) => {
    const digits = currency === 'USDT' ? 6 : 9;
    const one = 10n ** BigInt(digits);
    const value = BigInt(units || '0');
    const fraction = (value % one).toString().padStart(digits, '0').replace(/0+$/, '');
    return (value / one).toLocaleString('ru-RU') + (fraction ? ',' + fraction : '') + ' ' + (currency === 'USDT' ? 'USDT' : 'TON');
  };
  const short = (units, currency) => {
    const digits = currency === 'USDT' ? 6 : 9;
    const value = Number(BigInt(units || '0')) / 10 ** digits;
    return value.toLocaleString('ru-RU', { maximumFractionDigits: 3 }) + ' ' + (currency === 'USDT' ? 'USDT' : 'TON');
  };
  const ago = (ms) => {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const minutes = Math.floor(ms / 60000);
    if (minutes < 60) return minutes + ' мин';
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return hours + ' ч';
    return Math.floor(hours / 24) + ' дн';
  };
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const say = (text) => { $('msg').textContent = text || ''; };
  // After «prepare» the transfer is reserved: never offered again until the chain settles it or you clear it.
  const SENT_FAIL = 'Кошелёк не подтвердил отправку. Перевод отмечен как переданный: через 15 минут, проверив в tonviewer, что его нет, нажмите «Я проверил — перевода нет», и кнопка вернётся';
  const STATUS = { requested: 'ждёт перевода', sent: 'отправлено', rejected: 'отклонено, деньги вернулись' };
  const WHY = { unmatched: 'без платежа, кошелёк ни к кому не привязан', failed: 'ошибка при зачислении' };
  const why = (item) => (/^below minimum/.test(item.note || '') ? 'меньше минимума пополнения' : WHY[item.status] || item.note || '—');
  const NOTES = { 'winning grain has no owner': 'у выигравшей песчинки нет хозяина', 'winning grain not found': 'выигравшая песчинка не найдена' };
  function noteText(note) {
    const guess = /^winning grain owner is only a guess \\([^)]*\\): profile ([0-9a-f-]{36})/.exec(note || '');
    if (guess) return 'хозяин песчинки записан «по догадке» (до 017), профиль ' + guess[1] + ' — проверьте и выплатите вручную';
    return NOTES[note] || note || '—';
  }

  function showLogin(message) {
    token = '';
    try { sessionStorage.removeItem(KEY); } catch (e) { /* optional */ }
    $('panel').hidden = true;
    $('login').hidden = false;
    const note = $('login').querySelector('.muted') || $('login').appendChild(el('span', 'muted'));
    note.textContent = message || '';
  }

  async function call(action, body) {
    const response = await fetch('/admin/api/' + action, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const answer = await response.json().catch(() => null);
    if (response.status === 403 || (response.status === 404 && !(answer && answer.code === 'NOT_READY'))) { showLogin('Неверный токен.'); throw new Error('token'); }
    if (!response.ok) throw new Error((answer && answer.message) || 'Ошибка ' + response.status);
    return answer;
  }

  // ---- the game wallet through TON Connect (the vendored library of the game page)
  function walletOk() {
    const account = tc && tc.wallet && tc.wallet.account;
    return Boolean(account && data && account.address === data.game.raw && account.chain === data.game.network);
  }
  function renderWallet() {
    const account = tc && tc.wallet && tc.wallet.account;
    $('connect').hidden = Boolean(account);
    $('disconnect').hidden = !account;
    const state = $('walletState');
    state.className = '';
    if (!account) { state.className = 'muted'; state.textContent = 'Кошелёк не подключён — кнопки выплат выключены.'; }
    else if (!data) state.textContent = '';
    else if (account.chain !== data.game.network) { state.className = 'bad'; state.textContent = 'Кошелёк в тестовой сети — нужен mainnet. Отключите и подключите кошелёк игры.'; }
    else if (account.address !== data.game.raw) { state.className = 'bad'; state.textContent = 'Подключён НЕ кошелёк игры (' + account.address + '). Отключите его и подключите кошелёк игры.'; }
    else { state.className = 'good'; state.textContent = 'Подключён кошелёк игры.'; }
    if (data) render();
  }
  function loadTonConnect() {
    tcLoading = tcLoading || (async () => {
      const mod = await import('/vendor/tonconnect-ui.js');
      // Its own storage (review L2): the game wallet connected here never shows up as connected on the game page.
      const storage = {
        setItem: async (key, value) => { localStorage.setItem('burmalda-admin:' + key, value); },
        getItem: async (key) => localStorage.getItem('burmalda-admin:' + key),
        removeItem: async (key) => { localStorage.removeItem('burmalda-admin:' + key); },
      };
      const connector = new mod.TonConnect({ manifestUrl: location.origin + '/tonconnect-manifest.json', storage });
      tc = new mod.TonConnectUI({ connector });
      tc.onStatusChange(() => renderWallet());
      await tc.connectionRestored;
      renderWallet();
      return tc;
    })().catch((error) => { tcLoading = null; throw error; });
    return tcLoading;
  }

  // Sends the prepared messages from the game wallet; the owner confirms in the wallet.
  async function send(prepared) {
    if (!walletOk()) throw new Error('Подключите кошелёк игры.');
    await tc.sendTransaction({
      validUntil: Math.floor(Date.now() / 1000) + 300,
      network: data.game.network,
      from: data.game.raw,
      messages: prepared.messages.map((m) => ({ address: m.address, amount: m.amount, payload: m.payload })),
    });
  }

  async function payout(item, button) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    try {
      say('Готовим перевод…');
      const prepared = await call('prepare', { id: item.id });
      say((prepared.quote ? prepared.quote + ' ' : '') + 'Подтвердите в кошельке: ' + prepared.label + '.');
      await send(prepared);
      say(prepared.steps === 'swap' ? 'Обмен отправлен. Ждём TON на кошельке игры — потом появится «Выплатить».' : 'Отправлено. Касса отметит перевод сама, когда увидит его в блокчейне.');
    } catch (error) {
      if (error.message !== 'token') say(SENT_FAIL + ' (' + (error.message || 'ошибка') + ')');
    } finally {
      busy = false;
      await load().catch(() => {});
    }
  }

  async function refund(item, button) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    try {
      const prepared = await call('refund', { id: item.id });
      say('Подтвердите в кошельке: ' + prepared.label + '.');
      await send(prepared);
      say('Возврат отправлен.');
    } catch (error) {
      if (error.message !== 'token') say(SENT_FAIL + ' (' + (error.message || 'ошибка') + ')');
    } finally {
      busy = false;
      await load().catch(() => {});
    }
  }

  // A reservation the chain has not settled in 15 minutes: the owner checks tonviewer, then clears it.
  async function clearReservation(what, id, button) {
    if (!confirm('Вы проверили в tonviewer исходящие переводы кошелька игры, и этого перевода там НЕТ? Тогда кнопка появится снова. Если перевод есть — нажмите «Отмена» и подождите, касса отметит его сама.')) return;
    button.disabled = true;
    try {
      await call('clear', { what: what, id: id });
      say('Отметка снята — можно отправить снова.');
    } catch (error) {
      if (error.message !== 'token') say(error.message);
    }
    await load().catch(() => {});
  }

  function planRow(plan, onClick, id) {
    const actions = el('div', 'row');
    if (!plan) return actions;
    if (plan.state === 'ready') {
      const button = el('button', 'primary', plan.label);
      button.type = 'button';
      button.disabled = !walletOk() || busy;
      if (!walletOk()) button.title = 'Подключите кошелёк игры';
      button.addEventListener('click', () => onClick(button));
      actions.append(button);
    }
    (plan.clear || []).forEach((what) => {
      const clear = el('button', '', 'Я проверил в tonviewer — ' + (what === 'swap' ? 'обмена' : what === 'refund' ? 'возврата' : 'перевода') + ' нет');
      clear.type = 'button';
      clear.addEventListener('click', () => clearReservation(what, id, clear));
      actions.append(clear);
    });
    if (plan.text) actions.append(el('span', plan.state === 'blocked' || plan.state === 'stuck' ? 'bad' : 'muted', plan.text));
    return actions;
  }

  function withdrawalCard(item) {
    const card = el('div', 'card' + (item.status === 'requested' ? '' : ' done'));
    const top = el('div', 'row');
    top.append(el('span', 'amount', money(item.amount_to_send || item.amount, item.currency)), el('span', 'status ' + item.status, STATUS[item.status] || item.status));
    top.append(el('span', 'muted', (item.kind === 'payout' ? 'выплата за раунд #' + item.round_id : 'вывод') + ' · с баланса ' + money(item.amount, item.currency)
      + (item.fee && item.fee !== '0' ? ', комиссия сети ' + money(item.fee, item.currency) + ' остаётся игре' : '')));
    top.append(el('span', 'muted', ago(Date.now() - Date.parse(item.created_at)) + ' назад · ' + new Date(item.created_at).toLocaleString('ru-RU')));
    card.append(top);
    card.append(el('div', '', 'Ник: ' + item.nickname + ' · профиль ' + String(item.account_id).slice(0, 8)));
    card.append(el('div', 'wallet', item.destination_friendly || item.destination));
    const age = el('div', 'row');
    age.append(el('span', 'muted', 'Кошелёк привязан за ' + ago(item.wallet_age_ms) + ' до заявки'));
    if (item.fresh_wallet) age.append(el('span', 'flag', 'МЕНЬШЕ 24 Ч — проверьте!'));
    card.append(age);
    if (item.usdt_micro && item.usdt_micro !== '0') {
      card.append(el('div', 'muted', 'USDT раунда: ' + money(item.usdt_micro, 'USDT') + (item.swap_tx_hash ? ' — обменян (tx ' + item.swap_tx_hash + ')' : ' — ещё не обменян')));
    }
    if (item.status === 'sent' && item.tx_hash) card.append(el('div', 'wallet', 'tx: ' + item.tx_hash));
    if (item.status === 'requested') {
      const actions = planRow(item.plan, (button) => payout(item, button), item.id);
      const reject = el('button', 'danger', 'Отклонить');
      reject.type = 'button';
      reject.addEventListener('click', () => {
        if (confirm('Отклонить заявку на ' + money(item.amount, item.currency) + '? Вся сумма вернётся игроку на баланс (в TON). Если вы уже отправили перевод — не отклоняйте.')) decide({ id: item.id }, [reject]);
      });
      actions.append(reject);
      card.append(actions);
    }
    return card;
  }

  function unidentifiedCard(item) {
    const card = el('div', 'card');
    const top = el('div', 'row');
    top.append(el('span', 'amount', money(item.value, item.currency)));
    top.append(el('span', 'muted', new Date(item.seen_at).toLocaleString('ru-RU') + ' · ' + why(item)));
    card.append(top);
    card.append(el('div', 'wallet', 'От: ' + (item.sender_friendly || 'отправитель не записан (перевод до 025)')));
    if (item.comment) card.append(el('div', 'muted', 'Комментарий: ' + item.comment));
    card.append(planRow(item.plan, (button) => refund(item, button), item.id));
    return card;
  }

  function reviewCard(item) {
    const card = el('div', 'card');
    card.append(el('div', 'amount', 'Раунд #' + item.round_id + ' · приз ' + money(item.winnings, item.currency)));
    card.append(el('div', '', 'Песчинка #' + item.winner_grain + (item.nickname ? ' · ' + item.nickname : '') + ' · банк ' + money(item.pot, item.currency) + ' · комиссия ' + money(item.commission, item.currency)));
    card.append(el('div', 'muted', 'Причина: ' + noteText(item.note)));
    return card;
  }

  // The till: what the game wallet holds (USDT ≈ TON at the game's rate) against what players are owed.
  function renderTill() {
    const till = $('till');
    const cash = data.cash || {};
    const rate = data.ton_usd_rate && Number(data.ton_usd_rate.rate);
    const ton = data.game.ton_nanoton == null ? null : BigInt(data.game.ton_nanoton);
    const usdt = data.game.usdt_micro == null ? null : BigInt(data.game.usdt_micro);
    const usdtAsTon = usdt != null && rate > 0 ? BigInt(Math.floor(Number(usdt) * 1000 / rate)) : null;
    const owed = BigInt(cash.balances_nanoton || '0') + BigInt(cash.pending_nanoton || '0');
    const box = (title, value, note, className) => {
      const div = el('div');
      div.append(el('span', 'muted', title), el('b', className || '', value));
      if (note) div.append(el('span', 'muted', note));
      return div;
    };
    const have = ton == null ? null : ton + (usdtAsTon || 0n);
    till.replaceChildren(
      box('TON на кошельке игры', ton == null ? '?' : short(ton, 'TON')),
      box('USDT на кошельке игры', usdt == null ? '?' : short(usdt, 'USDT'), usdtAsTon == null ? '' : '≈ ' + short(usdtAsTon, 'TON') + ' по курсу ' + String(rate).replace('.', ',') + ' $/TON'),
      box('Должны игрокам', short(owed, 'TON'), 'балансы ' + short(cash.balances_nanoton || '0', 'TON') + ' + к выплате ' + short(cash.pending_nanoton || '0', 'TON')),
      box(have == null ? 'Хватает?' : have >= owed ? 'Хватает' : 'НЕ ХВАТАЕТ', have == null ? '?' : (have >= owed ? '+' : '−') + short(have >= owed ? have - owed : owed - have, 'TON'),
        'TON + USDT≈TON против долга', have == null ? '' : have >= owed ? 'good' : 'bad'),
    );
    if (cash.usdt_to_swap_micro && cash.usdt_to_swap_micro !== '0') till.append(box('USDT ждёт обмена (по выплатам)', short(cash.usdt_to_swap_micro, 'USDT')));
  }

  function render() {
    $('gameAddress').textContent = data.game.address;
    renderTill();
    $('withdrawals').replaceChildren(...(data.withdrawals.length ? data.withdrawals.map(withdrawalCard) : [el('p', '', 'Заявок нет.')]));
    $('reviews').replaceChildren(...(data.reviews.length ? data.reviews.map(reviewCard) : [el('p', '', 'Нечего разбирать.')]));
    const dust = data.dust > 0 ? [el('p', 'muted', 'И ещё мелких (меньше 0,01 TON или 0,01 USDT): ' + data.dust + ' — возврат стоит дороже, их не трогаем.')] : [];
    $('unidentified').replaceChildren(...(data.unidentified.length ? data.unidentified.map(unidentifiedCard) : [el('p', '', 'Таких нет.')]), ...dust);
  }

  async function decide(body, buttons) {
    buttons.forEach((button) => { button.disabled = true; });
    try {
      await call('reject', body);
      say('Заявка отклонена, деньги вернулись игроку.');
      await load();
    } catch (error) {
      if (error.message !== 'token') say(error.message);
      buttons.forEach((button) => { button.disabled = false; });
    }
  }

  async function load() {
    data = await call('overview');
    $('login').hidden = true;
    $('panel').hidden = false;
    render();
    renderWallet();
  }

  // While the page is open it re-reads every 15 s: «отправлено», the TON of a swap, appear by themselves.
  setInterval(() => {
    if (token && !busy && !document.hidden && !$('panel').hidden) load().catch(() => {});
  }, 15000);

  $('connect').addEventListener('click', async () => {
    try { const ui = await loadTonConnect(); await ui.openModal(); }
    catch (error) { say('TON Connect не загрузился: ' + (error.message || error)); }
  });
  $('disconnect').addEventListener('click', () => { if (tc) tc.disconnect().catch(() => {}); });
  $('login').addEventListener('submit', (event) => {
    event.preventDefault();
    token = $('token').value.trim();
    try { sessionStorage.setItem(KEY, token); } catch (e) { /* optional */ }
    $('token').value = '';
    load().catch((error) => { if (error.message !== 'token') say(error.message); });
  });
  $('reload').addEventListener('click', () => { load().catch((error) => { if (error.message !== 'token') say(error.message); }); });
  $('logout').addEventListener('click', () => showLogin(''));

  if (token) load().catch((error) => { if (error.message !== 'token') { $('panel').hidden = false; say(error.message); } });
  else showLogin('');
  loadTonConnect().catch(() => {});
})();
`;
