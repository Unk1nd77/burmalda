import { getSupabaseClient } from './supabase-client.js';
import { createThrowRequest } from './throw-client.js';
import { GameStore, ROUND_CAPACITY } from './game-store.js';
import { SceneSync } from './scene-sync.js';
import { timingMark } from './timing.js';
import { createShop, throwsLeftText } from './shop.js';
import { createProfile, shownNickname } from './profile.js';
import { createApi } from './api.js';
import { formatTon, loadConfig, nano } from './ton.js';

const $ = (id) => document.getElementById(id);
// The pot in TON: every grain in the jar was bought at the grain price.
let grainPriceNano = 8000000n;
// The round's own price (migration 013) when the snapshot carries it, else the configured one.
const potNano = (round) => BigInt(round.grain_count) * (nano(String(round.grain_price_nanoton ?? '')) ?? grainPriceNano);
const potText = (round) => `${formatTon(potNano(round), { min: 2 })} TON`;
// The winner gets the pot minus the round's commission (migration 019; 10 % when unknown),
// rounded the way the database rounds it.
const commissionOf = (round) => (Number.isInteger(round?.commission_percent) && round.commission_percent >= 0 &&
  round.commission_percent <= 50 ? round.commission_percent : 10);
const prizeNano = (round) => potNano(round) - potNano(round) * BigInt(commissionOf(round)) / 100n;
let store, snapshot, bridge = null, sandScene = null, busy = false, connected = false, sceneReady = false;
// 'loading' → '3d' (WebGL scene + physics) or 'static' (a flat jar picture; the game works the same).
let sceneMode = 'loading';
let cooldownTimer, watching = false, shop = null, profile = null;
// Signals for the stream dressing (efir.js): it only reacts, game state stays here.
const signal = (name, detail = {}) => dispatchEvent(new CustomEvent(`burmalda:${name}`, { detail }));
const NEAR_FULL = 450;
// The winner is announced when the tipping animation ends, but never later than this
// after the database closed the round (audit M4: on a slow device or in a background
// tab the physics can take minutes or never finish).
const WINNER_CAP_MS = 8000;
let nearSignalled = null, endSignalled = null, winnerTimer = null, winnerRound = null, titledRound = null;

// The 3D jar is an extra, not a requirement (audit H6): without WebGL, or if the
// scene or its physics fail, the counter, the button, the feed, the profile and
// payments keep working over a static jar picture.
const NO_SCENE = { falling: false, finished: true, reset() {}, add() { return null; }, tip() {} };
function useStaticJar(reason) {
  if (sceneMode === 'static') return;
  if (reason) console.warn('[burmalda] 3D jar unavailable, showing a static one:', reason);
  sceneMode = 'static';
  sceneReady = true;
  try { sandScene?.dispose(); } catch { /* the scene is being dropped anyway */ }
  document.querySelector('.jar-stage').classList.add('static-mode');
  bridge = new SceneSync(NO_SCENE);
  if (snapshot) render(snapshot);
  updateButton();
}
async function startScene() {
  try {
    const { SandScene } = await import('./sand-scene.js');
    sandScene = new SandScene($('jarCanvas'), {
      state: ({ ready, reset }) => {
        if (reset && sceneMode === '3d') { sceneReady = ready; bridge?.ready(); updateButton(); }
      },
      // Physical overflow is visual only. Only rounds.status can end the game.
      overflow: () => {},
      finished: () => showWinner(),
      error: (message) => useStaticJar(message),
    });
    sceneMode = '3d';
    bridge = new SceneSync(sandScene, () => { sceneReady = false; updateButton(); });
    sandScene.reset(-1); // reset(0) still seeds the existing physics' mound.
    if (snapshot) render(snapshot);
  } catch (error) {
    useStaticJar(error?.message || String(error));
  }
}
void startScene();

function cooldownRemainingMs() {
  return store?.cooldownRemainingMs?.() ?? 0;
}

function rateLimitRemainingMs() {
  return store?.rateLimitRemainingMs?.() ?? 0;
}

