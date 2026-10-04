import { SandScene } from './sand-scene.js';
import { getSupabaseClient } from './supabase-client.js';
import { createThrowRequest } from './throw-client.js';
import { GameStore, ROUND_CAPACITY, potCents } from './game-store.js';
import { SceneSync } from './scene-sync.js';
import { timingMark } from './timing.js';
import { createShop } from './shop.js';
import { createAccount } from './account.js';

const $ = (id) => document.getElementById(id);
const money = (cents) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
let store, snapshot, bridge, busy = false, connected = false, sceneReady = false, sceneFailed = false;
let toastTimer, cooldownTimer, watching = false, shop = null, account = null;
const sandScene = new SandScene($('jarCanvas'), {
  state: ({ ready, reset }) => {
    if (reset) { sceneReady = ready; bridge?.ready(); updateButton(); }
  },
  // Physical overflow is visual only. Only rounds.status can end the game.
  overflow: () => {},
  finished: () => showWinner(),
  error: (message) => { sceneFailed = true; updateButton(); showToast(message); showWinner(); },
});
bridge = new SceneSync(sandScene, () => { sceneReady = false; updateButton(); });
sandScene.reset(-1); // reset(0) still seeds the existing physics' mound.

function showToast(message) {
  $('toast').textContent = message;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 4500);
}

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

// Purchased grains left; null while unknown (the server enforces it on throw).
function grainBalance() {
  return shop?.balance() ?? null;
}

function updateButton() {
  const balance = grainBalance();
  $('throwPrice').textContent = balance == null ? 'загружаем баланс…'
    : balance > 0 ? `у вас песчинок: ${balance}` : 'песчинок нет · купите, чтобы бросить';
  const cooldownRemaining = cooldownRemainingMs();
  const rateLimitRemaining = rateLimitRemainingMs();
  const cooldownBlocked = cooldownRemaining > 0 && !store?.pending;
  const rateLimitBlocked = rateLimitRemaining > 0;
  const waitRemaining = Math.max(rateLimitRemaining, cooldownBlocked ? cooldownRemaining : 0);
  const disabled = !store?.userId || !snapshot || !connected || busy || cooldownBlocked || rateLimitBlocked ||
    !sceneReady || sceneFailed || (snapshot.round.status !== 'open' && !store.pending) ||
    (balance === 0 && !store.pending);
  $('throwButton').disabled = disabled;
  $('modalThrow').disabled = disabled;
  $('throwButton').querySelector('strong').textContent = busy ? 'ОТПРАВЛЯЕМ…' :
    waitRemaining > 0 ? `ПОДОЖДИТЕ ${Math.max(1, Math.ceil(waitRemaining / 1000))} С` :
      store?.pending ? 'ПОВТОРИТЬ ЗАПРОС' : 'БРОСИТЬ ПЕСЧИНКУ';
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

function renderHistory({ grains, round }) {
  $('activityList').replaceChildren();
  for (const grain of grains.slice(0, 9)) {
    const mine = grain.is_mine === true;
    const li = document.createElement('li');
    const avatar = element('span', 'avatar', mine ? 'Я' : grain.nickname.slice(0, 1));
    avatar.style.setProperty('--avatar', mine ? 'rgba(246,184,63,.16)' : '#253433');
    const copy = element('span', 'activity-copy', '');
    copy.append(element('strong', '', mine ? 'Ваша песчинка' : grain.nickname), element('small', '', `песчинка #${grain.number}`));
    const time = element('time', 'activity-time', new Date(grain.created_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }));
    time.dateTime = grain.created_at;
    time.title = new Date(grain.created_at).toLocaleString('ru-RU');
    li.append(avatar, copy, time);
    $('activityList').append(li);
  }
  if (!grains.length) $('activityList').append(element('li', '', 'В этом раунде пока нет бросков.'));
  const mine = grains.filter((grain) => grain.is_mine === true);
  $('myList').replaceChildren();
  for (const grain of mine) {
    const li = document.createElement('li');
    const dot = element('span', 'grain-dot', '');
    dot.style.background = dot.style.color = '#f3d48d';
    li.append(dot, element('strong', '', `Песчинка #${grain.number}`),
      element('small', '', round.status === 'open' ? 'внутри банки' : grain.number === round.winner_grain ? 'победитель' : 'раунд завершён'));
    $('myList').append(li);
  }
  $('emptyMy').style.display = mine.length ? 'none' : '';
  $('myCountBadge').textContent = mine.length;
}

function render(data) {
  const changed = snapshot?.round.id !== data.round.id;
  snapshot = data;
  const { round, previous } = data;
  try { sessionStorage.setItem('sand-jar:round', String(round.id)); } catch { /* view persistence is optional */ }
  if (changed) {
    $('winnerOverlay').classList.remove('show');
    document.querySelector('.jar-stage').classList.remove('tipping');
  }
  $('potValue').textContent = money(potCents(round));
  $('grainCount').textContent = round.grain_count.toLocaleString('ru-RU');
  $('roundNumber').textContent = `#${String(round.id).padStart(4, '0')}`;
  $('previousPot').textContent = previous ? money(potCents(previous)) : '—';
  $('previousWinner').textContent = previous ? `раунд #${previous.id} · песчинка #${previous.winner_grain}` : 'завершённых раундов нет';
  const fill = round.grain_count / ROUND_CAPACITY;
  const tipped = round.status === 'tipped';
  $('dangerFill').style.width = `${fill * 100}%`;
  $('statusLabel').textContent = tipped ? 'РАУНД ЗАВЕРШЁН' : fill < .45 ? 'СПОКОЙНО' : fill < .9 ? 'ЗАПОЛНЯЕТСЯ' : 'ПОЧТИ ПОЛНА';
  $('statusHint').textContent = tipped ? 'Результат зафиксирован в базе данных.' : `${round.grain_count} из ${ROUND_CAPACITY} бросков. Победителя определяет сервер.`;
  $('dangerBadgeText').textContent = tipped ? 'БАНКА ОПРОКИНУЛАСЬ' : 'БАНКА ' + (fill < .45 ? 'ДЕРЖИТСЯ' : 'ЗАПОЛНЯЕТСЯ');
  renderHistory(data);
  bridge.update(data, Boolean(store.pending));
  if (tipped) document.querySelector('.jar-stage').classList.add('tipping');
  if (tipped && (sandScene.finished || sceneFailed)) showWinner();
  updateButton();
}

