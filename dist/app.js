const canvas = document.querySelector('#jarCanvas');
const ctx = canvas.getContext('2d');
const stage = document.querySelector('.jar-stage');
const throwButton = document.querySelector('#throwButton');
const grainFlight = document.querySelector('#grainFlight');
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

const palette = ['#f6b83f', '#ffd269', '#e89a29', '#f0c165', '#d98522', '#ffe29a'];
const names = ['0x7A…E42', 'mango.eth', '0xF1…9C0', 'sandman', '0x3B…812', 'pixel.eth', '0xA8…11D', 'kozmo', '0xD4…76A'];
let grains = [];
let myGrains = [];
let state = {
  round: 42,
  count: 1842,
  pot: 487.25,
  danger: 0.62,
  tipped: false,
  throwing: false,
};
let foreignTimer;
let countdownTimer;
let toastTimer;

function seededRandom(seed) {
  const x = Math.sin(seed * 1298.31) * 43758.5453;
  return x - Math.floor(x);
}

function buildInitialGrains() {
  grains = [];
  const visualCount = 430;
  for (let i = 0; i < visualCount; i += 1) {
    const row = Math.floor(i / 31);
    const col = i % 31;
    const jitter = seededRandom(i + state.round * 17);
    grains.push({
      x: 0.205 + col * 0.0197 + (jitter - 0.5) * 0.012,
      y: 0.825 - row * 0.0172 - seededRandom(i * 2.31) * 0.011,
      r: 2.2 + seededRandom(i * 4.7) * 1.5,
      color: palette[Math.floor(seededRandom(i * 8.3) * palette.length)],
      mine: false,
    });
  }
}

function resizeCanvas() {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawJar();
}

function roundedPath(x, y, w, h, radius) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
}

function drawJar() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  ctx.clearRect(0, 0, w, h);
  const jarW = Math.min(w * 0.64, 330);
  const jarH = Math.min(h * 0.69, 365);
  const x = (w - jarW) / 2;
  const y = h * 0.15;

  ctx.save();
  ctx.shadowColor = 'rgba(246,184,63,.09)';
  ctx.shadowBlur = 38;
  const glass = ctx.createLinearGradient(x, y, x + jarW, y);
  glass.addColorStop(0, 'rgba(255,255,255,.12)');
  glass.addColorStop(.13, 'rgba(255,255,255,.025)');
  glass.addColorStop(.83, 'rgba(255,255,255,.02)');
  glass.addColorStop(1, 'rgba(255,255,255,.13)');
  roundedPath(x, y + 30, jarW, jarH - 30, 54);
  ctx.fillStyle = glass;
  ctx.fill();
  ctx.strokeStyle = 'rgba(232,235,224,.38)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();

  ctx.save();
  roundedPath(x + 38, y + 18, jarW - 76, 36, 14);
  ctx.fillStyle = 'rgba(9,10,9,.92)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(235,237,227,.42)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(w / 2, y + 35, (jarW - 90) / 2, 9, 0, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(246,184,63,.26)';
  ctx.stroke();
  ctx.restore();

  ctx.save();
  roundedPath(x + 4, y + 34, jarW - 8, jarH - 39, 51);
  ctx.clip();
  const fillTop = y + 48 + (jarH - 72) * (1 - state.danger * .82);
  const sandGradient = ctx.createLinearGradient(0, fillTop, 0, y + jarH);
  sandGradient.addColorStop(0, 'rgba(246,184,63,.13)');
  sandGradient.addColorStop(1, 'rgba(195,111,17,.32)');
  ctx.beginPath();
  ctx.moveTo(x + 10, fillTop + 9);
  ctx.quadraticCurveTo(w / 2, fillTop - 9, x + jarW - 10, fillTop + 5);
  ctx.lineTo(x + jarW - 6, y + jarH);
  ctx.lineTo(x + 6, y + jarH);
  ctx.closePath();
  ctx.fillStyle = sandGradient;
  ctx.fill();

  grains.forEach((grain) => {
    const gx = x + grain.x * jarW;
    const scaledY = y + 30 + grain.y * (jarH - 30);
    const dangerLift = Math.max(0, state.danger - .62) * 155;
    const gy = scaledY - dangerLift * (1 - grain.y * .25);
    if (gy < fillTop - 8) return;
    ctx.beginPath();
    ctx.arc(gx, gy, grain.mine ? grain.r + 1.2 : grain.r, 0, Math.PI * 2);
    ctx.fillStyle = grain.color;
    if (grain.mine) {
      ctx.shadowColor = '#fff0b0';
      ctx.shadowBlur = 12;
    }
    ctx.fill();
    ctx.shadowBlur = 0;
  });
  ctx.restore();

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x + 32, y + 90);
  ctx.bezierCurveTo(x + 8, y + 180, x + 24, y + 280, x + 55, y + jarH - 28);
  ctx.strokeStyle = 'rgba(255,255,255,.18)';
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.font = '700 11px Manrope';
  ctx.fillStyle = 'rgba(255,255,255,.34)';
  ctx.textAlign = 'center';
  ctx.letterSpacing = '2px';
  ctx.fillText('SAND JAR', w / 2, y + jarH * .48);
  ctx.restore();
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
      ? ['КАЧАЕТСЯ', 'Каждая новая песчинка раскачивает банку сильнее.']
      : state.danger < .9
        ? ['ОПАСНО', 'Банка заметно накренилась. Она может упасть в любой момент.']
        : ['НА ГРАНИ', 'Следующий бросок может стать последним.'];
  statusLabel.textContent = status[0];
  statusHint.textContent = status[1];
  dangerBadgeText.textContent = `БАНКА ${status[0] === 'СПОКОЙНО' ? 'ДЕРЖИТСЯ' : status[0]}`;
  statusLabel.style.color = state.danger > .72 ? '#ff845f' : '#ffd46a';
  myCountBadge.textContent = myGrains.length;
  document.querySelector('#onlineCount').textContent = Math.round(260 + Math.random() * 48);
  drawJar();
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