function submissionWaitRemainingMs() {
  const ingress = rateLimitRemainingMs();
  const dbCooldown = store?.pending ? 0 : cooldownRemainingMs();
  return Math.max(ingress, dbCooldown);
}

function syncCooldown() {
  clearTimeout(cooldownTimer);
  const remaining = submissionWaitRemainingMs();
  if (remaining > 0) {
    cooldownTimer = setTimeout(() => {
      cooldownTimer = null;
      syncCooldown();
    }, Math.min(1000, remaining + 25));
  }
  updateButton();
}

// Purchased grains left (0 for a guest); null while unknown (the server enforces it on throw).
function grainBalance() {
  return profile?.grainBalance() ?? null;
}

function updateButton() {
  const balance = grainBalance();
  $('throwPrice').textContent = balance == null ? 'загружаем баланс…'
    : balance > 0 ? `осталось ${balance}` : 'песчинки кончились';
  const cooldownRemaining = cooldownRemainingMs();
  const rateLimitRemaining = rateLimitRemainingMs();
  const cooldownBlocked = cooldownRemaining > 0 && !store?.pending;
  const rateLimitBlocked = rateLimitRemaining > 0;
  const waitRemaining = Math.max(rateLimitRemaining, cooldownBlocked ? cooldownRemaining : 0);
  const disabled = !store?.userId || !snapshot || !connected || busy || cooldownBlocked || rateLimitBlocked ||
    !sceneReady || (snapshot.round.status !== 'open' && !store.pending);
  $('throwButton').disabled = disabled;
  $('modalThrow').disabled = disabled;
  $('throwButton').querySelector('strong').textContent = busy ? 'ОТПРАВЛЯЕМ…' :
    waitRemaining > 0 ? `ПОДОЖДИТЕ ${Math.max(1, Math.ceil(waitRemaining / 1000))} С` :
      store?.pending ? 'ПОВТОРИТЬ ЗАПРОС' : 'ЗАКИНУТЬ ПЕСЧИНКУ';
}

