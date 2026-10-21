import {
  UUID_RE, callRpc, gatewayConfigured, gatewayNotConfigured, json, logDependencyFailure, readBody, rpcRefusal, upstreamUnavailable,
} from './shared.js';
import { withSecurityHeaders } from './security-headers.js';
import { friendlyAddress } from './withdrawals.js';
import { USDT_MASTER } from './jetton.js';

// The owner's page (migrations 019, 025): withdrawal requests to send from the
// owner's wallet, unidentified incoming transfers to send back, and rounds
// whose payout needs a person. Nothing here marks money as sent or credits
// anyone: the wallet scan (worker/payments.js) sees the transfers on chain. Served only when the ADMIN_TOKEN secret
// is set (32+ characters); otherwise every /admin path is a plain 404.
// The page itself holds no data: it asks /admin/api/* with the token as a
// Bearer header (missing → 404, wrong → 403). Rate-limited like /api.
const FRESH_WALLET_MS = 24 * 60 * 60 * 1000;

export const adminConfigured = (env) => typeof env.ADMIN_TOKEN === 'string' && env.ADMIN_TOKEN.length >= 32;

const notFound = () => json({ code: 'NOT_FOUND', message: 'Not found' }, 404);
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

// A Tonkeeper transfer link with the amount and the comment that tells the
// wallet scan what this transfer settles ('w:<withdrawal id>' or 'r:<transfer id>', 025).
// USDT (026): Tonkeeper's jetton transfer, ton://transfer/<to>?jetton=<master>&amount=<micro-USDT>&text=…
// (amount in the jetton's units; Tonkeeper puts the text into the forward
// payload, which the scan reads). TON: the plain ton://transfer of 025.
// https://app.tonkeeper.com/transfer/… is the same link for a browser without the ton: handler.
function transferUrl(to, amount, comment, currency, base = 'ton://transfer/') {
  if (!to || !/^\d{1,20}$/.test(amount ?? '')) return null;
  const jetton = currency === 'USDT' ? `jetton=${USDT_MASTER}&` : '';
  return `${base}${to}?${jetton}amount=${amount}&text=${encodeURIComponent(comment)}`;
}
const WEB = 'https://app.tonkeeper.com/transfer/';

// A withdrawal row for the owner: the wallet as Tonkeeper shows it, a
// transfer link with the amount and 'w:<id>', and how old the wallet link was.
function forOwner(item) {
  const destination = friendlyAddress(item.destination);
  const walletAgeMs = Date.parse(item.created_at) - Date.parse(item.wallet_linked_at);
  const open = item.status === 'requested';
  return {
    ...item,
    destination_friendly: destination,
    // What is sent: the request minus the game's network fee (026); TON requests before 026 have no fee.
    transfer_url: open ? transferUrl(destination, item.amount_to_send ?? item.amount, `w:${item.id}`, item.currency) : null,
    transfer_web_url: open ? transferUrl(destination, item.amount_to_send ?? item.amount, `w:${item.id}`, item.currency, WEB) : null,
    wallet_age_ms: Number.isFinite(walletAgeMs) ? walletAgeMs : null,
    fresh_wallet: !Number.isFinite(walletAgeMs) || walletAgeMs < FRESH_WALLET_MS,
  };
}

// An unidentified incoming transfer: one way out, back to the sender with 'r:<id>', in its own currency.
function unidentifiedForOwner(item) {
  const sender = typeof item.sender === 'string' ? friendlyAddress(item.sender) : null;
  const ok = /^\d{1,18}$/.test(item.id ?? '');
  return {
    ...item,
    sender_friendly: sender,
    refund_url: ok ? transferUrl(sender, item.value, `r:${item.id}`, item.currency) : null,
    refund_web_url: ok ? transferUrl(sender, item.value, `r:${item.id}`, item.currency, WEB) : null,
  };
}

