// Player profile: sign-in (Telegram, TON wallet, Google), nickname, the one
// balance (TON, again since migration 027) and its top-ups (TON, USDT credited as TON, Stars). The balance lives in the database; this module
// shows it and asks the Worker to change it. Nothing here is rendered as HTML.
import { SUPABASE_BROWSER_URL, SUPABASE_PUBLISHABLE_KEY } from './supabase-config.js';
import { createTonConnect } from './account.js';
import { NANO, formatMoney, formatTon, formatUsdt, micro, nano, parseTon, parseUsdt } from './ton.js';
import { grainsWord } from './shop.js';

const $ = (id) => document.getElementById(id);
const POLL_MS = 5000;
// A top-up still on its way after the dialog was closed: a slow poll for a while (audit H4).
const SLOW_POLL_MS = 12000;
const PENDING_MAX_MS = 15 * 60 * 1000;
const TRANSFER_VALID_SECONDS = 600;
const OAUTH_KEY = 'sand-jar:oauth';
const TELEGRAM_WIDGET = 'https://telegram.org/js/telegram-widget.js?22';
const VIA = { telegram: 'Telegram', ton: 'Кошелёк', google: 'Google' };
const REAUTH_TEXT = 'Чтобы привязать новый способ входа, войдите заново: выйдите из профиля и войдите снова — после входа на привязку есть 10 минут.';
const LINK_ERRORS = {
  REAUTH_REQUIRED: REAUTH_TEXT,
  IDENTITY_TAKEN: 'Этот Google уже привязан к другому профилю.',
};
const CONFIRM_MS = 4000;
const WITHDRAW_STATUS = { requested: 'ждёт отправки', sent: 'отправлено', rejected: 'отклонено, деньги вернулись на баланс' };
const PAYOUT_STATUS = { requested: 'ждёт отправки на ваш кошелёк', sent: 'выплачено', rejected: 'отменено, приз на балансе' };
const WITHDRAW_MIN_FALLBACK = 100000000n;
const WITHDRAW_FEE_FALLBACK = 10000000n;
// Test coins (migrations 022, 027): at most 10 TON at a time.
const TEST_TOPUP_MAX = 10n * NANO;
const TEST_AMOUNTS = ['500000000', '1000000000', '5000000000'];
const GAS_TEXT = 'Нужно немного TON на комиссию сети — до 0,05 TON, лишнее вернётся.';

// What a player types ("0,5", "2", "1.25") -> nanoTON / micro-USDT, or null (site/ton.js).
export { parseTon, parseUsdt };

