// Player profile: sign-in (Telegram, TON wallet, Google), nickname, the one
// TON balance and its top-ups. The balance lives in the database; this module
// shows it and asks the Worker to change it. Nothing here is rendered as HTML.
import { SUPABASE_BROWSER_URL, SUPABASE_PUBLISHABLE_KEY } from './supabase-config.js';
import { createTonConnect } from './account.js';
import { NANO, formatTon, nano } from './ton.js';
import { grainsWord } from './shop.js';

const $ = (id) => document.getElementById(id);
const POLL_MS = 5000;
// A top-up still on its way after the dialog was closed: a slow poll for a while (audit H4).
const SLOW_POLL_MS = 12000;
const PENDING_MAX_MS = 15 * 60 * 1000;
const TRANSFER_VALID_SECONDS = 600;
const OAUTH_KEY = 'sand-jar:oauth';
const TELEGRAM_WIDGET = 'https://telegram.org/js/telegram-widget.js?22';
const VIA = { telegram: 'Telegram', ton: 'TON-кошелёк', google: 'Google' };
const REAUTH_TEXT = 'Чтобы привязать новый способ входа, войдите заново: выйдите из профиля и войдите снова — после входа на привязку есть 10 минут.';
const LINK_ERRORS = {
  REAUTH_REQUIRED: REAUTH_TEXT,
  IDENTITY_TAKEN: 'Этот Google уже привязан к другому профилю.',
};
const CONFIRM_MS = 4000;
const WITHDRAW_STATUS = { requested: 'ждёт отправки', sent: 'отправлено', rejected: 'отклонено, TON вернулись на баланс' };
const WITHDRAW_MIN_FALLBACK = 100000000n;
const TOPUP_MAX_FALLBACK = 10n ** 13n;
// Test coins (migration 022): at most 10 TON at a time.
const TEST_TOPUP_MAX = 10n * NANO;

