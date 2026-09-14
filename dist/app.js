import { SandScene } from './sand-scene.js';
import { CAPACITY as NOMINAL_CAPACITY } from './cellular-sand.mjs';

const canvas = document.querySelector('#jarCanvas');
const stage = document.querySelector('.jar-stage');
const throwButton = document.querySelector('#throwButton');
const potValue = document.querySelector('#potValue');
const grainCountEl = document.querySelector('#grainCount');
const dangerFill = document.querySelector('#dangerFill');
const statusLabel = document.querySelector('#statusLabel');
const statusHint = document.querySelector('#statusHint');
const dangerBadgeText = document.querySelector('#dangerBadgeText');
const activityList = document.querySelector('#activityList');
const myList = document.querySelector('#myList');
const emptyMy = document.querySelector('#emptyMy');
const myCountBadge = document.querySelector('#myCountBadge');
const winnerOverlay = document.querySelector('#winnerOverlay');
const winnerGrain = document.querySelector('#winnerGrain');
const winnerTitle = document.querySelector('#winnerTitle');
const winnerCopy = document.querySelector('#winnerCopy');
const winnerPot = document.querySelector('#winnerPot');
const roundCountdown = document.querySelector('#roundCountdown');
const toast = document.querySelector('#toast');

const names = ['0x7A…E42', 'mango.eth', '0xF1…9C0', 'sandman', '0x3B…812', 'pixel.eth', '0xA8…11D', 'kozmo', '0xD4…76A'];
let myGrains = [];
let foreignTimer;
let countdownTimer;
let toastTimer;
let winningGrain = null;
let state = {
  round: 42,
  count: 1842,
  pot: 487.25,
  danger: 0.62,
  tipped: false,
  throwing: false,
};

const sandScene = new SandScene(canvas, {
  state: ({ count, escaped, ready, reset }) => {
    state.count = Math.max(count, sandScene.count);
    grainCountEl.textContent = (count - escaped).toLocaleString('ru-RU');
    if (state.tipped) {
      dangerBadgeText.textContent = `ВЫСЫПАЛОСЬ ${escaped.toLocaleString('ru-RU')}`;
    } else {
      state.danger = Math.min(.999, count / NOMINAL_CAPACITY);
      dangerFill.style.width = `${state.danger * 100}%`;
    }
    if (ready && !state.throwing && !state.tipped) throwButton.disabled = false;
    if (reset) { seedActivity(); updateUI(); }
  },
  overflow: () => tipRound(),
  finished: () => showWinner(),
  error: (message) => { throwButton.disabled = true; showToast(message); },
});
function addParticle({ mine = false } = {}) { return sandScene.add(mine); }
function buildInitialGrains() {
  throwButton.disabled = true;
  sandScene.reset(state.round === 42 ? .36 : .24);
}