async function ownerRpc(env, token, name, args, shape = (body) => body) {
  let result;
  try {
    result = await callRpc(env, name, args);
  } catch (error) {
    logDependencyFailure(`supabase.${name}`, error, [token, env.SAND_WORKER_SECRET]);
    return upstreamUnavailable();
  }
  if (result.ok) return json(shape(result.body), 200, PRIVATE_HEADERS);
  const refusal = rpcRefusal(result);
  if (refusal) return refusal;
  logDependencyFailure(`supabase.${name}`, new Error(`HTTP ${result.status}`), [token, env.SAND_WORKER_SECRET]);
  return upstreamUnavailable();
}

async function adminApi(request, env, action) {
  // No «sent» action (025): only the blockchain marks a withdrawal sent.
  if (!['overview', 'reject'].includes(action)) return notFound();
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

  if (action === 'overview') {
    return ownerRpc(env, token, 'admin_overview', {}, (data) => ({
      withdrawals: Array.isArray(data?.withdrawals) ? data.withdrawals.map(forOwner) : [],
      reviews: Array.isArray(data?.reviews) ? data.reviews : [],
      unidentified: Array.isArray(data?.unidentified) ? data.unidentified.map(unidentifiedForOwner) : [],
      dust: Number.isInteger(data?.dust) ? data.dust : 0,
      ton_usd_rate: data?.ton_usd_rate && typeof data.ton_usd_rate === 'object' ? data.ton_usd_rate : null,
    }));
  }

  const id = body?.id;
  if (typeof id !== 'string' || !UUID_RE.test(id)) return json({ code: 'INVALID_ID', message: 'Нет такой заявки.' }, 400);
  return ownerRpc(env, token, 'admin_reject_withdrawal', { p_withdrawal_id: id.toLowerCase() });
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
    button, .btn { font: inherit; font-weight: 700; border: 2px solid var(--yellow); background: transparent; color: var(--yellow); padding: 6px 12px; cursor: pointer; text-decoration: none; display: inline-block; white-space: nowrap; }
    button.primary, .btn.primary { background: var(--yellow); color: var(--bg); }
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
    code { color: var(--yellow); }
    .muted { color: var(--dim); font-size: 13px; }
    #msg { min-height: 1.4em; color: var(--yellow); }
  </style>
</head>
<body>
  <main>
    <h1>КАССА БУРМАЛДЫ</h1>
    <p>USDT отправляете вы сами из кошелька игры — по кнопке, с готовой суммой и комментарием. Отмечать ничего не нужно: касса сама видит перевод в блокчейне. На кошельке игры держите немного TON на комиссию сети (≈0,05 TON за перевод USDT).</p>
    <form id="login" class="row" hidden>
      <input id="token" type="password" autocomplete="current-password" placeholder="ADMIN_TOKEN" size="40" required>
      <button class="primary" type="submit">Войти</button>
    </form>
    <div id="panel" hidden>
      <div class="row"><button id="reload" type="button">Обновить</button><button id="logout" type="button">Выйти</button></div>
      <p id="msg" role="status"></p>
      <h2>Заявки на вывод</h2>
      <p class="muted">«Открыть в Tonkeeper» — USDT, адрес, сумма к отправке (заявка минус комиссия сети, её платит игрок) и комментарий <code>w:…</code> уже вписаны. Проверьте в Tonkeeper, что это USDT и сумма та же; ничего не меняйте: по комментарию касса узнаёт перевод и сама ставит «отправлено» (1–2 минуты). Не открылось — «Через браузер». Заявки в TON (до перехода на USDT) отправляются в TON.</p>
      <div id="withdrawals"></div>
      <h2>Неопознанные переводы</h2>
      <p class="muted">Пришли без платежа и не с кошелька игрока, или меньше минимума (1 USDT). Никому не зачисляются — только назад отправителю, в той же валюте (USDT — в USDT, TON — в TON), с комментарием <code>r:…</code>. Деньги с биржи лучше сначала уточнить: возврат на адрес биржи может потеряться.</p>
      <div id="unidentified"></div>
      <h2>Курс TON</h2>
      <p class="muted">Пополнения в TON зачисляются в USDT сразу, по последнему надёжному курсу TON/USD (два источника сошлись в пределах 2 %; касса обновляет его каждую минуту). Курс записывается у каждого перевода.</p>
      <p id="tonRate"></p>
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

  // Amounts come in the currency's own unit: micro-USDT (6 decimals) or nanoTON (9).
  const money = (units, currency) => {
    const digits = currency === 'TON' ? 9 : 6;
    const one = 10n ** BigInt(digits);
    const value = BigInt(units || '0');
    const fraction = (value % one).toString().padStart(digits, '0').replace(/0+$/, '');
    return (value / one).toLocaleString('ru-RU') + (fraction ? ',' + fraction : '') + ' ' + (currency === 'TON' ? 'TON' : 'USDT');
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
  const STATUS = { requested: 'ждём перевод в блокчейне', sent: 'отправлено', rejected: 'отклонено, деньги вернулись' };
  const WHY = { unmatched: 'без платежа, кошелёк ни к кому не привязан', failed: 'ошибка при зачислении' };
  const why = (item) => (/^below minimum/.test(item.note || '') ? 'меньше минимума пополнения' : WHY[item.status] || item.note || '—');
  const NOTES = { 'winning grain has no owner': 'у выигравшей песчинки нет хозяина', 'winning grain not found': 'выигравшая песчинка не найдена' };
  // 019: an owner 017 only guessed is not paid automatically; the guessed profile is in the note.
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
    const data = await response.json().catch(() => null);
    if (response.status === 403 || response.status === 404) { showLogin('Неверный токен.'); throw new Error('token'); }
    if (!response.ok) throw new Error((data && data.message) || 'Ошибка ' + response.status);
    return data;
  }

  function withdrawalCard(item) {
    const card = el('div', 'card' + (item.status === 'requested' ? '' : ' done'));
    const top = el('div', 'row');
    top.append(el('span', 'amount', money(item.amount_to_send || item.amount, item.currency)), el('span', 'status ' + item.status, STATUS[item.status] || item.status));
    if (item.fee && item.fee !== '0') top.append(el('span', 'muted', 'к отправке; с баланса ' + money(item.amount, item.currency) + ', комиссия сети ' + money(item.fee, item.currency) + ' остаётся игре'));
    top.append(el('span', 'muted', 'заявка ' + ago(Date.now() - Date.parse(item.created_at)) + ' назад · ' + new Date(item.created_at).toLocaleString('ru-RU')));
    card.append(top);
    card.append(el('div', '', 'Ник: ' + item.nickname + ' · профиль ' + String(item.account_id).slice(0, 8)));
    card.append(el('div', 'wallet', item.destination_friendly || item.destination));
    const age = el('div', 'row');
    age.append(el('span', 'muted', 'Кошелёк привязан за ' + ago(item.wallet_age_ms) + ' до заявки'));
    if (item.fresh_wallet) age.append(el('span', 'flag', 'МЕНЬШЕ 24 Ч — проверьте!'));
    card.append(age);
    if (item.status === 'sent' && item.tx_hash) card.append(el('div', 'wallet', 'tx: ' + item.tx_hash));
    if (item.status === 'requested') {
      const actions = el('div', 'row');
      if (item.transfer_url) {
        const link = el('a', 'btn primary', 'Открыть в Tonkeeper');
        link.href = item.transfer_url;
        actions.append(link);
      }
      if (item.transfer_web_url) {
        const web = el('a', 'btn', 'Через браузер');
        web.href = item.transfer_web_url;
        web.target = '_blank';
        web.rel = 'noopener noreferrer';
        actions.append(web);
      }
      const reject = el('button', 'danger', 'Отклонить');
      reject.type = 'button';
      reject.addEventListener('click', () => {
        if (confirm('Отклонить заявку на ' + money(item.amount, item.currency) + '? Вся сумма вернётся игроку на баланс (в USDT). Если вы уже отправили перевод — не отклоняйте.')) decide({ id: item.id }, [reject]);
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
    if (item.refund_url) {
      const link = el('a', 'btn primary', 'Вернуть отправителю');
      link.href = item.refund_url;
      const actions = el('div', 'row');
      actions.append(link);
      if (item.refund_web_url) {
        const web = el('a', 'btn', 'Через браузер');
        web.href = item.refund_web_url;
        web.target = '_blank';
        web.rel = 'noopener noreferrer';
        actions.append(web);
      }
      card.append(actions);
    }
    return card;
  }

  function reviewCard(item) {
    const card = el('div', 'card');
    card.append(el('div', 'amount', 'Раунд #' + item.round_id + ' · приз ' + money(item.winnings, item.currency)));
    card.append(el('div', '', 'Песчинка #' + item.winner_grain + (item.nickname ? ' · ' + item.nickname : '') + ' · банк ' + money(item.pot, item.currency) + ' · комиссия ' + money(item.commission, item.currency)));
    card.append(el('div', 'muted', 'Причина: ' + noteText(item.note)));
    return card;
  }

  async function decide(body, buttons) {
    buttons.forEach((button) => { button.disabled = true; });
    try {
      await call('reject', body);
      $('msg').textContent = 'Заявка отклонена, деньги вернулись игроку.';
      await load();
    } catch (error) {
      if (error.message !== 'token') $('msg').textContent = error.message;
      buttons.forEach((button) => { button.disabled = false; });
    }
  }

  async function load() {
    const data = await call('overview');
    $('login').hidden = true;
    $('panel').hidden = false;
    const list = $('withdrawals');
    list.replaceChildren(...(data.withdrawals.length ? data.withdrawals.map(withdrawalCard) : [el('p', '', 'Заявок нет.')]));
    const reviews = $('reviews');
    reviews.replaceChildren(...(data.reviews.length ? data.reviews.map(reviewCard) : [el('p', '', 'Нечего разбирать.')]));
    const strangers = $('unidentified');
    const dust = data.dust > 0 ? [el('p', 'muted', 'И ещё мелких (меньше 0,01 TON или 0,01 USDT): ' + data.dust + ' — возврат стоит дороже, их не трогаем.')] : [];
    strangers.replaceChildren(...(data.unidentified.length ? data.unidentified.map(unidentifiedCard) : [el('p', '', 'Таких нет.')]), ...dust);
    const rate = data.ton_usd_rate;
    $('tonRate').textContent = rate ? '1 TON = ' + String(rate.rate).replace('.', ',') + ' USDT · обновлён ' + new Date(rate.at).toLocaleString('ru-RU')
      + (Array.isArray(rate.sources) ? ' · ' + rate.sources.join(', ') : '') : '—';
  }

  // While the page is open, it re-reads every 30 s: «отправлено» appears by itself.
  setInterval(() => {
    if (token && !document.hidden && !$('panel').hidden) load().catch(() => {});
  }, 30000);

  $('login').addEventListener('submit', (event) => {
    event.preventDefault();
    token = $('token').value.trim();
    try { sessionStorage.setItem(KEY, token); } catch (e) { /* optional */ }
    $('token').value = '';
    load().catch((error) => { if (error.message !== 'token') $('msg').textContent = error.message; });
  });
  $('reload').addEventListener('click', () => { load().catch((error) => { if (error.message !== 'token') $('msg').textContent = error.message; }); });
  $('logout').addEventListener('click', () => showLogin(''));

  if (token) load().catch((error) => { if (error.message !== 'token') { $('panel').hidden = false; $('msg').textContent = error.message; } });
  else showLogin('');
})();
`;
