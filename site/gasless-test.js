// TEST ONLY — site/gasless-test.html: can a player with USDT and zero TON pay 1 USDT
// through TON Connect signMessage + TonAPI's gasless relayer (worker/gasless.js)?
// The payment is a normal USDT top-up (/api/account/topup: the payment id is the
// comment), so the normal wallet scan credits it. «Обычная оплата» is the game's
// usual sendTransaction path, for comparison. Every error is written out as is.
import { getSupabaseClient } from './supabase-client.js';
import { createTonConnect } from './account.js';
import { formatUsdt } from './ton.js';

const AMOUNT_MICRO = '1000000'; // 1 USDT
const MAINNET = '-239';
const $ = (id) => document.getElementById(id);

function log(text, kind = '') {
  const line = document.createElement('div');
  if (kind) line.className = kind;
  line.textContent = `${new Date().toLocaleTimeString('ru-RU')}  ${text}`;
  $('log').append(line);
  $('log').scrollTop = $('log').scrollHeight;
}

let client = null;
// Same-origin Worker call with this session's token; a refusal throws with the server's words.
async function post(path, body = {}, timeoutMs = 20000) {
  const { data } = await client.auth.getSession();
  const token = data?.session?.access_token;
  if (!token) throw Object.assign(new Error('Нет сессии: войдите в профиль на главной странице этого сайта.'), { code: 'AUTH_REQUIRED' });
  let response;
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw Object.assign(new Error(`Нет ответа от сервера (${error.name}).`), { code: 'NETWORK' });
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw Object.assign(new Error(payload?.message || `HTTP ${response.status}`), { code: payload?.code ?? `HTTP_${response.status}`, payload });
  }
  return payload;
}

const describe = (error) => [error?.code, error?.name && error.name !== 'Error' ? error.name : null, error?.message || String(error)]
  .filter(Boolean).join(' · ');

const ton = createTonConnect({
  api: post,
  showToast: (text) => log(text, 'bad'),
  onSignedIn: () => {},
});

let balance = null;
async function readProfile() {
  const profile = await post('/api/account/profile');
  if (profile?.signed_in !== true) {
    $('profile').textContent = 'не вошли — войдите на главной странице этого сайта и обновите эту';
    $('profile').className = 'bad';
    return null;
  }
  $('profile').textContent = `${profile.nickname} (вход: ${profile.via ?? '—'})`;
  $('profile').className = 'ok';
  balance = BigInt(profile.usdt_balance ?? '0');
  $('balance').textContent = `${formatUsdt(balance, { max: 6 })} USDT`;
  return profile;
}

function showWallet() {
  const wallet = ton.wallet();
  const features = wallet?.device?.features ?? [];
  const sign = features.find((feature) => typeof feature === 'object' && feature?.name === 'SignMessage');
  $('walletName').textContent = wallet ? (wallet.name ?? wallet.appName ?? wallet.device?.appName ?? '?') : '—';
  $('walletApp').textContent = wallet
    ? `${wallet.device?.appName ?? '?'} ${wallet.device?.appVersion ?? ''} · ${wallet.device?.platform ?? '?'}${wallet.provider ? ` · ${wallet.provider}` : ''}`
    : '—';
  $('walletAddress').textContent = wallet?.account?.address ?? '—';
  $('walletKey').textContent = wallet?.account?.publicKey ?? (wallet ? 'нет (кошелёк не дал publicKey)' : '—');
  $('walletSign').textContent = !wallet ? '—' : sign ? `да (maxMessages ${sign.maxMessages ?? '?'})` : 'нет — кошелёк не объявил SignMessage';
  $('walletSign').className = !wallet ? '' : sign ? 'ok' : 'bad';
  $('walletFeatures').textContent = wallet
    ? features.map((feature) => (typeof feature === 'string' ? feature : feature?.name)).filter(Boolean).join(', ') || '(пусто)'
    : '—';
  $('disconnect').disabled = !wallet;
  return { wallet, sign };
}

async function connect() {
  log('Открываем выбор кошелька…');
  const connected = await ton.ensureWallet();
  const { wallet, sign } = showWallet();
  if (!connected || !wallet) { log('Кошелёк не подключён.', 'bad'); return null; }
  log(`Подключён: ${wallet.name ?? wallet.device?.appName}; signMessage: ${sign ? 'объявлен' : 'НЕ объявлен'}.`, sign ? 'ok' : 'warn');
  return wallet;
}

async function createTopup(wallet) {
  const payment = await post('/api/account/topup', { currency: 'usdt', amount_micro: AMOUNT_MICRO, from: wallet.account.address });
  $('paymentId').textContent = payment.payment_id;
  log(`Пополнение создано: ${payment.payment_id} (комментарий перевода = этот номер).`);
  return payment;
}

function showTx(address, hash) {
  const box = $('txLink');
  box.textContent = '';
  const link = document.createElement('a');
  link.href = `https://tonviewer.com/${encodeURIComponent(address)}`;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = 'кошелёк в tonviewer';
  box.append(link);
  if (hash) box.append(` · хэш внешнего сообщения: ${hash}`);
}