function formatMoney(value) {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function updateUI() {
  potValue.textContent = formatMoney(state.pot);
  grainCountEl.textContent = state.count.toLocaleString('ru-RU');
  document.querySelector('#roundNumber').textContent = `#${String(state.round).padStart(4, '0')}`;
  dangerFill.style.width = `${Math.min(100, state.danger * 100)}%`;
  const status = state.danger < .45
    ? ['СПОКОЙНО', 'Банка пока держится уверенно.']
    : state.danger < .72
      ? ['ЗАПОЛНЯЕТСЯ', 'Новые песчинки оседают и скатываются по поверхности.']
      : state.danger < .9
        ? ['ПОЧТИ ПОЛНА', 'Песок приближается к горлышку.']
        : ['НА ГРАНИ', 'Следующий бросок может стать последним.'];
  statusLabel.textContent = status[0];
  statusHint.textContent = status[1];
  dangerBadgeText.textContent = `БАНКА ${status[0] === 'СПОКОЙНО' ? 'ДЕРЖИТСЯ' : status[0]}`;
  statusLabel.style.color = state.danger > .72 ? '#ff845f' : '#ffd46a';
  myCountBadge.textContent = myGrains.length;
  document.querySelector('#onlineCount').textContent = Math.round(260 + Math.random() * 48);
}

function addActivity(name, number, mine = false) {
  const li = document.createElement('li');
  li.innerHTML = `
    <span class="avatar" style="--avatar:${mine ? 'rgba(246,184,63,.16)' : 'hsl(' + Math.round(Math.random()*360) + ' 18% 20%)'}">${mine ? 'Я' : name.charAt(0).toUpperCase()}</span>
    <span class="activity-copy"><strong>${mine ? 'Ваша песчинка' : name}</strong><small>бросил${mine ? 'и' : ''} песчинку #${number}</small></span>
    <span class="activity-time">сейчас</span>`;
  activityList.prepend(li);
  while (activityList.children.length > 9) activityList.lastElementChild.remove();
}

function addMyGrain(number, color) {
  const item = { number, color };
  myGrains.unshift(item);
  const li = document.createElement('li');
  li.dataset.number = number;
  li.innerHTML = `<span class="grain-dot" style="color:${color};background:${color}"></span><strong>Песчинка #${number}</strong><small>внутри банки</small>`;
  myList.prepend(li);
  emptyMy.style.display = 'none';
  myCountBadge.textContent = myGrains.length;
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}

function completeThrow(mine) {
  state.count += 1;
  state.pot += .25;
  state.danger = Math.min(.999, state.count / NOMINAL_CAPACITY);
  const number = state.count;
  const color = addParticle({ mine });
  addActivity(mine ? 'Вы' : names[Math.floor(Math.random() * names.length)], number, mine);
  if (mine) {
    addMyGrain(number, color);
    showToast(`Песчинка #${number} летит в банку`);
  }
  updateUI();
}

function throwMine() {
  if (state.throwing || state.tipped) return;
  state.throwing = true;
  throwButton.disabled = true;
  completeThrow(true);
  setTimeout(() => {
    state.throwing = false;
    throwButton.disabled = state.tipped;
  }, 560);
}

function foreignThrow() {
  if (!state.tipped && !state.throwing) completeThrow(false);
  scheduleForeignThrow();
}

function scheduleForeignThrow() {
  clearTimeout(foreignTimer);
  foreignTimer = setTimeout(foreignThrow, 2200 + Math.random() * 2800);
}

function tipRound() {
  if (state.tipped) return;
  state.tipped = true;
  clearTimeout(foreignTimer);
  throwButton.disabled = true;
  stage.classList.add('tipping');
  sandScene.tip();
  document.querySelector('#tipDemoButton').disabled = true;
  statusLabel.textContent = 'ПЕРЕВОРОТ';
  statusHint.textContent = 'Песчинки высыпаются через горлышко и остаются на столе.';
  const userWins = myGrains.length > 0 && Math.random() < Math.min(.55, myGrains.length / Math.max(6, state.count * .002));
  const chosen = userWins
    ? myGrains[Math.floor(Math.random() * myGrains.length)].number
    : Math.max(1, state.count - Math.floor(Math.random() * Math.min(state.count, 1600)));
  winningGrain = { chosen, userWins };
}

function showWinner() {
    if (!state.tipped || !winningGrain) return;
    const { chosen, userWins } = winningGrain;
    winnerGrain.textContent = `#${chosen}`;
    winnerTitle.textContent = userWins ? 'Ваша песчинка победила!' : `Песчинка #${chosen} победила`;
    winnerCopy.textContent = 'Демонстрационный результат раунда — без реальных ставок.';
    winnerPot.textContent = formatMoney(state.pot);
    winnerOverlay.classList.add('show');
    startCountdown();
}

function startCountdown() {
  let left = 8;
  roundCountdown.textContent = left;
  clearInterval(countdownTimer);
  countdownTimer = setInterval(() => {
    left -= 1;
    roundCountdown.textContent = left;
    if (left <= 0) startNextRound();
  }, 1000);
}

function startNextRound() {
  clearInterval(countdownTimer);
  state.round += 1;
  state.count = 220 + Math.floor(Math.random() * 180);
  state.pot = 75 + Math.random() * 45;
  state.danger = .2 + Math.random() * .08;
  state.tipped = false;
  state.throwing = false;
  winningGrain = null;
  document.querySelector('#tipDemoButton').disabled = false;
  myGrains = [];
  myList.innerHTML = '';
  emptyMy.style.display = '';
  winnerOverlay.classList.remove('show');
  stage.classList.remove('tipping', 'shake', 'impact');
  throwButton.disabled = false;
  buildInitialGrains();
  seedActivity();
  updateUI();
  scheduleForeignThrow();
  showToast(`Раунд #${String(state.round).padStart(4, '0')} начался`);
}

function seedActivity() {
  activityList.innerHTML = '';
  for (let i = 0; i < 6; i += 1) addActivity(names[i % names.length], state.count - i);
}

function switchTab(tab) {
  const isActivity = tab === 'activity';
  document.querySelector('#activityTab').classList.toggle('active', isActivity);
  document.querySelector('#myTab').classList.toggle('active', !isActivity);
  document.querySelector('#activityTab').setAttribute('aria-selected', String(isActivity));
  document.querySelector('#myTab').setAttribute('aria-selected', String(!isActivity));
  document.querySelector('#activityContent').classList.toggle('active', isActivity);
  document.querySelector('#myContent').classList.toggle('active', !isActivity);
}

throwButton.addEventListener('click', throwMine);
document.querySelector('#tipDemoButton').addEventListener('click', tipRound);
document.querySelector('#modalThrow').addEventListener('click', () => {
  document.querySelector('#howModal').close();
  throwMine();
});
document.querySelector('#activityTab').addEventListener('click', () => switchTab('activity'));
document.querySelector('#myTab').addEventListener('click', () => switchTab('my'));
document.querySelector('#howButton').addEventListener('click', () => document.querySelector('#howModal').showModal());
document.querySelector('#closeHow').addEventListener('click', () => document.querySelector('#howModal').close());
document.querySelector('#howModal').addEventListener('click', (event) => {
  if (event.target === document.querySelector('#howModal')) document.querySelector('#howModal').close();
});
document.querySelector('#nextRoundButton').addEventListener('click', startNextRound);
document.querySelector('#resetButton').addEventListener('click', () => {
  state.round = 41;
  startNextRound();
});
document.querySelector('#notifyButton').addEventListener('click', (event) => {
  const button = event.currentTarget;
  button.classList.toggle('active');
  const active = button.classList.contains('active');
  button.querySelector('strong').textContent = active ? 'Вы следите за банкой' : 'Следить за банкой';
  button.querySelector('small').textContent = active ? 'Уведомление включено' : 'Сообщим, когда она упадёт';
  showToast(active ? 'Уведомление включено' : 'Уведомление выключено');
});

buildInitialGrains();
seedActivity();
updateUI();
scheduleForeignThrow();

function registerWebMCP() {
  const context = document.modelContext;
  if (!context?.registerTool) return;
  const noInputSchema = { type: 'object', properties: {}, additionalProperties: false };
  try {
    void Promise.resolve(context.registerTool({
      name: 'read_jar_state',
      title: 'Проверить состояние банки',
      description: 'Возвращает текущий банк, состояние раунда, количество песчинок и песчинки пользователя без изменения игры.',
      inputSchema: noInputSchema,
      annotations: { readOnlyHint: true, untrustedContentHint: false },
      execute(input) {
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) {
          throw new Error('Эта команда не принимает параметры.');
        }
        return {
          round: state.round,
          pot: Number(state.pot.toFixed(2)),
          grains: state.count,
          status: statusLabel.textContent,
          myGrains: myGrains.map((grain) => grain.number),
          tipped: state.tipped,
        };
      },
    }));

    void Promise.resolve(context.registerTool({
      name: 'throw_demo_grain',
      title: 'Бросить тестовую песчинку',
      description: 'Бросает одну бесплатную демонстрационную песчинку в текущий раунд тем же способом, что и главная кнопка.',
      inputSchema: noInputSchema,
      annotations: { readOnlyHint: false, untrustedContentHint: false },
      async execute(input) {
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) {
          throw new Error('Эта команда не принимает параметры.');
        }
        if (state.tipped) throw new Error('Раунд уже завершён. Дождитесь следующего.');
        if (state.throwing) throw new Error('Предыдущая песчинка ещё падает.');
        const previousCount = state.count;
        throwMine();
        await new Promise((resolve) => setTimeout(resolve, 650));
        if (state.count === previousCount) throw new Error('Песчинка не была добавлена.');
        const grain = myGrains[0];
        return {
          added: true,
          grainNumber: grain.number,
          round: state.round,
          pot: Number(state.pot.toFixed(2)),
        };
      },
    }));
  } catch (error) {
    console.warn('WebMCP tools are unavailable:', error);
  }
}

registerWebMCP();