// "Letters" that draw nothing or are drawn 3–4 letters wide (audit2 M5), and
// the feed's own words. Same lists as worker/shared.js.
export const NICKNAME_BLOCKED = /[\u115F\u1160\u3164\uFFA0\uFDF0-\uFDFF]|\p{Script=Cuneiform}|\p{Script=Egyptian_Hieroglyphs}/u;
export const NICKNAME_RESERVED = new Set(['ваша песчинка', 'я', 'вы']);
// What the database refuses too (migration 017): invisible, direction-changing and control characters.
const NICKNAME_INVISIBLE = /\p{Cc}|[\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/u;

// Same rule as the Worker: 2–20 letters, digits, spaces, "_", "-" or ".".
export function cleanNickname(value) {
  const nick = String(value ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');
  const length = Array.from(nick).length;
  if (length < 2 || length > 20 || !/^[\p{L}\p{N} _.-]+$/u.test(nick) || !/[\p{L}\p{N}]/u.test(nick)) return null;
  if (NICKNAME_BLOCKED.test(nick) || NICKNAME_RESERVED.has(nick.toLowerCase())) return null;
  return nick;
}

// How the feed shows someone else's nickname: one written before these rules
// (invisible, mirrored, very wide, or «Ваша песчинка») is shown as «Игрок».
export function shownNickname(value) {
  const nick = String(value ?? '');
  return !nick.trim() || NICKNAME_BLOCKED.test(nick) || NICKNAME_INVISIBLE.test(nick) ||
    NICKNAME_RESERVED.has(nick.trim().toLowerCase()) ? 'Игрок' : nick;
}

const letter = (nick) => (Array.from(String(nick ?? '').replace(/^@/, ''))[0] || '?').toUpperCase();

// `say` writes a line into the bank chat (app.js), where the game talks to the player.
export function createProfile({ client, api, config, say, signal, onChange }) {
  let profile = null; // null while unknown, { signed_in: false } for a guest
  let method = 'ton', amount = null, waiting = null, pollTimer = null, busy = false;
  // «Вывод» (migration 019): what the server said last, and a request that got
  // no clear answer (sent again with the same id, so it is never taken twice).
  let withdrawals = null, withdrawPending = null, withdrawBusy = false, withdrawalsLoading = null;

  const signedIn = () => profile?.signed_in === true;
  // nanoTON
  const balance = () => (signedIn() ? nano(profile.ton_balance) ?? 0n : 0n);
  const grainBalance = () => (profile == null ? null : signedIn() ? profile.grain_balance ?? 0 : 0);
  const starsConfig = () => config.topup?.stars ?? null;
  const tonTopup = () => config.topup?.ton ?? null;
  // USDT only for real money: no USDT in test mode.
  const usdtTopup = () => (testMode() ? null : config.topup?.usdt ?? null);
  // micro-USDT -> nanoTON at the rate the Worker gave (USD per TON), as the database credits it (rounded down).
  const usdtWorth = (value) => {
    const rate = Math.round(Number(usdtTopup()?.rate) * 1e6);
    return rate > 0 ? (value * 1000000000n) / BigInt(rate) : null;
  };

  const ton = createTonConnect({ api, showToast: say, onSignedIn: (next, linked) => signedInWith(next, linked ? 'link' : 'signin', 'ton') });

  function renderHeader() {
    const nick = signedIn() ? profile.nickname : null;
    $('balanceChip').hidden = !signedIn();
    $('tonBalance').textContent = formatTon(balance());
    $('profileNick').textContent = nick ?? 'Войти';
    $('profileAvatar').textContent = letter(nick);
  }

  // «Отвязать» asks once more before it acts (audit2 H2).
  function unlinkButton(provider) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'unlink';
    button.textContent = 'Отвязать';
    button.dataset.unlink = provider;
    let timer = null;
    button.addEventListener('click', () => {
      if (!button.dataset.confirm) {
        button.dataset.confirm = '1';
        button.textContent = 'Точно отвязать?';
        timer = setTimeout(() => { delete button.dataset.confirm; button.textContent = 'Отвязать'; }, CONFIRM_MS);
        return;
      }
      clearTimeout(timer);
      void unlink(provider);
    });
    return button;
  }

  function renderLinks() {
    const linked = new Set((profile?.identities ?? []).map((identity) => identity.provider));
    const list = $('loginLinks');
    list.replaceChildren();
    for (const [provider, name] of Object.entries(VIA)) {
      const item = document.createElement('li');
      const title = document.createElement('span');
      title.textContent = name;
      item.append(title);
      if (linked.has(provider)) {
        const mark = document.createElement('em');
        const label = profile.identities.find((identity) => identity.provider === provider)?.label;
        mark.textContent = label ? `привязан · ${label}` : 'привязан';
        item.append(mark);
        // Never the last method, nor the one this device signed in with (the server checks it too).
        if (linked.size > 1 && profile.via !== provider) item.append(unlinkButton(provider));
      } else {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Привязать';
        button.dataset.link = provider;
        button.addEventListener('click', () => { void signIn(provider, true); });
        item.append(button);
      }
      list.append(item);
    }
  }

  let testGets = null;
  function testMode() { return config.test_coins === true; }

  function selectAmount(button, label) {
    $('topupAmounts').querySelectorAll('.pack').forEach((other) => other.setAttribute('aria-pressed', String(other === button)));
    $('topupButton').disabled = false;
    $('topupButton').textContent = `ПОПОЛНИТЬ НА ${label}`.toUpperCase();
  }

  // Grains a TON amount buys, when it buys whole grains at the price (else null).
  function wholeGrains(gets) {
    const price = nano(config.grain_price_nanoton);
    return price && gets > 0n && gets % price === 0n ? Number(gets / price) : null;
  }

  // TON or USDT top-up: the player gives only the amount (owner, 17.10). The
  // limits the Worker serves; test coins are at most 10 TON.
  function limits() {
    if (method === 'usdt') {
      return { min: micro(usdtTopup()?.min_micro) ?? 1n, max: micro(usdtTopup()?.max_micro) ?? 10n ** 11n };
    }
    if (testMode()) return { min: nano(config.grain_price_nanoton) ?? 1n, max: TEST_TOPUP_MAX };
    return { min: nano(tonTopup()?.min_nanoton) ?? 500000000n, max: nano(tonTopup()?.max_nanoton) ?? 10n ** 13n };
  }
  const typed = (text) => (method === 'usdt' ? parseUsdt(text) : parseTon(text));
  const approx = (value) => {
    const worth = usdtWorth(value);
    return worth == null ? '' : ` ≈ ${formatTon(worth)} TON`;
  };
  const shown = (value) => (method === 'usdt' ? `${formatUsdt(value, { max: 6 })} USDT` : `${formatTon(value, { max: 9 })} TON`);

  function topupLabel(text) {
    $('topupButton').disabled = true;
    $('topupButton').textContent = text;
  }

  // The amount field changed (typed, or a quick button): the button says what happens.
  function amountChanged() {
    const value = typed($('topupAmount').value);
    $('topupAmounts').querySelectorAll('.pack').forEach((button) => {
      button.setAttribute('aria-pressed', String(value != null && button.dataset.units === value.toString()));
    });
    amount = null;
    const { min, max } = limits();
    if (value == null || value <= 0n) topupLabel('ВВЕДИТЕ СУММУ');
    else if (value < min) topupLabel(`МИНИМУМ ${shown(min)}`);
    else if (value > max) topupLabel(`МАКСИМУМ ${shown(max)}`);
    else {
      amount = value.toString();
      testGets = value;
      $('topupButton').disabled = false;
      $('topupButton').textContent = `ПОПОЛНИТЬ НА ${shown(value)}${method === 'usdt' ? ` (${approx(value).trim()})` : ''}${testMode() ? ' (ТЕСТ)' : ''}`;
    }
    if (method === 'usdt') usdtNote(value != null && value > 0n ? value : null);
  }

  function renderAmounts() {
    const box = $('topupAmounts');
    box.replaceChildren();
    amount = null;
    const test = testMode();
    if (method === 'usdt' && !usdtTopup()) method = 'ton';
    const typedMethod = method !== 'stars';
    topupLabel(typedMethod ? 'ВВЕДИТЕ СУММУ' : 'ВЫБЕРИТЕ СУММУ');
    for (const [id, name] of [['methodTon', 'ton'], ['methodUsdt', 'usdt'], ['methodStars', 'stars']]) {
      $(id).setAttribute('aria-pressed', String(method === name));
    }
    // USDT is real money only: no USDT method in test mode (test coins are TON).
    $('methodUsdt').hidden = !usdtTopup();
    $('topupAmountRow').hidden = !(typedMethod && (method === 'usdt' ? usdtTopup() : tonTopup() || test));
    $('topupAmountLabel').textContent = method === 'usdt' ? 'Сумма, USDT' : 'Сумма, TON';
    $('topupAmount').placeholder = method === 'usdt' ? '5' : '1';
    $('topupAmount').value = '';
    $('topupAmount').disabled = Boolean(waiting);

    // Test mode (dev site until launch): like the prototype, the packs are there even
    // without the bot, and a star is a grain at the grain price.
    const stars = starsConfig() ?? (test ? { amounts: config.packs ?? [10, 50, 100], star_price_nanoton: config.grain_price_nanoton } : null);
    const quick = method === 'usdt'
      ? (usdtTopup()?.amounts_micro ?? []).map((value) => ({ value, big: formatUsdt(value), unit: 'USDT', note: approx(BigInt(value)).trim() || 'в TON по курсу' }))
      : (tonTopup()?.amounts_nanoton ?? (test ? TEST_AMOUNTS : []))
        .map((value) => ({ value, big: formatTon(value), unit: 'TON', note: test ? 'тест' : 'с кошелька' }));
    const options = method !== 'stars' ? quick
      : (stars?.amounts ?? []).map((stars_) => {
        const gets = BigInt(stars_) * (nano(stars.star_price_nanoton) ?? 0n);
        // Stars top up the TON balance; when that is whole grains, the pack says so (1 ⭐ = 1 песчинка).
        const grains = wholeGrains(gets);
        return grains
          ? { value: stars_, gets, label: `${grains} ${grainsWord(grains)}`, big: String(grains), unit: grainsWord(grains), note: `${stars_} ⭐` }
          : { value: stars_, gets, label: `${formatTon(gets)} TON`, big: String(stars_), unit: 'звёзд', note: `≈ ${formatTon(gets)} TON` };
      });
    for (const option of options) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pack';
      button.setAttribute('aria-pressed', 'false');
      const big = document.createElement('b'), unit = document.createElement('span'), note = document.createElement('em');
      big.textContent = option.big;
      unit.textContent = option.unit;
      note.textContent = option.note;
      button.append(big, unit, note);
      if (typedMethod) {
        // A quick button only fills the field: one amount, one place.
        button.dataset.units = String(option.value);
        button.addEventListener('click', () => {
          $('topupAmount').value = (method === 'usdt' ? formatUsdt(option.value, { max: 6 }) : formatTon(option.value, { max: 9 }))
            .replace(/[\s\u00A0\u202F]/g, '');
          amountChanged();
        });
      } else {
        button.addEventListener('click', () => {
          amount = option.value;
          testGets = option.gets;
          selectAmount(button, test ? `${option.label} (тест)` : option.label);
        });
      }
      box.append(button);
    }

    if (test) {
      $('rateNote').textContent = 'Тест: деньги ненастоящие, баланс пополнится сразу. Перед запуском всё тестовое сотрём.';
    } else if (method === 'usdt') {
      usdtNote(null);
    } else if (method === 'ton') {
      $('rateNote').textContent = tonTopup()
        ? `TON с подключённого кошелька, от ${formatTon(tonTopup().min_nanoton)} TON. Кошелёк откроется с готовой суммой — останется только подтвердить.`
        : 'Пополнение с кошелька пока не настроено.';
    } else {
      const rate = nano(starsConfig()?.star_price_nanoton);
      $('rateNote').textContent = !starsConfig()
        ? 'Оплата звёздами Telegram пока не подключена.'
        : wholeGrains(rate) === 1
          ? `1 ⭐ = 1 песчинка (${formatTon(rate, { max: 9 })} TON). Звёзды списываются в Telegram, баланс пополняется в TON.`
          : `Курс: 1 звезда = ${formatTon(rate, { max: 9 })} TON. Звёзды списываются в Telegram, баланс пополняется в TON.`;
    }
  }

  // «USDT → зачислим в TON по курсу ≈ X TON»: for the typed amount, else for 1 USDT.
  function usdtNote(value) {
    const top = usdtTopup();
    if (!top) { $('rateNote').textContent = 'Пополнение в USDT пока не настроено.'; return; }
    const worth = usdtWorth(value ?? 1000000n);
    $('rateNote').textContent = `USDT (сеть TON) → зачислим в TON по курсу ≈ ${worth == null ? '?' : formatTon(worth)} TON`
      + `${value == null ? ' за 1 USDT' : ''} (по курсу в момент поступления). От ${formatUsdt(top.min_micro)} USDT. ${GAS_TEXT}`;
  }

  function renderDialog() {
    if (profile == null) return;
    $('profileLoading').hidden = true;
    $('profileLogin').hidden = signedIn();
    $('testLoginNote').hidden = !testMode();
    $('profileAccount').hidden = !signedIn();
    if (!signedIn()) return;
    $('profileAvatarBig').textContent = letter(profile.nickname);
    $('profileBalance').textContent = formatUsdt(balance());
    if (document.activeElement !== $('nickInput')) $('nickInput').value = profile.nickname;
    renderLinks();
    renderWithdrawals();
  }

  function apply(next) {
    if (!next || typeof next.signed_in !== 'boolean') return;
    if (!next.signed_in) withdrawals = null;
    profile = next;
    renderHeader();
    renderDialog();
    onChange();
    // The dialog was opened before the profile arrived: «Вывод» is read now.
    if (signedIn() && withdrawals == null && $('profileModal').open) void loadWithdrawals();
  }

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  // Balances changed elsewhere (a purchase, a throw, a poll). A balance that
  // grew while a top-up is awaited means the payment arrived.
  function setBalances({ ton_balance: value, grain_balance: grains }) {
    if (!signedIn()) return;
    const before = balance();
    const next = { ...profile };
    if (nano(value) != null) next.ton_balance = value;
    if (Number.isInteger(grains) && grains >= 0) next.grain_balance = grains;
    apply(next);
    const grew = balance() - before;
    // Money arrived without a top-up (winnings): «Можно вывести» may have grown too.
    if (!waiting && grew > 0n && $('profileModal').open) void loadWithdrawals();
    if (waiting && grew > 0n) {
      waiting = null;
      stopPolling();
      $('topupAmount').disabled = false;
      $('topupStatus').textContent = `Готово: +${formatTon(grew, { max: 9 })} TON`;
      say(`Баланс пополнен на ${formatTon(grew, { max: 9 })} TON`);
      signal('topup');
      setTimeout(() => { if ($('profileModal').open) $('profileModal').close(); }, 700);
    }
  }

  // One read of the balances (a direct, read-only RPC). A guest whose session
  // was signed in from another tab gets the full profile.
  async function poll() {
    if (waiting && Date.now() - waiting.since > PENDING_MAX_MS) {
      waiting = null;
      stopPolling();
      $('topupAmount').disabled = false;
    }
    try {
      const { data, error } = await client.rpc('get_my_balances');
      if (error || typeof data?.signed_in !== 'boolean') return;
      if (data.signed_in && !signedIn()) await refresh();
      else if (!data.signed_in && signedIn()) apply({ signed_in: false });
      else if (data.signed_in) setBalances(data);
    } catch { /* the next poll tries again */ }
  }

  function startPolling(every) {
    stopPolling();
    pollTimer = setInterval(poll, every);
  }

  function awaitPayment(text) {
    waiting = { since: Date.now() };
    $('topupStatus').textContent = text;
    startPolling(POLL_MS);
  }

  // google: the page is back from Google — only then may a Google session sign in (audit2 L2).
  async function refresh({ google = false } = {}) {
    try {
      apply(await api('/api/account/profile', google ? { google: true } : {}));
    } catch {
      // Unknown: the page behaves as for a guest; the server still decides.
      if (profile == null) apply({ signed_in: false });
    }
    return profile;
  }

  function open({ fresh = false } = {}) {
    // A fresh account view on opening, and when a sign-in turns the open dialog into it.
    const reset = fresh || !$('profileModal').open;
    renderDialog();
    if (signedIn() && reset) {
      $('topupStatus').textContent = '';
      $('linksStatus').textContent = '';
      $('withdrawBox').hidden = true;
      $('withdrawStatus').textContent = '';
      renderAmounts();
      void poll(); // one read: the balance may have changed on another device
      void loadWithdrawals();
    }
    if (!$('profileModal').open) $('profileModal').showModal();
  }

  // After any sign-in: the same dialog turns into the profile view.
  // The chat says it as the prototype does: «Вы вошли через Telegram как @player (тест)».
  function signedInWith(next, how, via) {
    apply(next);
    if (!signedIn()) return;
    const test = testMode() ? ' (тест)' : '';
    const name = VIA[via] ?? VIA[profile.via];
    if (how === 'link') say(name ? `${name} привязан к профилю${test}` : `Способ входа привязан${test}`);
    else say(name ? `Вы вошли через ${name} как ${profile.nickname}${test}` : `Вы вошли как ${profile.nickname}${test}`);
    // Back in a profile that already existed: a "hello again" meme.
    if (next.returning === true) signal('login');
    open({ fresh: true });
  }

  // ---- sign-in methods

  function loadTelegramWidget() {
    if (window.Telegram?.Login?.auth) return Promise.resolve(window.Telegram.Login);
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = TELEGRAM_WIDGET;
      script.async = true;
      script.onload = () => (window.Telegram?.Login?.auth ? resolve(window.Telegram.Login) : reject(new Error('widget')));
      script.onerror = () => reject(new Error('widget'));
      document.head.append(script);
    });
  }

  async function signInTelegram(link) {
    const botId = config.login?.telegram?.bot_id;
    if (!botId) {
      say('Вход через Telegram пока не настроен.');
      return;
    }
    let login;
    try { login = await loadTelegramWidget(); }
    catch {
      say('Telegram не открылся. Проверьте связь и повторите.');
      return;
    }
    login.auth({ bot_id: botId, request_access: false }, async (user) => {
      if (!user) {
        say('Вход через Telegram отменён.');
        return;
      }
      try {
        signedInWith(await api('/api/account/telegram', { auth: user, link }), link ? 'link' : 'signin', 'telegram');
      } catch (error) {
        say(error.message || 'Telegram не подтвердил вход.');
      }
    });
  }

  async function googleEnabled() {
    try {
      const response = await fetch(`${SUPABASE_BROWSER_URL}/auth/v1/settings`, {
        headers: { apikey: SUPABASE_PUBLISHABLE_KEY },
        signal: AbortSignal.timeout(8000),
      });
      const settings = response.ok ? await response.json() : null;
      return settings?.external?.google === true;
    } catch {
      return false;
    }
  }

  async function signInGoogle(link) {
    if (!await googleEnabled()) {
      say('Вход через Google пока не настроен.');
      return;
    }
    const redirectTo = `${location.origin}/?intro=0`;
    try { sessionStorage.setItem(OAUTH_KEY, link ? 'link' : 'signin'); } catch { /* optional */ }
    // Linking keeps this session (and its profile); signing in replaces it.
    const { error } = link
      ? await client.auth.linkIdentity({ provider: 'google', options: { redirectTo } })
      : await client.auth.signInWithOAuth({ provider: 'google', options: { redirectTo } });
    if (error) {
      try { sessionStorage.removeItem(OAUTH_KEY); } catch { /* optional */ }
      say(link ? 'Google не привязался: эта настройка ещё не включена.' : 'Вход через Google пока не настроен.');
    }
  }

  // A new method is linked only within 10 minutes after signing in (audit2 H2);
  // the server decides, this only spares a useless wallet or Telegram window.
  async function linkAllowed() {
    await refresh();
    if (!signedIn() || profile.link_window_ms !== 0) return true;
    $('linksStatus').textContent = REAUTH_TEXT;
    say('Сначала войдите заново.');
    return false;
  }

  async function signIn(via, link = false) {
    if (busy) return;
    busy = true;
    try {
      if (link) $('linksStatus').textContent = '';
      if (link && !await linkAllowed()) return;
      // Dev site until launch: like the prototype, every method signs in at once (migration 023).
      if (testMode()) {
        try {
          signedInWith(await api('/api/account/test-login', { method: via, link }), link ? 'link' : 'signin', via);
        } catch (error) {
          say(error.message || 'Вход не завершён. Повторите попытку.');
        }
        return;
      }
      if (via === 'telegram') await signInTelegram(link);
      else if (via === 'ton') await (link ? ton.link() : ton.signIn());
      else if (via === 'google') await signInGoogle(link);
    } finally {
      busy = false;
    }
  }

  // Back from Google: the redirect created or restored the session; the
  // profile request (with google: true) has resolved it to a profile.
  function finishOAuth(how) {
    const url = new URL(location.href);
    if (url.searchParams.has('code')) {
      url.searchParams.delete('code');
      history.replaceState(null, '', url);
    }
    if (profile?.link_error) {
      open({ fresh: true });
      $('linksStatus').textContent = LINK_ERRORS[profile.link_error] ?? 'Google не привязался.';
      say('Google не привязался.');
      return;
    }
    // The server also says when this request was the Google session's first.
    if ((how || profile?.signed_in_now === true) && signedIn()) signedInWith(profile, how === 'link' ? 'link' : 'signin', 'google');
  }

  // First read of the profile. Only a page coming back from Google (it set
  // OAUTH_KEY before leaving, or carries the ?code) lets Google sign in.
  async function start() {
    let how = null;
    try {
      how = sessionStorage.getItem(OAUTH_KEY);
      sessionStorage.removeItem(OAUTH_KEY);
    } catch { /* optional */ }
    await refresh({ google: how != null || new URL(location.href).searchParams.has('code') });
    finishOAuth(how);
  }

  // ---- sign-in methods of the profile (audit2 H2)

  async function unlink(provider) {
    $('linksStatus').textContent = 'Отвязываем…';
    try {
      apply(await api('/api/account/unlink', { provider }));
      $('linksStatus').textContent = `${VIA[provider]} отвязан.`;
    } catch (error) {
      renderLinks();
      $('linksStatus').textContent = error.message || 'Не отвязалось.';
    }
  }

  async function signOutOthers() {
    $('logoutOthersButton').disabled = true;
    $('linksStatus').textContent = 'Выходим на других устройствах…';
    try {
      const result = await api('/api/account/logout-others');
      apply(result);
      const count = Number.isInteger(result.signed_out) ? result.signed_out : 0;
      $('linksStatus').textContent = count > 0
        ? `Готово: другие устройства вышли из профиля (${count}). Это устройство осталось в профиле.`
        : 'Других устройств в профиле не было. Это устройство осталось в профиле.';
    } catch (error) {
      $('linksStatus').textContent = error.message || 'Не получилось. Повторите попытку.';
    } finally {
      $('logoutOthersButton').disabled = false;
    }
  }

  // ---- nickname

  async function saveNickname() {
    const nickname = cleanNickname($('nickInput').value);
    if (!nickname) {
      $('topupStatus').textContent = 'Ник: от 2 до 20 букв, цифр, пробелов, «_», «-» или «.».';
      return;
    }
    if (nickname === profile.nickname) {
      $('nickInput').value = nickname;
      return;
    }
    $('nickSave').disabled = true;
    try {
      apply(await api('/api/account/nickname', { nickname }));
      $('nickInput').value = profile.nickname;
      $('topupStatus').textContent = 'Ник сохранён.';
    } catch (error) {
      $('topupStatus').textContent = error.message || 'Ник не сохранён.';
    } finally {
      $('nickSave').disabled = false;
    }
  }

  // ---- top-up

  // Only through a connected wallet (TON Connect): connect first if needed, then
  // the wallet opens with everything filled in — the player only confirms.
  // Nothing is shown to copy, nothing is typed by hand.
  // TON: a plain transfer with the comment. USDT: one message to the player's
  // own USDT jetton wallet (the Worker builds it: amount, the game wallet, the
  // payment id as the comment; ~0.05 TON for the network, the unused part comes
  // back); credited as TON at the rate when it arrives.
  async function topupFromWallet() {
    $('topupButton').textContent = 'ПОДКЛЮЧИТЕ КОШЕЛЁК…';
    if (!await ton.ensureWallet()) throw new Error('Кошелёк не подключён. Жмите «Пополнить» ещё раз.');
    $('topupButton').textContent = 'ПОДТВЕРДИТЕ В КОШЕЛЬКЕ…';
    const payment = await api('/api/account/topup', method === 'usdt'
      ? { currency: 'usdt', amount_micro: amount, from: ton.address() }
      : { currency: 'ton', amount_nanoton: amount });
    const { message } = payment;
    try {
      await ton.send({
        validUntil: Math.floor(Date.now() / 1000) + TRANSFER_VALID_SECONDS,
        messages: [{ address: message.address, amount: message.amount_nanoton, payload: message.payload }],
      });
    } catch {
      throw new Error(method === 'usdt'
        ? `Перевод не подтверждён в кошельке. Деньги не ушли. ${GAS_TEXT}`
        : 'Перевод не подтверждён в кошельке. Деньги не ушли.');
    }
    $('topupButton').textContent = 'ЖДЁМ ПЕРЕВОД…';
    awaitPayment(method === 'usdt'
      ? `Перевод ушёл (≈ ${formatTon(payment.worth_nanoton)} TON по курсу сейчас). Ждём зачисления — обычно пара минут.`
      : 'Перевод ушёл. Ждём зачисления — обычно пара минут, окно закроется само.');
  }

  async function topupWithStars() {
    const invoice = await api('/api/account/stars', { stars: amount });
    const link = $('starsInvoice');
    link.href = invoice.invoice_url;
    link.hidden = false;
    awaitPayment('Счёт готов: оплатите его в Telegram. Баланс пополнится сам.');
  }

  // Test mode: the picked amount lands on the balance at once (POST /api/test-coins, migration 022).
  let testPending = null;
  async function topupTest() {
    testPending ??= crypto.randomUUID();   // the same request again after an unclear answer — never credited twice
    $('topupButton').disabled = true;
    $('topupButton').textContent = method !== 'stars' ? 'ЖДЁМ ПЕРЕВОД…' : 'ОПЛАТА ЗВЁЗДАМИ…';
    try {
      const result = await api('/api/test-coins', { request_id: testPending, amount_nanoton: String(testGets) });
      testPending = null;
      setBalances({ ton_balance: result.ton_balance });
      // As in the prototype: «Готово: +5 TON», the chat line, and the dialog closes.
      $('topupStatus').textContent = `Готово: +${formatTon(result.credited_nanoton, { max: 9 })} TON`;
      say(`Баланс пополнен на ${formatTon(result.credited_nanoton, { max: 9 })} TON (тест)`);
      renderDialog();
      signal('topup');
      setTimeout(() => { if ($('profileModal').open) $('profileModal').close(); }, 700);
      renderAmounts();
    } catch (error) {
      if (!error.ambiguous) testPending = null;
      $('topupStatus').textContent = error.message || 'Не зачислилось. Повторите попытку.';
      restoreTopup();
    } finally {
      busy = false;
    }
  }

  // After a failure the typed amount stays in the field, ready for another try.
  function restoreTopup() {
    $('topupAmount').disabled = false;
    if (method !== 'stars') amountChanged();
    else renderAmounts();
  }

  async function topup() {
    if (amount == null || busy || waiting) return;
    busy = true;
    $('topupStatus').textContent = '';
    $('topupAmount').disabled = true;
    if (testMode()) { await topupTest(); return; }
    $('topupButton').disabled = true;
    $('topupButton').textContent = method !== 'stars' ? 'ЖДЁМ ПЕРЕВОД…' : 'ОПЛАТА ЗВЁЗДАМИ…';
    try {
      if (method !== 'stars') await topupFromWallet();
      else await topupWithStars();
    } catch (error) {
      $('topupStatus').textContent = error.code === 'PAYMENTS_NOT_CONFIGURED' || error.code === 'STARS_NOT_CONFIGURED'
        ? 'Этот способ пополнения пока не настроен.' : error.message || 'Пополнение не создано.';
      restoreTopup();
    } finally {
      busy = false;
    }
  }

  // ---- withdrawal of winnings (migrations 019, 027): a request the owner confirms in /admin

  function withdrawMin() { return nano(withdrawals?.min_nanoton) ?? nano(config.withdraw?.min_nanoton) ?? WITHDRAW_MIN_FALLBACK; }
  function withdrawableNow() { return nano(withdrawals?.withdrawable_nanoton) ?? 0n; }
  // The network fee taken from every withdrawal (027): the database's, else /api/config's.
  function withdrawFee() { return nano(withdrawals?.fee_nanoton) ?? nano(config.withdraw?.fee_nanoton) ?? WITHDRAW_FEE_FALLBACK; }
  const tonShown = (value) => formatTon(value, { max: 9 });
  // «К получению: X TON (комиссия сети 0,01 TON)» under the amount, as it is typed.
  function withdrawGetsChanged() {
    const value = parseTon($('withdrawAmount').value), fee = withdrawFee();
    $('withdrawGets').textContent = value != null && value > fee
      ? `К получению: ${tonShown(value - fee)} TON (комиссия сети ${tonShown(fee)} TON)`
      : `Комиссия сети ${tonShown(fee)} TON вычитается из суммы.`;
  }
  function shortWallet(wallet) { return wallet.length > 12 ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : wallet; }

  function renderWithdrawals() {
    $('withdrawable').textContent = tonShown(withdrawableNow());
    const items = Array.isArray(withdrawals?.items) ? withdrawals.items : [];
    const list = $('withdrawList');
    list.hidden = items.length === 0;
    list.replaceChildren(...items.map((item) => {
      const row = document.createElement('li');
      const what = document.createElement('span');
      const when = new Date(item.created_at);
      const date = Number.isNaN(when.getTime()) ? '' : ` · ${when.toLocaleDateString('ru-RU')}`;
      const gets = item.fee && item.fee !== '0' ? ` (к получению ${formatMoney(item.amount_to_send, item.currency, { max: 9 })})` : '';
      // A round prize sent to the wallet by the game; a USDT request of 026's time in its real terms.
      if (item.kind === 'payout') what.textContent = `Выигрыш раунда ${item.round_id} — выплата ${formatMoney(item.amount_to_send, item.currency, { max: 9 })}${date}`;
      else if (item.currency === 'USDT' && nano(item.paid_ton)) what.textContent = `${formatMoney(item.amount, 'USDT', { max: 6 })} — выплачено ${formatTon(item.paid_ton, { max: 9 })} TON${date}`;
      else if (item.currency === 'USDT') what.textContent = `${formatMoney(item.amount, 'USDT', { max: 6 })} (до перехода на TON)${date}`;
      else what.textContent = `${formatMoney(item.amount, item.currency, { max: 9 })}${gets}${date}`;
      const status = document.createElement('em');
      status.dataset.status = item.status;
      status.textContent = (item.kind === 'payout' ? PAYOUT_STATUS : WITHDRAW_STATUS)[item.status] ?? item.status;
      if (item.currency === 'USDT' && item.status === 'rejected') status.textContent = 'отклонено, деньги вернулись на баланс (в TON)';
      row.append(what, status);
      return row;
    }));
  }

  // One read at a time; callers share it.
  function loadWithdrawals() {
    if (!signedIn()) return Promise.resolve();
    withdrawalsLoading ??= (async () => {
      try {
        const next = await api('/api/account/withdrawals');
        if (signedIn() && next && typeof next === 'object' && nano(next.withdrawable_nanoton) != null) withdrawals = next;
      } catch { /* the row keeps what it showed; the server decides anyway */ }
      finally { withdrawalsLoading = null; }
      renderWithdrawals();
    })();
    return withdrawalsLoading;
  }

  // «Вывести»: explains what is missing, or opens the amount (all that may be withdrawn).
  async function openWithdraw() {
    $('withdrawStatus').textContent = '';
    if (!withdrawals) await loadWithdrawals();
    if (!withdrawals) {
      $('withdrawStatus').textContent = 'Не получилось загрузить вывод. Повторите попытку.';
      return;
    }
    const can = withdrawableNow(), min = withdrawMin();
    if (!withdrawals.wallet) {
      $('withdrawBox').hidden = true;
      $('withdrawStatus').textContent = 'Выигрыш выводим только на кошелёк профиля. Привяжите его ниже, в «Способах входа».';
      return;
    }
    if (can < min) {
      $('withdrawBox').hidden = true;
      $('withdrawStatus').textContent = `Вывести можно только выигрыш, от ${tonShown(min)} TON. Сейчас доступно ${tonShown(can)} TON.`;
      return;
    }
    $('withdrawNote').textContent = `TON на кошелёк ${shortWallet(withdrawals.wallet)}, от ${tonShown(min)} до ${tonShown(can)} TON. Сумма сразу уходит с баланса; из неё вычитается комиссия сети ${tonShown(withdrawFee())} TON.`;
    $('withdrawAmount').value = tonShown(can).replace(/[\s\u00A0\u202F]/g, '');
    withdrawGetsChanged();
    $('withdrawBox').hidden = false;
    $('withdrawAmount').focus();
  }

  async function submitWithdraw() {
    if (withdrawBusy) return;
    const value = parseTon($('withdrawAmount').value);
    const can = withdrawableNow(), min = withdrawMin();
    if (value == null || value <= 0n) {
      $('withdrawStatus').textContent = 'Введите сумму в TON, например 3,6.';
      return;
    }
    if (value < min) {
      $('withdrawStatus').textContent = `Минимум для вывода — ${tonShown(min)} TON.`;
      return;
    }
    if (value > can) {
      $('withdrawStatus').textContent = `Можно вывести не больше ${tonShown(can)} TON.`;
      return;
    }
    // The same request again after an unclear answer; a new amount is a new request.
    if (withdrawPending?.amount !== value) withdrawPending = { id: crypto.randomUUID(), amount: value };
    withdrawBusy = true;
    $('withdrawButton').disabled = true;
    $('withdrawStatus').textContent = 'Отправляем заявку…';
    try {
      const result = await api('/api/account/withdraw', { request_id: withdrawPending.id, amount_nanoton: value.toString() });
      withdrawPending = null;
      withdrawals = result;
      $('withdrawBox').hidden = true;
      setBalances({ ton_balance: result.ton_balance });
      renderWithdrawals();
      const fee = nano(result.withdrawal?.fee) ?? withdrawFee();
      $('withdrawStatus').textContent = `Заявка принята: ${tonShown(value)} TON, к получению ${tonShown(value - fee)} TON (комиссия сети ${tonShown(fee)} TON). Отправим на ваш кошелёк.`;
    } catch (error) {
      if (!error.ambiguous) withdrawPending = null;
      if (withdrawals && nano(error.payload?.withdrawable_nanoton) != null) {
        withdrawals = { ...withdrawals, withdrawable_nanoton: error.payload.withdrawable_nanoton };
        renderWithdrawals();
      }
      if (error.code === 'WALLET_REQUIRED') $('withdrawBox').hidden = true;
      $('withdrawStatus').textContent = error.message || 'Заявка не отправлена. Повторите попытку.';
    } finally {
      withdrawBusy = false;
      $('withdrawButton').disabled = false;
    }
  }

  // ---- leaving

  async function logout() {
    try { await api('/api/account/logout'); }
    catch { /* the local sign-out below still ends the profile on this device */ }
    await ton.disconnect();
    await client.auth.signOut({ scope: 'local' }).catch(() => {});
    // A fresh guest session: nothing of the profile stays in this tab.
    const url = new URL(location.href);
    url.searchParams.set('intro', '0');
    location.replace(url);
  }

  // ---- wiring

  // #profileButton, #balanceChip, #buyButton and #closeProfile are wired in app.js, from the first second (audit2 L3).
  $('profileModal').addEventListener('close', () => {
    // A payment may still arrive after the dialog is closed: keep a slow poll
    // for a while, so the balance shows up without a reload.
    if (waiting) startPolling(SLOW_POLL_MS);
    else stopPolling();
    $('starsInvoice').hidden = true;
  });
  $('loginTelegram').addEventListener('click', () => { void signIn('telegram'); });
  $('loginTon').addEventListener('click', () => { void signIn('ton'); });
  $('loginGoogle').addEventListener('click', () => { void signIn('google'); });
  $('methodUsdt').addEventListener('click', () => { method = 'usdt'; renderAmounts(); });
  $('methodTon').addEventListener('click', () => { method = 'ton'; renderAmounts(); });
  $('methodStars').addEventListener('click', () => { method = 'stars'; renderAmounts(); });
  $('topupButton').addEventListener('click', () => { void topup(); });
  $('topupAmount').addEventListener('input', () => { if (!busy && !waiting) amountChanged(); });
  $('topupAmount').addEventListener('keydown', (event) => { if (event.key === 'Enter') void topup(); });
  $('nickSave').addEventListener('click', () => { void saveNickname(); });
  $('nickInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') void saveNickname(); });
  $('logoutButton').addEventListener('click', () => { void logout(); });
  $('logoutOthersButton').addEventListener('click', () => { void signOutOthers(); });
  $('withdrawOpen').addEventListener('click', () => { void openWithdraw(); });
  $('withdrawButton').addEventListener('click', () => { void submitWithdraw(); });
  $('withdrawAmount').addEventListener('input', withdrawGetsChanged);
  $('withdrawAmount').addEventListener('keydown', (event) => { if (event.key === 'Enter') void submitWithdraw(); });

  return {
    start,
    ready: () => profile != null,
    refresh,
    // Reads the balances from the server before the page decides "out of grains / money".
    refreshBalances: async () => { await poll(); return grainBalance(); },
    open,
    setBalances,
    signedIn,
    balance,
    grainBalance,
  };
}