function addVisualGrain(mine = false) {
  const color = mine ? '#fff0a6' : palette[Math.floor(Math.random() * palette.length)];
  grains.push({
    x: .28 + Math.random() * .44,
    y: .34 + Math.random() * .04,
    r: 3 + Math.random() * 1.2,
    color,
    mine,
  });
  if (grains.length > 560) grains.shift();
  return color;
}

function tipProbability() {
  if (state.danger < .5) return .002;
  if (state.danger < .72) return .009;
  if (state.danger < .86) return .026;
  if (state.danger < .94) return .08;
  return .22;
}

function completeThrow(mine) {
  state.count += 1;
  state.pot += .25;
  state.danger = Math.min(.985, state.danger + .0035 + Math.random() * .004);
  const number = state.count;
  const color = addVisualGrain(mine);
  addActivity(mine ? 'Вы' : names[Math.floor(Math.random() * names.length)], number, mine);
  if (mine) {
    addMyGrain(number, color);
    showToast(`Песчинка #${number} внутри`);
  }
  updateUI();
  stage.classList.remove('shake');
  void stage.offsetWidth;
  stage.classList.add('shake');

  const forceTip = state.danger > .975 && Math.random() < .55;
  if (forceTip || Math.random() < tipProbability()) {
    setTimeout(tipRound, 680);
  }
}

function throwMine() {
  if (state.throwing || state.tipped) return;
  state.throwing = true;
  throwButton.disabled = true;
  grainFlight.classList.remove('fly');
  void grainFlight.offsetWidth;
  grainFlight.classList.add('fly');
  setTimeout(() => {
    grainFlight.classList.remove('fly');
    completeThrow(true);
    state.throwing = false;
    throwButton.disabled = false;
  }, 700);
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
  const userWins = myGrains.length > 0 && Math.random() < Math.min(.55, myGrains.length / Math.max(6, state.count * .002));
  const chosen = userWins
    ? myGrains[Math.floor(Math.random() * myGrains.length)].number
    : Math.max(1, state.count - Math.floor(Math.random() * Math.min(state.count, 1600)));
  setTimeout(() => {
    winnerGrain.textContent = `#${chosen}`;
    winnerTitle.textContent = userWins ? 'Ваша песчинка победила!' : `Песчинка #${chosen} победила`;
    winnerCopy.textContent = userWins ? 'В демонстрационном раунде весь банк ваш.' : 'Она первой пересекла край банки.';
    winnerPot.textContent = formatMoney(state.pot);
    winnerOverlay.classList.add('show');
    startCountdown();
  }, 1450);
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
  myGrains = [];
  myList.innerHTML = '';
  emptyMy.style.display = '';
  winnerOverlay.classList.remove('show');
  stage.classList.remove('tipping', 'shake');
  throwButton.disabled = false;
  buildInitialGrains();
  seedActivity();
  updateUI();
  scheduleForeignThrow();
  showToast(`Раунд #${String(state.round).padStart(4, '0')} начался`);
}

function seedActivity() {
  activityList.innerHTML = '';
  for (let i = 0; i < 6; i += 1) {
    addActivity(names[i % names.length], state.count - i);
  }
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

window.addEventListener('resize', resizeCanvas);
document.fonts.ready.then(resizeCanvas);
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
        await new Promise((resolve) => setTimeout(resolve, 820));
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