function showWinner() {
  if (snapshot?.round.status !== 'tipped' || !snapshot.round.winner_grain) return;
  const { round, grains } = snapshot;
  const winner = grains.find((grain) => grain.number === round.winner_grain);
  $('winnerGrain').textContent = `#${round.winner_grain}`;
  $('winnerTitle').textContent = winner?.is_mine === true ? 'Ваша песчинка победила!' : `Песчинка #${round.winner_grain} победила`;
  $('winnerCopy').textContent = `Раунд #${round.id} · результат из БД. Без денежных выплат.`;
  $('winnerPot').textContent = money(potCents(round));
  $('winnerOverlay').classList.add('show');
  if (watching) document.title = `Раунд #${round.id} завершён — Sand Jar`;
}

async function refresh() {
  try { await store?.refresh(); }
  catch (error) { connection('offline'); showToast(error.message || 'Не удалось прочитать состояние игры.'); }
}

async function throwMine({ propagate = false } = {}) {
  if ($('throwButton').disabled) {
    if (propagate) throw new Error('Бросок сейчас недоступен.');
    return null;
  }
  timingMark('throw.click');
  busy = true;
  updateButton();
  try {
    const result = await store.throwGrain();
    bridge.confirm(result); // Only after successful RPC, never optimistic.
    if (Number.isInteger(result.grain_balance)) shop?.setBalance(result.grain_balance);
    // If our Realtime INSERT arrived before the RPC response, expose its real metadata only now,
    // after core confirmation and the confirmed-grain animation have been applied.
    store.flushDeferredRealtime(result);
    showToast(`Песчинка #${result.grain_number} подтверждена${result.replayed ? ' · повтор без второго броска' : ''}`);
    syncCooldown();
    return result;
  } catch (error) {
    showToast(error.message || 'Не удалось отправить бросок.');
    syncCooldown();
    if (error?.code === 'PT402') { shop?.setBalance(0); shop?.open(); }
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
  try { await store.followActive(); document.title = 'Sand Jar — живая банка'; }
  catch (error) { connection('offline'); showToast(error.message); }
}

function switchTab(tab) {
  for (const name of ['activity', 'my']) {
    $(name + 'Tab').classList.toggle('active', tab === name);
    $(name + 'Tab').setAttribute('aria-selected', String(tab === name));
    $(name + 'Content').classList.toggle('active', tab === name);
  }
}
$('throwButton').addEventListener('click', () => { void throwMine(); });
$('modalThrow').addEventListener('click', () => { $('howModal').close(); void throwMine(); });
$('activityTab').addEventListener('click', () => switchTab('activity'));
$('myTab').addEventListener('click', () => switchTab('my'));
$('howButton').addEventListener('click', () => $('howModal').showModal());
$('closeHow').addEventListener('click', () => $('howModal').close());
$('howModal').addEventListener('click', (event) => { if (event.target === $('howModal')) $('howModal').close(); });
$('nextRoundButton').addEventListener('click', nextRound);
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
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });

let initializing;
function initialize() {
  if (initializing) return initializing;
  initializing = (async () => {
    try {
      // Auth is shared via localStorage; pending throws are isolated per tab.
      const client = await getSupabaseClient();
      store ??= new GameStore(client, {
        storage: sessionStorage,
        onSnapshot: render,
        onConnection: connection,
        throwRequest: createThrowRequest(client),
      });
      const saved = sessionStorage.getItem('sand-jar:round');
      if (saved && /^\d+$/.test(saved)) store.watchId = Number(saved);
      await store.start();
      // Connecting or dropping a wallet changes whose grains this session spends.
      try {
        account ??= await createAccount({ client, showToast, onChange: (balance) => {
          if (Number.isInteger(balance)) shop?.setBalance(balance);
          else void shop?.refresh();
        } });
      } catch { /* TON Connect did not load: the game stays viewable, buying is unavailable. */ }
      shop ??= createShop({ client, account, showToast, onBalance: updateButton });
      void shop.refresh();
      syncCooldown();
    } catch (error) {
      connection('offline');
      $('statusLabel').textContent = 'ПОДКЛЮЧЕНИЕ НЕ ГОТОВО';
      $('statusHint').textContent = error.message || 'Проверьте подключение и конфигурацию Supabase.';
      showToast($('statusHint').textContent);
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
        return { round: snapshot.round.id, pot: potCents(snapshot.round) / 100, grains: snapshot.round.grain_count,
          status: snapshot.round.status, winnerGrain: snapshot.round.winner_grain, connected,
          myGrains: snapshot.grains.filter((g) => g.is_mine === true).map((g) => g.number) };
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