// After a transfer: the balance read every 10 s for 5 minutes.
let watching = null;
function watchBalance() {
  if (watching) clearInterval(watching);
  const before = balance ?? 0n;
  let left = 30;
  log('Ждём зачисления (сканер раз в минуту)…');
  watching = setInterval(async () => {
    left -= 1;
    try {
      await readProfile();
      if (balance !== null && balance > before) {
        log(`Зачислено: +${formatUsdt(balance - before, { max: 6 })} USDT.`, 'ok');
        clearInterval(watching);
        watching = null;
        return;
      }
    } catch (error) {
      log(`Профиль не прочитан: ${describe(error)}`, 'warn');
    }
    if (left <= 0) {
      log('За 5 минут не зачислилось — проверьте транзакцию по ссылке.', 'warn');
      clearInterval(watching);
      watching = null;
    }
  }, 10000);
}

async function payGasless() {
  const wallet = ton.wallet() ?? await connect();
  if (!wallet) return;
  if (!wallet.account?.publicKey) { log('Кошелёк не дал publicKey — gasless невозможен.', 'bad'); return; }
  if (!showWallet().sign) log('Кошелёк НЕ объявил SignMessage — пробуем всё равно, чтобы увидеть его ответ.', 'warn');

  const payment = await createTopup(wallet);
  log('Спрашиваем TonAPI (estimate)…');
  const estimate = await post('/api/gasless/estimate', {
    payment_id: payment.payment_id, from: wallet.account.address, public_key: wallet.account.publicKey,
  }, 30000);
  if (estimate.note) log(estimate.note, 'warn');
  $('commission').textContent = `${formatUsdt(estimate.fee_transfer_micro, { max: 6 })} USDT (TonAPI commission: ${estimate.commission_micro ?? '?'} micro, протокол ${estimate.protocol_name ?? '?'})`;
  log(`Релейер вернул ${estimate.messages.length} сообщ.: наш перевод ${formatUsdt(estimate.amount_micro)} USDT → ${estimate.checks.our_transfer_to} с комментарием ${estimate.payment_id} (не изменён) + комиссия ${formatUsdt(estimate.fee_transfer_micro, { max: 6 })} USDT → релейеру.`, 'ok');

  log('Подпишите в кошельке (signMessage, кошелёк ничего не отправляет сам)…');
  let signed;
  try {
    signed = await ton.signMessage({ validUntil: estimate.valid_until, network: MAINNET, messages: estimate.messages });
  } catch (error) {
    log(`Кошелёк не подписал: ${describe(error)}`, 'bad');
    log('Деньги не ушли. Номер платежа останется неоплаченным — это нормально.');
    return;
  }
  if (!signed?.internalBoc) { log(`Кошелёк ответил без internalBoc: ${JSON.stringify(signed).slice(0, 300)}`, 'bad'); return; }
  log(`Подписано (traceId ${signed.traceId ?? '—'}). Отправляем через релейер…`);
  const sent = await post('/api/gasless/send', { public_key: wallet.account.publicKey, internal_boc: signed.internalBoc }, 60000);
  log(`TonAPI принял: протокол ${sent.protocol_name ?? '?'}, внешнее сообщение ${sent.external_hash ?? '?'}.`, 'ok');
  showTx(wallet.account.address, sent.external_hash);
  watchBalance();
}

async function payNormal() {
  const wallet = ton.wallet() ?? await connect();
  if (!wallet) return;
  const payment = await createTopup(wallet);
  const { message } = payment;
  log(`Обычная оплата: подтвердите в кошельке (прикладывается ${Number(message.amount_nanoton) / 1e9} TON на газ)…`);
  try {
    await ton.send({
      validUntil: Math.floor(Date.now() / 1000) + 600,
      messages: [{ address: message.address, amount: message.amount_nanoton, payload: message.payload }],
    });
  } catch (error) {
    log(`Кошелёк не отправил: ${describe(error)}`, 'bad');
    return;
  }
  log('Кошелёк отправил перевод.', 'ok');
  showTx(wallet.account.address, null);
  watchBalance();
}

function guard(button, task) {
  button.addEventListener('click', async () => {
    const buttons = ['connect', 'gasless', 'normal', 'disconnect'].map($);
    buttons.forEach((each) => { each.disabled = true; });
    try {
      await task();
    } catch (error) {
      log(`Ошибка: ${describe(error)}`, 'bad');
      if (error?.payload?.relayer_messages) log(JSON.stringify(error.payload.relayer_messages).slice(0, 1500));
    } finally {
      buttons.forEach((each) => { each.disabled = false; });
      showWallet();
    }
  });
}

async function start() {
  try {
    client = await getSupabaseClient();
    if (!await readProfile()) return;
  } catch (error) {
    $('profile').textContent = describe(error);
    $('profile').className = 'bad';
    return;
  }
  guard($('connect'), connect);
  guard($('disconnect'), async () => { await ton.disconnect(); log('Кошелёк отключён.'); });
  guard($('gasless'), payGasless);
  guard($('normal'), payNormal);
  ['connect', 'gasless', 'normal'].forEach((id) => { $(id).disabled = false; });
  // Pick up a wallet already connected in this browser (the game's page shares it).
  await ton.restore();
  showWallet();
  log('Готово. Нужен кошелёк W5 с ≥ 1,1 USDT (сеть TON); TON на нём может быть 0.');
}

void start();