function connection(status) {
  if (!navigator.onLine) status = 'offline';
  connected = status !== 'offline';
  $('connectionStatus').textContent = status === 'live' ? 'Подключено · Realtime' :
    status === 'polling' ? 'Сверка с базой каждые 5 секунд' : 'Нет связи · переподключаемся';
  updateButton();
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

// The stream chat, as in the prototype: «lexa_ton закинул №209» stacked from the
// bottom, your own throws as «вы» in the accent colour, and the last round's
// winner on a yellow plate. What was in the chat when the round was opened goes
// above the plate, throws that come in later go below it and push it up.
// Everything is set as text; a name never runs out of its row (audit2 M5/M3).
const CHAT_ROWS = 12;
const NICK_COLORS = ['#B9F06A', '#7FD4FF', '#E5A3FF', '#FF8A5B', '#FFC629'];
const nickColor = (nick) => {
  let hash = 0;
  for (const char of nick) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return NICK_COLORS[hash % NICK_COLORS.length];
};
let chatKeys = [], chatRound = null, plateAt = 0;
const grainKey = (grain) => `g:${grain.round_id}:${grain.number}:${grain.is_mine === true ? 1 : 0}:${grain.nickname}:${grain.created_at}`;
function throwRow(grain) {
  const mine = grain.is_mine === true;
  const li = element('li', mine ? 'throw mine' : 'throw', '');
  // Others' names written before the nickname rules (invisible, mirrored, very wide, «вы») read «Игрок».
  const nick = mine ? 'вы' : shownNickname(grain.nickname);
  const name = element('b', '', nick);
  name.style.color = mine ? 'var(--accent)' : nickColor(nick);
  li.append(name, ' ', element('span', 'muted', `${mine ? 'закинули' : 'закинул'} №${grain.number}`));
  li.dataset.at = grain.created_at;
  const at = new Date(grain.created_at);
  if (!Number.isNaN(at.getTime())) li.title = at.toLocaleString('ru-RU');
  return li;
}
// «В прошлом раунде vovan228 забрал 3,60 TON»: what the winner actually got (021), else the pot.
function plateRow(previous) {
  const li = element('li', 'sys', '');
  const prize = `${formatTon(nano(previous.prize_nanoton) ?? potNano(previous), { min: 2 })} TON`;
  if (previous.winner_is_mine === true) li.textContent = `В прошлом раунде вы забрали ${prize}`;
  else if (typeof previous.winner_nickname === 'string') {
    const name = element('span', 'plate-nick', shownNickname(previous.winner_nickname));
    li.append('В прошлом раунде ', name, ` забрал ${prize}`);
  } else li.textContent = `В прошлом раунде победила песчинка №${previous.winner_grain} — ${prize}`;
  return li;
}
const plateKey = (previous) => `p:${previous.id}:${previous.winner_nickname}:${previous.winner_is_mine}:${previous.prize_nanoton}:${previous.grain_count}`;
// What the game says to the player is a line of this chat, as in the prototype (there
// are no pop-ups): «Вы вошли через Telegram как … (тест)», «Вы купили …», errors — on the
// yellow plate. They live on this page only and stand where they were said: after the
// throw rows the chat had then, so a row that comes later goes below them, as in a chat
// (a line said in another round goes to the top).
const LOCAL_ROWS = 24;
let localRows = [], localSeq = 0;
const lastRowNumber = (data) => (data?.grains ?? []).reduce((top, grain) => (grain.round_id === data.round.id ? Math.max(top, grain.number) : top), 0);
function addLocal(row, { top = false } = {}) {
  localSeq += 1;
  localRows.push({ ...row, key: `l:${localSeq}`, seq: localSeq, at: Date.now(),
    round: top ? null : snapshot?.round.id ?? null, after: lastRowNumber(snapshot) });
  if (localRows.length > LOCAL_ROWS) localRows.shift();
  renderFeed(snapshot);
}
function say(text) {
  if (typeof text !== 'string' || !text) return;
  // the same error again within seconds (a failing refresh) is not written twice
  const last = localRows.at(-1);
  if (last?.text === text && Date.now() - last.at < 10000) return;
  addLocal({ text, make: () => element('li', 'sys', text) });
}

function renderFeed(data) {
  // Each row has a place: a throw stands at its number, the plate after the throws that
  // were there when the round was opened, the near-full line between №450 and №451.
  const items = [];
  const push = (pos, sub, key, make) => items.push({ pos, sub, key, make });
  const round = data?.round;
  if (data) {
    const { previous } = data;
    const grains = data.grains.filter((grain) => grain.round_id === round.id);
    if (chatRound !== round.id) {
      chatRound = round.id;
      plateAt = grains.reduce((top, grain) => Math.max(top, grain.number), 0);
    }
    if (previous?.winner_grain) push(plateAt + 0.5, 0, plateKey(previous), () => plateRow(previous));
    if (nearSignalled === round.id) push(NEAR_FULL + 0.5, 0, `n:${round.id}`, () => element('li', 'sys', 'Банка почти полна — осталось меньше 50 бросков'));
    for (const grain of grains) push(grain.number, 0, grainKey(grain), () => throwRow(grain));
  }
  for (const row of localRows) push(round && row.round === round.id ? row.after + 0.5 : -1, row.seq, row.key, row.make);
  items.sort((a, b) => a.pos - b.pos || a.sub - b.sub);
  if (!items.length) {
    if (!data) return;
    push(0, 0, 'empty', () => element('li', 'muted', 'В этом раунде пока нет бросков.'));
  }
  const shown = items.slice(-CHAT_ROWS);
  const keys = shown.map((item) => item.key);
  const list = $('activityList');
  if (keys.length === chatKeys.length && keys.every((key, n) => key === chatKeys[n])) return;
  // The feed is aria-live (audit L5): new rows are appended at the bottom and the
  // oldest dropped at the top instead of rebuilding the list, so a screen reader
  // announces each new throw once and nothing while the round is quiet.
  const drop = chatKeys.findIndex((key) => key === keys[0]);
  const kept = drop < 0 ? 0 : chatKeys.length - drop;
  if (drop >= 0 && kept <= keys.length && chatKeys.slice(drop).every((key, n) => key === keys[n])) {
    for (let n = 0; n < drop; n++) list.firstElementChild?.remove();
    for (const item of shown.slice(kept)) list.append(item.make());
  } else {
    list.replaceChildren(...shown.map((item) => item.make()));
  }
  chatKeys = keys;
}

// Dev site only (config.test_coins, never the live one): invented viewers «throw» into
// the chat every 4–9 s, as in the prototype, five of them already there on entering.
// Chat lines only, without a number: the counter, the pot, the jar and every №N stay
// the database's (real throws are tested there), and nothing is sent anywhere.
const FAKE_NICKS = ['lexa_ton', 'marina.k', 'Тёмный_Лорд', 'kris', 'дед_инсайд', 'sasha_k', 'vovan228'];
let fakeTimer = null;
function fakeThrow(index, options) {
  const nick = FAKE_NICKS[index];
  addLocal({ text: `${nick} закинул`, make: () => {
    const li = element('li', 'throw', '');
    const name = element('b', '', nick);
    name.style.color = NICK_COLORS[index % NICK_COLORS.length];
    li.append(name, ' ', element('span', 'muted', 'закинул песчинку'));
    return li;
  } }, options);
}
function startFakeViewers() {
  if (fakeTimer) return;
  for (let n = 0; n < 5; n++) fakeThrow(n, { top: true });
  const next = () => {
    fakeTimer = setTimeout(() => {
      // not behind the slot-machine gate, and not while the jar is tipped
      if (snapshot?.round.status === 'open' && !document.documentElement.classList.contains('gated')) {
        fakeThrow(Math.floor(Math.random() * FAKE_NICKS.length));
      }
      next();
    }, 4000 + Math.random() * 5000);
  };
  next();
}

// The ticker (efir.js) says which jar is on and who took the last one, as in the prototype.
let tickerText = '';
function renderTicker({ round, previous }) {
  const parts = [`Банка ${String(round.id).padStart(4, '0')} — ${round.grain_count} из ${ROUND_CAPACITY}`];
  if (previous?.winner_grain) {
    const who = previous.winner_is_mine === true ? 'вы' : typeof previous.winner_nickname === 'string'
      ? shownNickname(previous.winner_nickname) : `песчинка №${previous.winner_grain}`;
    parts.push(`Занос прошлого раунда — ${who} +${formatTon(nano(previous.prize_nanoton) ?? potNano(previous), { min: 2 })} TON`);
  }
  const text = parts.join('\n');
  if (text === tickerText) return;
  tickerText = text;
  signal('ticker', { parts });
}

// 50 segments, one per 10 throws; red from 450 on (prototype).
function renderSegments(count) {
  const segs = $('segs');
  if (!segs.children.length) for (let n = 0; n < 50; n++) segs.append(document.createElement('span'));
  const on = Math.round(count / 10);
  [...segs.children].forEach((seg, n) => { seg.className = n < on ? (count >= NEAR_FULL ? 'hot' : 'on') : ''; });
}
// Your throw lands: its segment flashes (prototype).
addEventListener('burmalda:throw', (event) => {
  const number = event.detail?.number;
  if (!Number.isInteger(number)) return;
  setTimeout(() => {
    const seg = $('segs').children[Math.min(49, Math.round(number / 10) - 1)];
    if (!seg) return;
    seg.classList.add('new');
    setTimeout(() => seg.classList.remove('new'), 700);
  }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 420);
});

// Static jar: the sand level follows the round's count (a picture, not physics).
function renderStaticJar(round) {
  const level = Math.min(1, round.grain_count / ROUND_CAPACITY);
  const height = Math.round(level * 200);
  $('staticSand').setAttribute('y', String(258 - height));
  $('staticSand').setAttribute('height', String(height));
}

// The database closed the round: the title changes at once for «Следить за банкой»;
// the winner shows when the tipping animation ends, at once without a running 3D
// scene or in a background tab, and in any case within WINNER_CAP_MS.
function roundTipped(round) {
  if (watching && titledRound !== round.id) {
    titledRound = round.id;
    document.title = `Раунд #${round.id} завершён — Бурмалда`;
  }
  if (sceneMode !== '3d' || document.hidden || sandScene?.finished) { showWinner(); return; }
  if (winnerRound !== round.id) {
    winnerRound = round.id;
    clearTimeout(winnerTimer);
    winnerTimer = setTimeout(showWinner, WINNER_CAP_MS);
  }
}

function render(data) {
  const changed = snapshot?.round.id !== data.round.id;
  // the jar crossing the near-full mark while you watch (not on load)
  if (!changed && snapshot && data.round.status === 'open' && snapshot.round.grain_count < NEAR_FULL &&
    data.round.grain_count >= NEAR_FULL && nearSignalled !== data.round.id) {
    nearSignalled = data.round.id; signal('near');
  }
  snapshot = data;
  const { round } = data;
  try { sessionStorage.setItem('sand-jar:round', String(round.id)); } catch { /* view persistence is optional */ }
  if (changed) {
    $('winnerOverlay').classList.remove('show');
    document.querySelector('.jar-stage').classList.remove('tipping');
    clearTimeout(winnerTimer);
    winnerTimer = null;
    winnerRound = null;
  }
  $('potValue').textContent = potText(round);
  $('roundNumber').textContent = String(round.id).padStart(4, '0');
  $('rulesShare').textContent = `${100 - commissionOf(round)}%`;
  $('rulesFee').textContent = `${commissionOf(round)}%`;
  const tipped = round.status === 'tipped';
  $('grainCount').textContent = throwsLeftText(Math.max(0, ROUND_CAPACITY - round.grain_count));
  $('grainCount').dataset.count = String(round.grain_count);
  renderSegments(round.grain_count);
  $('statusLabel').textContent = tipped ? 'РАУНД ЗАВЕРШЁН' : 'ДО ЗАНОСА';
  $('statusHint').textContent = tipped ? 'Результат зафиксирован в базе данных.' : `${round.grain_count} из ${ROUND_CAPACITY} бросков. Победителя определяет сервер.`;
  renderFeed(data);
  renderTicker(data);
  bridge?.update(data, Boolean(store?.pending));
  if (sceneMode === 'static') renderStaticJar(round);
  if (tipped) document.querySelector('.jar-stage').classList.add('tipping');
  if (tipped) roundTipped(round);
  updateButton();
}

function showWinner() {
  if (snapshot?.round.status !== 'tipped' || !snapshot.round.winner_grain) return;
  clearTimeout(winnerTimer);
  winnerTimer = null;
  const { round } = snapshot;
  const mineWon = snapshot.mine?.includes(round.winner_grain) === true;
  // «Песчинка №123 — ваша» / «— vovan228» (when the feed knows the name) / «Песчинка №123», as in the prototype.
  const winnerGrain = snapshot.grains.find((grain) => grain.round_id === round.id && grain.number === round.winner_grain);
  $('winnerWho').replaceChildren(`Песчинка №${round.winner_grain}`);
  if (mineWon) $('winnerWho').append(' — ваша');
  else if (winnerGrain) $('winnerWho').append(' — ', element('span', '', shownNickname(winnerGrain.nickname)));
  // Same promise as the rules: the owner of the winning grain gets the pot minus
  // the game's commission on the balance (the database pays it with the last throw).
  const share = `${100 - commissionOf(round)}% банка (${potText(round)})`;
  $('winnerCopy').textContent = mineWon
    ? `Раунд #${round.id} · вам — ${share} на баланс. Вывести можно в профиле.`
    : `Раунд #${round.id} · хозяин песчинки #${round.winner_grain} получает ${share} на баланс. Результат из базы данных.`;
  $('winnerPot').textContent = `+${formatTon(prizeNano(round), { min: 2 })} TON`;
  if (mineWon) void profile?.refreshBalances();
  $('winnerOverlay').classList.add('show');
  if (endSignalled !== round.id) { endSignalled = round.id; signal('round-end', { win: mineWon }); }
  if (watching) { titledRound = round.id; document.title = `Раунд #${round.id} завершён — Бурмалда`; }
}

async function refresh() {
  try { await store?.refresh(); }
  catch (error) { connection('offline'); say(error.message || 'Не удалось прочитать состояние игры.'); }
}

let checkingBalance = false;
async function throwMine({ propagate = false } = {}) {
  if (checkingBalance) return null;
  // Looks empty here: ask the server once — a top-up may have landed since (audit H4).
  if (grainBalance() === 0 && !store?.pending && !$('throwButton').disabled && profile) {
    checkingBalance = true;
    try { await profile.refreshBalances(); }
    finally { checkingBalance = false; }
  }
  // no grains left: nothing is thrown, the stream answers with an "out of grains" meme
  if (grainBalance() === 0 && !store?.pending && !$('throwButton').disabled) {
    signal('empty');
    say('Песчинки кончились — купите ещё, чтобы бросать.');
    if (propagate) throw new Error('Песчинки кончились.');
    return null;
  }
  if ($('throwButton').disabled) {
    if (propagate) throw new Error('Бросок сейчас недоступен.');
    return null;
  }
  timingMark('throw.click');
  busy = true;
  updateButton();
  try {
    const result = await store.throwGrain();
    bridge?.confirm(result); // Only after successful RPC, never optimistic.
    if (Number.isInteger(result.grain_balance)) profile?.setBalances({ grain_balance: result.grain_balance });
    // If our Realtime INSERT arrived before the RPC response, expose its real metadata only now,
    // after core confirmation and the confirmed-grain animation have been applied.
    store.flushDeferredRealtime(result);
    // A confirmed throw is its own chat row, «вы закинули №N», as in the prototype (it comes
    // with the grain's row); only a repeated request says that nothing was thrown twice.
    if (result.replayed) say(`Песчинка №${result.grain_number} уже в банке — повтор без второго броска.`);
    if (!result.replayed) signal('throw', { number: result.grain_number });
    syncCooldown();
    return result;
  } catch (error) {
    say(error.message || 'Не удалось отправить бросок.');
    syncCooldown();
    if (error?.code === 'PT402') { profile?.setBalances({ grain_balance: 0 }); shop?.open(); }
    // Only ambiguous transport/server failures need an immediate reconciliation:
    // the write may have committed even though its response was lost.
    if (error?.ambiguous) store?.scheduleRefresh(0);
    if (propagate) throw error;
    return null;
  } finally {
    busy = false;
    updateButton();
  }
}

async function nextRound() {
  if (busy || !store) return;
  try { await store.followActive(); document.title = 'Бурмалда'; }
  catch (error) { connection('offline'); say(error.message); }
}

$('throwButton').addEventListener('click', () => { void throwMine(); });
$('modalThrow').addEventListener('click', () => { $('howModal').close(); void throwMine(); });
$('howButton').addEventListener('click', () => $('howModal').showModal());
$('closeHow').addEventListener('click', () => $('howModal').close());
$('howModal').addEventListener('click', (event) => { if (event.target === $('howModal')) $('howModal').close(); });
$('nextRoundButton').addEventListener('click', nextRound);

// The profile and shop buttons answer from the first second (audit2 L3): until
// the profile is known the dialog says «Загружаем профиль…», and what was asked
// for opens as soon as it is.
let openWhenReady = null;
function openSoon(what) {
  if (profile?.ready()) {
    if (what === 'shop') shop.open(); else profile.open();
    return;
  }
  openWhenReady = what;
  if (!initializing) $('profileLoading').textContent = 'Профиль не загрузился. Проверьте связь и нажмите «Обновить состояние».';
  else $('profileLoading').textContent = 'Загружаем профиль…';
  $('profileLogin').hidden = true;
  $('profileAccount').hidden = true;
  $('profileLoading').hidden = false;
  if (!$('profileModal').open) $('profileModal').showModal();
}
function openPending() {
  const what = openWhenReady;
  openWhenReady = null;
  if (!what || !$('profileModal').open) return;
  if (what === 'shop' && profile.signedIn()) { $('profileModal').close(); shop.open(); }
  else profile.open();
}
$('profileButton').addEventListener('click', () => openSoon('profile'));
$('balanceChip').addEventListener('click', () => openSoon('profile'));
$('buyButton').addEventListener('click', () => openSoon('shop'));
$('closeProfile').addEventListener('click', () => $('profileModal').close());
$('profileModal').addEventListener('close', () => { openWhenReady = null; });
$('resetButton').addEventListener('click', () => store?.userId ? refresh() : initialize());
$('notifyButton').addEventListener('click', () => {
  watching = !watching;
  $('notifyButton').classList.toggle('active', watching);
  $('notifyButton').querySelector('strong').textContent = watching ? 'Вы следите за банкой' : 'Следить за банкой';
  $('notifyButton').querySelector('small').textContent = 'Уведомление в этой вкладке';
});
window.addEventListener('online', () => { if (store?.userId) void refresh(); else void initialize(); });
window.addEventListener('offline', () => connection('offline'));
window.addEventListener('storage', (event) => {
  if (event.key && (event.key === store?.cooldownKey || event.key === store?.rateLimitKey)) syncCooldown();
});
// The game state is re-read by GameStore itself when the tab comes back (it also
// stops polling while the tab is hidden).
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  void profile?.refreshBalances(); // a top-up or a purchase may have happened elsewhere
});