// What a player types as TON ("0,5", "2", "1.25") -> nanoTON, or null.
export function parseTon(text) {
  const match = /^(\d{1,7})(?:[.,](\d{0,9}))?$/.exec(String(text ?? '').trim().replace(/[\s\u00A0\u202F]/g, ''));
  if (!match) return null;
  return BigInt(match[1]) * NANO + BigInt((match[2] ?? '').padEnd(9, '0'));
}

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
  const tonBalance = () => (signedIn() ? nano(profile.ton_balance) ?? 0n : 0n);
  const grainBalance = () => (profile == null ? null : signedIn() ? profile.grain_balance ?? 0 : 0);
  const starsConfig = () => config.topup?.stars ?? null;
  const tonTopup = () => config.topup?.ton ?? null;

  const ton = createTonConnect({ api, showToast: say, onSignedIn: (next, linked) => signedInWith(next, linked ? 'link' : 'signin', 'ton') });

  function renderHeader() {
    const nick = signedIn() ? profile.nickname : null;
    $('balanceChip').hidden = !signedIn();
    $('tonBalance').textContent = formatTon(tonBalance());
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

  // TON top-up: the player gives only the amount (owner, 17.10). The limits the
  // Worker serves; test coins are at most 10 TON.
  function tonLimits() {
    const min = nano(tonTopup()?.min_nanoton) ?? 1n;
    const max = nano(tonTopup()?.max_nanoton) ?? TOPUP_MAX_FALLBACK;
    return { min, max: testMode() && max > TEST_TOPUP_MAX ? TEST_TOPUP_MAX : max };
  }

  function topupLabel(text) {
    $('topupButton').disabled = true;
    $('topupButton').textContent = text;
  }

  // The amount field changed (typed, or a quick button): the button says what happens.
  function tonAmountChanged() {
    const value = parseTon($('topupAmount').value);
    $('topupAmounts').querySelectorAll('.pack').forEach((button) => {
      button.setAttribute('aria-pressed', String(value != null && button.dataset.nano === value.toString()));
    });
    amount = null;
    const { min, max } = tonLimits();
    if (value == null || value <= 0n) topupLabel('ВВЕДИТЕ СУММУ');
    else if (value < min) topupLabel(`МИНИМУМ ${formatTon(min, { max: 9 })} TON`);
    else if (value > max) topupLabel(`МАКСИМУМ ${formatTon(max, { max: 9 })} TON`);
    else {
      amount = value.toString();
      testGets = value;
      $('topupButton').disabled = false;
      $('topupButton').textContent = `ПОПОЛНИТЬ НА ${formatTon(value, { max: 9 })} TON${testMode() ? ' (ТЕСТ)' : ''}`;
    }
  }

  function renderAmounts() {
    const box = $('topupAmounts');
    box.replaceChildren();
    amount = null;
    topupLabel(method === 'ton' ? 'ВВЕДИТЕ СУММУ' : 'ВЫБЕРИТЕ СУММУ');
    for (const id of ['methodTon', 'methodStars']) $(id).setAttribute('aria-pressed', String((id === 'methodTon') === (method === 'ton')));
    $('topupAmountRow').hidden = !(method === 'ton' && tonTopup());
    $('topupAmount').value = '';
    $('topupAmount').disabled = Boolean(waiting);

    const tonLabel = (gets) => `${formatTon(gets)} TON`;
    const test = testMode();
    // Test mode (dev site until launch): like the prototype, the packs are there even
    // without the bot, and a star is a grain at the grain price.
    const stars = starsConfig() ?? (test ? { amounts: config.packs ?? [10, 50, 100], star_price_nanoton: config.grain_price_nanoton } : null);
    const options = method === 'ton'
      ? (tonTopup()?.amounts_nanoton ?? []).map((value) => ({
        value, label: tonLabel(nano(value)), big: formatTon(value), unit: 'TON', note: test ? 'тест' : 'с кошелька',
      }))
      : (stars?.amounts ?? []).map((stars_) => {
        const gets = BigInt(stars_) * (nano(stars.star_price_nanoton) ?? 0n);
        const stars0 = stars_;
        // Stars top up the TON balance; when that TON is whole grains, the pack says so (1 ⭐ = 1 песчинка).
        const grains = wholeGrains(gets);
        return grains
          ? { value: stars0, gets, label: `${grains} ${grainsWord(grains)}`, big: String(grains), unit: grainsWord(grains), note: `${stars0} ⭐` }
          : { value: stars0, gets, label: tonLabel(gets), big: String(stars0), unit: 'звёзд', note: `≈ ${formatTon(gets)} TON` };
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
      if (method === 'ton') {
        // A quick button only fills the field: one amount, one place.
        button.dataset.nano = String(option.value);
        button.addEventListener('click', () => {
          $('topupAmount').value = formatTon(option.value, { max: 9 }).replace(/[\s\u00A0\u202F]/g, '');
          tonAmountChanged();
        });
      } else {
        button.addEventListener('click', () => {
          amount = option.value;
          testGets = option.gets ?? nano(option.value);
          selectAmount(button, test ? `${option.label} (тест)` : option.label);
        });
      }
      box.append(button);
    }

    if (test) {
      $('rateNote').textContent = 'Тест: деньги ненастоящие, баланс пополнится сразу. Перед запуском всё тестовое сотрём.';
    } else if (method === 'ton') {
      $('rateNote').textContent = tonTopup()
        ? `От ${formatTon(tonTopup().min_nanoton)} TON. Кошелёк откроется с готовой суммой — останется только подтвердить. Комиссию сети платит кошелёк.`
        : 'Пополнение с TON-кошелька пока не настроено.';
    } else {
      const rate = nano(starsConfig()?.star_price_nanoton);
      $('rateNote').textContent = !starsConfig()
        ? 'Оплата звёздами Telegram пока не подключена.'
        : wholeGrains(rate) === 1
          ? `1 ⭐ = 1 песчинка (${formatTon(rate, { max: 9 })} TON). Звёзды списываются в Telegram, баланс пополняется в TON.`
          : `Курс: 1 звезда = ${formatTon(rate, { max: 9 })} TON. Звёзды списываются в Telegram, баланс пополняется в TON.`;
    }
  }

  function renderDialog() {
    if (profile == null) return;
    $('profileLoading').hidden = true;
    $('profileLogin').hidden = signedIn();
    $('testLoginNote').hidden = !testMode();
    $('profileAccount').hidden = !signedIn();
    if (!signedIn()) return;
    $('profileAvatarBig').textContent = letter(profile.nickname);
    $('profileBalance').textContent = formatTon(tonBalance());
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

  // Balances changed elsewhere (a purchase, a throw, a poll). A TON balance that
  // grew while a top-up is awaited means the payment arrived.
  function setBalances({ ton_balance: tonValue, grain_balance: grains }) {
    if (!signedIn()) return;
    const before = tonBalance();
    const next = { ...profile };
    if (nano(tonValue) != null) next.ton_balance = tonValue;
    if (Number.isInteger(grains) && grains >= 0) next.grain_balance = grains;
    apply(next);
    const grew = tonBalance() - before;
    // TON arrived without a top-up (winnings): «Можно вывести» may have grown too.
    if (!waiting && grew > 0n && $('profileModal').open) void loadWithdrawals();
    if (waiting && grew > 0n) {
      waiting = null;
      stopPolling();
      $('topupAmount').disabled = false;
      $('topupStatus').textContent = `Готово: +${formatTon(grew)} TON`;
      say(`Баланс пополнен на ${formatTon(grew)} TON`);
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
  // the wallet opens with the address, the amount and the comment filled in —
  // the player only confirms. Nothing is shown to copy, nothing is typed by hand.
  async function topupWithTon() {
    $('topupButton').textContent = 'ПОДКЛЮЧИТЕ КОШЕЛЁК…';
    if (!await ton.ensureWallet()) throw new Error('Кошелёк не подключён. Жмите «Пополнить» ещё раз.');
    $('topupButton').textContent = 'ПОДТВЕРДИТЕ В КОШЕЛЬКЕ…';
    const payment = await api('/api/account/topup', { amount_nanoton: amount });
    try {
      await ton.send({
        validUntil: Math.floor(Date.now() / 1000) + TRANSFER_VALID_SECONDS,
        messages: [{ address: payment.address, amount: payment.amount_nanoton, payload: payment.payload }],
      });
    } catch {
      throw new Error('Перевод не подтверждён в кошельке. Деньги не ушли.');
    }
    $('topupButton').textContent = 'ЖДЁМ ПЕРЕВОД…';
    awaitPayment('Перевод ушёл. Ждём зачисления — обычно пара минут, окно закроется само.');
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
    $('topupButton').textContent = method === 'ton' ? 'ЖДЁМ ПЕРЕВОД…' : 'ОПЛАТА ЗВЁЗДАМИ…';
    try {
      const result = await api('/api/test-coins', { request_id: testPending, amount_nanoton: String(testGets) });
      testPending = null;
      setBalances({ ton_balance: result.ton_balance });
      // As in the prototype: «Готово: +0,5 TON», the chat line, and the dialog closes.
      $('topupStatus').textContent = `Готово: +${formatTon(result.credited_nanoton)} TON`;
      say(`Баланс пополнен на ${formatTon(result.credited_nanoton)} TON (тест)`);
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

  // After a failure the TON amount stays in the field, ready for another try.
  function restoreTopup() {
    $('topupAmount').disabled = false;
    if (method === 'ton') tonAmountChanged();
    else renderAmounts();
  }

  async function topup() {
    if (amount == null || busy || waiting) return;
    busy = true;
    $('topupStatus').textContent = '';
    $('topupAmount').disabled = true;
    if (testMode()) { await topupTest(); return; }
    $('topupButton').disabled = true;
    $('topupButton').textContent = method === 'ton' ? 'ЖДЁМ ПЕРЕВОД…' : 'ОПЛАТА ЗВЁЗДАМИ…';
    try {
      if (method === 'ton') await topupWithTon();
      else await topupWithStars();
    } catch (error) {
      $('topupStatus').textContent = error.code === 'PAYMENTS_NOT_CONFIGURED' || error.code === 'STARS_NOT_CONFIGURED'
        ? 'Этот способ пополнения пока не настроен.' : error.message || 'Пополнение не создано.';
      restoreTopup();
    } finally {
      busy = false;
    }
  }

  // ---- withdrawal of winnings (migration 019): a request the owner sends by hand

  function withdrawMin() { return nano(withdrawals?.min_nanoton) ?? WITHDRAW_MIN_FALLBACK; }
  function withdrawableNow() { return nano(withdrawals?.withdrawable_nanoton) ?? 0n; }
  function shortWallet(wallet) { return wallet.length > 12 ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : wallet; }

  function renderWithdrawals() {
    $('withdrawable').textContent = formatTon(withdrawableNow(), { max: 9 });
    const items = Array.isArray(withdrawals?.items) ? withdrawals.items : [];
    const list = $('withdrawList');
    list.hidden = items.length === 0;
    list.replaceChildren(...items.map((item) => {
      const row = document.createElement('li');
      const what = document.createElement('span');
      const when = new Date(item.created_at);
      what.textContent = `${formatTon(item.amount_nanoton, { max: 9 })} TON${Number.isNaN(when.getTime()) ? '' : ` · ${when.toLocaleDateString('ru-RU')}`}`;
      const status = document.createElement('em');
      status.dataset.status = item.status;
      status.textContent = WITHDRAW_STATUS[item.status] ?? item.status;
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
      $('withdrawStatus').textContent = 'Выводим только на TON-кошелёк профиля. Привяжите его ниже, в «Способах входа».';
      return;
    }
    if (can < min) {
      $('withdrawBox').hidden = true;
      $('withdrawStatus').textContent = `Вывести можно только выигрыш, от ${formatTon(min, { max: 9 })} TON. Сейчас доступно ${formatTon(can, { max: 9 })} TON.`;
      return;
    }
    $('withdrawNote').textContent = `На кошелёк ${shortWallet(withdrawals.wallet)}, от ${formatTon(min, { max: 9 })} до ${formatTon(can, { max: 9 })} TON. Сумма сразу уходит с баланса, TON отправим вручную.`;
    $('withdrawAmount').value = formatTon(can, { max: 9 }).replace(/[\s\u00A0\u202F]/g, '');
    $('withdrawBox').hidden = false;
    $('withdrawAmount').focus();
  }

  async function submitWithdraw() {
    if (withdrawBusy) return;
    const value = parseTon($('withdrawAmount').value);
    const can = withdrawableNow(), min = withdrawMin();
    if (value == null || value <= 0n) {
      $('withdrawStatus').textContent = 'Введите сумму в TON, например 0,5.';
      return;
    }
    if (value < min) {
      $('withdrawStatus').textContent = `Минимум для вывода — ${formatTon(min, { max: 9 })} TON.`;
      return;
    }
    if (value > can) {
      $('withdrawStatus').textContent = `Можно вывести не больше ${formatTon(can, { max: 9 })} TON.`;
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
      $('withdrawStatus').textContent = `Заявка принята: ${formatTon(value, { max: 9 })} TON. Отправим вручную на ваш кошелёк.`;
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
  $('methodTon').addEventListener('click', () => { method = 'ton'; renderAmounts(); });
  $('methodStars').addEventListener('click', () => { method = 'stars'; renderAmounts(); });
  $('topupButton').addEventListener('click', () => { void topup(); });
  $('topupAmount').addEventListener('input', () => { if (!busy && !waiting) tonAmountChanged(); });
  $('topupAmount').addEventListener('keydown', (event) => { if (event.key === 'Enter') void topup(); });
  $('nickSave').addEventListener('click', () => { void saveNickname(); });
  $('nickInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') void saveNickname(); });
  $('logoutButton').addEventListener('click', () => { void logout(); });
  $('logoutOthersButton').addEventListener('click', () => { void signOutOthers(); });
  $('withdrawOpen').addEventListener('click', () => { void openWithdraw(); });
  $('withdrawButton').addEventListener('click', () => { void submitWithdraw(); });
  $('withdrawAmount').addEventListener('keydown', (event) => { if (event.key === 'Enter') void submitWithdraw(); });

  return {
    start,
    ready: () => profile != null,
    refresh,
    // Reads the balances from the server before the page decides "out of grains / TON".
    refreshBalances: async () => { await poll(); return grainBalance(); },
    open,
    setBalances,
    signedIn,
    tonBalance,
    grainBalance,
  };
}