let initializing;
function initialize() {
  if (initializing) return initializing;
  initializing = (async () => {
    try {
      // Auth is shared via localStorage; pending throws are isolated per tab.
      const client = await getSupabaseClient();
      const configLoad = loadConfig();
      store ??= new GameStore(client, {
        storage: sessionStorage,
        onSnapshot: render,
        onConnection: connection,
        throwRequest: createThrowRequest(client),
      });
      const saved = sessionStorage.getItem('sand-jar:round');
      if (saved && /^\d+$/.test(saved)) store.watchId = Number(saved);
      await store.start();
      const config = await configLoad;
      grainPriceNano = nano(config.grain_price_nanoton) ?? grainPriceNano;
      if (snapshot) render(snapshot);
      // The profile decides whose grains and TON this session spends.
      if (!profile) {
        const api = createApi(client);
        profile = createProfile({ client, api, config, say, signal, onChange: updateButton });
        shop = createShop({ api, profile, config, say, signal });
        if (config.test_coins === true) startFakeViewers();
      }
      await profile.start();
      openPending();
      syncCooldown();
    } catch (error) {
      connection('offline');
      if (!profile?.ready()) $('profileLoading').textContent = 'Профиль не загрузился. Проверьте связь и нажмите «Обновить состояние».';
      $('statusLabel').textContent = 'ПОДКЛЮЧЕНИЕ НЕ ГОТОВО';
      $('statusHint').textContent = error.message || 'Проверьте подключение и конфигурацию Supabase.';
      say($('statusHint').textContent);
    }
  })().finally(() => { initializing = null; });
  return initializing;
}
void initialize();

// Keep the existing browser tools, routed through the same server-authoritative flow.
if (document.modelContext?.registerTool) {
  const inputSchema = { type: 'object', properties: {}, additionalProperties: false };
  const validate = (input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) throw new Error('Параметры не нужны.');
  };
  for (const tool of [
    { name: 'read_jar_state', title: 'Проверить состояние банки',
      description: 'Прочитать последнее подтверждённое состояние БД без изменения игры.',
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute(input) {
        validate(input);
        if (!snapshot) throw new Error('Состояние БД ещё не загружено.');
        return { round: snapshot.round.id, potTon: formatTon(potNano(snapshot.round), { max: 9 }), grains: snapshot.round.grain_count,
          status: snapshot.round.status, winnerGrain: snapshot.round.winner_grain, connected,
          myGrains: [...(snapshot.mine ?? [])] };
      } },
    { name: 'throw_demo_grain', title: 'Бросить песчинку',
      description: 'Бросить одну купленную песчинку через Worker → Supabase throw_grain. Тратит баланс песчинок.',
      annotations: { readOnlyHint: false, untrustedContentHint: true },
      async execute(input) {
        validate(input);
        if ($('throwButton').disabled) throw new Error('Бросок сейчас недоступен.');
        return throwMine({ propagate: true });
      } },
  ]) {
    try { Promise.resolve(document.modelContext.registerTool({ ...tool, inputSchema })).catch(() => {}); }
    catch { /* Optional browser API is not available everywhere. */ }
  }
}
