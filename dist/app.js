const canvas = document.querySelector('#jarCanvas');
const ctx = canvas.getContext('2d');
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

const palette = ['#f6b83f', '#ffd269', '#e89a29', '#f0c165', '#d98522', '#ffe29a'];
const names = ['0x7A…E42', 'mango.eth', '0xF1…9C0', 'sandman', '0x3B…812', 'pixel.eth', '0xA8…11D', 'kozmo', '0xD4…76A'];
const WORLD = { width: 520, height: 430, centerX: 260, floorY: 368 };
let grains = [];
let myGrains = [];
let jarAngle = 0;
let tipStartedAt = 0;
let lastFrame = performance.now();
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
  const visualCount = Math.round(140 + state.danger * 680);
  const radius = 4.05;
  let index = 0;
  for (let row = 0; index < visualCount; row += 1) {
    const y = WORLD.floorY - 7 - row * 7.2;
    const bounds = jarBoundsAt(y);
    const offset = row % 2 ? radius : 0;
    for (let x = bounds.left + radius + offset; x < bounds.right - radius && index < visualCount; x += radius * 1.84) {
      const jitter = seededRandom(index + state.round * 17);
      grains.push({
        x: x + (jitter - .5) * 1.2,
        y: y - seededRandom(index * 2.31) * .8,
        vx: 0,
        vy: 0,
        r: radius - .55 + seededRandom(index * 4.7) * .85,
        color: palette[Math.floor(seededRandom(index * 8.3) * palette.length)],
        mine: false,
        sleeping: true,
      });
      index += 1;
    }
  }
}

function resizeCanvas() {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawScene();
}

function jarBoundsAt(y) {
  if (y < 48) return { left: -1000, right: 1000 };
  if (y < 72) return { left: 205, right: 315 };
  if (y < 126) {
    const t = (y - 72) / 54;
    const eased = t * t * (3 - 2 * t);
    return { left: 205 - 68 * eased, right: 315 + 68 * eased };
  }
  if (y > 335) {
    const t = Math.min(1, (y - 335) / 38);
    return { left: 137 + 28 * t * t, right: 383 - 28 * t * t };
  }
  return { left: 137, right: 383 };
}

function floorAt(x) {
  const distance = Math.abs(x - WORLD.centerX);
  return WORLD.floorY - Math.max(0, distance - 74) * .12;
}

function makeJarPath() {
  ctx.beginPath();
  ctx.moveTo(205, 57);
  ctx.lineTo(205, 70);
  ctx.bezierCurveTo(205, 91, 152, 88, 140, 124);
  ctx.bezierCurveTo(136, 137, 137, 164, 137, 187);
  ctx.lineTo(137, 315);
  ctx.bezierCurveTo(137, 352, 157, 375, 194, 379);
  ctx.quadraticCurveTo(260, 386, 326, 379);
  ctx.bezierCurveTo(363, 375, 383, 352, 383, 315);
  ctx.lineTo(383, 187);
  ctx.bezierCurveTo(383, 164, 384, 137, 380, 124);
  ctx.bezierCurveTo(368, 88, 315, 91, 315, 70);
  ctx.lineTo(315, 57);
  ctx.closePath();
}

function drawJarBack() {
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,.58)';
  ctx.shadowBlur = 34;
  ctx.shadowOffsetY = 20;
  makeJarPath();
  const glass = ctx.createLinearGradient(137, 0, 383, 0);
  glass.addColorStop(0, 'rgba(187,204,198,.12)');
  glass.addColorStop(.16, 'rgba(255,255,255,.025)');
  glass.addColorStop(.52, 'rgba(255,248,220,.018)');
  glass.addColorStop(.84, 'rgba(255,255,255,.038)');
  glass.addColorStop(1, 'rgba(195,214,209,.15)');
  ctx.fillStyle = glass;
  ctx.fill();
  ctx.restore();

  ctx.save();
  makeJarPath();
  ctx.clip();
  const warmth = ctx.createRadialGradient(260, 290, 20, 260, 290, 170);
  warmth.addColorStop(0, 'rgba(246,184,63,.09)');
  warmth.addColorStop(.65, 'rgba(160,105,30,.025)');
  warmth.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = warmth;
  ctx.fillRect(130, 60, 260, 325);
  ctx.restore();
}

function drawJarFront() {
  ctx.save();
  makeJarPath();
  ctx.strokeStyle = 'rgba(222,233,228,.44)';
  ctx.lineWidth = 2.2;
  ctx.stroke();

  makeJarPath();
  ctx.strokeStyle = 'rgba(255,255,255,.08)';
  ctx.lineWidth = 8;
  ctx.stroke();

  ctx.beginPath();
  ctx.ellipse(260, 56, 59, 13, 0, 0, Math.PI * 2);
  const rim = ctx.createLinearGradient(200, 0, 320, 0);
  rim.addColorStop(0, 'rgba(220,231,227,.55)');
  rim.addColorStop(.25, 'rgba(70,76,72,.5)');
  rim.addColorStop(.72, 'rgba(255,255,255,.28)');
  rim.addColorStop(1, 'rgba(184,202,196,.62)');
  ctx.strokeStyle = rim;
  ctx.lineWidth = 5;
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(260, 56, 52, 8, 0, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(8,9,8,.8)';
  ctx.lineWidth = 3;
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(158, 134);
  ctx.bezierCurveTo(143, 190, 148, 292, 169, 335);
  ctx.strokeStyle = 'rgba(255,255,255,.26)';
  ctx.lineWidth = 6;
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(174, 119);
  ctx.bezierCurveTo(164, 151, 165, 176, 165, 201);
  ctx.strokeStyle = 'rgba(255,255,255,.08)';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(350, 143);
  ctx.bezierCurveTo(366, 205, 362, 292, 345, 332);
  ctx.strokeStyle = 'rgba(193,215,208,.12)';
  ctx.lineWidth = 5;
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(172, 354);
  ctx.quadraticCurveTo(260, 381, 348, 354);
  ctx.strokeStyle = 'rgba(255,255,255,.22)';
  ctx.lineWidth = 7;
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(178, 360);
  ctx.quadraticCurveTo(260, 382, 342, 360);
  ctx.strokeStyle = 'rgba(49,55,52,.46)';
  ctx.lineWidth = 3;
  ctx.stroke();

  ctx.font = '700 10px Manrope';
  ctx.fillStyle = 'rgba(255,255,255,.31)';
  ctx.textAlign = 'center';
  ctx.fillText('SAND JAR', 260, 200);
  ctx.font = '600 7px Manrope';
  ctx.letterSpacing = '2px';
  ctx.fillStyle = 'rgba(255,255,255,.16)';
  ctx.fillText('LIVE ROUND', 260, 213);
  ctx.restore();
}

function drawGrains() {
  grains.forEach((grain) => {
    ctx.beginPath();
    ctx.arc(grain.x, grain.y, grain.mine ? grain.r + .65 : grain.r, 0, Math.PI * 2);
    ctx.fillStyle = grain.color;
    if (grain.mine) {
      ctx.shadowColor = '#fff2b0';
      ctx.shadowBlur = 9;
    }
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.beginPath();
    ctx.arc(grain.x - grain.r * .3, grain.y - grain.r * .35, Math.max(.45, grain.r * .24), 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,.42)';
    ctx.fill();
  });
}

function drawScene() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  ctx.clearRect(0, 0, w, h);
  const scale = Math.min(w / WORLD.width, h / WORLD.height);
  const offsetX = (w - WORLD.width * scale) / 2 - (state.tipped ? 76 * scale : 0);
  const offsetY = (h - WORLD.height * scale) / 2;
  ctx.save();
  ctx.translate(offsetX, offsetY);
  ctx.scale(scale, scale);
  ctx.translate(WORLD.centerX, WORLD.floorY);
  ctx.rotate(jarAngle);
  ctx.translate(-WORLD.centerX, -WORLD.floorY);
  drawJarBack();
  drawGrains();
  drawJarFront();
  ctx.restore();
}

function spawnPhysicalGrain(mine = false) {
  const color = mine ? '#fff0a6' : palette[Math.floor(Math.random() * palette.length)];
  grains.push({
    x: WORLD.centerX + (Math.random() - .5) * 42,
    y: 22 - Math.random() * 12,
    vx: (Math.random() - .5) * .65,
    vy: .25 + Math.random() * .35,
    r: 3.55 + Math.random() * .9,
    color,
    mine,
    sleeping: false,
  });
  if (grains.length > 900) grains.splice(0, grains.length - 900);
  return color;
}

function solveParticleCollisions() {
  const cellSize = 11;
  const grid = new Map();
  for (let i = 0; i < grains.length; i += 1) {
    const particle = grains[i];
    const key = `${Math.floor(particle.x / cellSize)},${Math.floor(particle.y / cellSize)}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(i);
  }

  for (let i = 0; i < grains.length; i += 1) {
    const a = grains[i];
    const cellX = Math.floor(a.x / cellSize);
    const cellY = Math.floor(a.y / cellSize);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const nearby = grid.get(`${cellX + dx},${cellY + dy}`) || [];
        for (const j of nearby) {
          if (j <= i) continue;
          const b = grains[j];
          if (!state.tipped && a.sleeping && b.sleeping) continue;
          const x = b.x - a.x;
          const y = b.y - a.y;
          const minDistance = a.r + b.r;
          const distanceSquared = x * x + y * y;
          if (distanceSquared <= .001 || distanceSquared >= minDistance * minDistance) continue;
          const distance = Math.sqrt(distanceSquared);
          const nx = x / distance;
          const ny = y / distance;
          const overlap = (minDistance - distance) * .52;
          a.x -= nx * overlap;
          a.y -= ny * overlap;
          b.x += nx * overlap;
          b.y += ny * overlap;
          const relative = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
          if (relative < 0) {
            const impulse = relative * .18;
            a.vx += impulse * nx;
            a.vy += impulse * ny;
            b.vx -= impulse * nx;
            b.vy -= impulse * ny;
          }
          if (!a.sleeping || !b.sleeping) {
            a.sleeping = false;
            b.sleeping = false;
          }
        }
      }
    }
  }
}

function stepPhysics(multiplier) {
  const gravity = .12 * multiplier;
  const gravityX = Math.sin(jarAngle) * gravity;
  const gravityY = Math.cos(jarAngle) * gravity;

  for (const particle of grains) {
    if (particle.sleeping && !state.tipped) continue;
    particle.vx = (particle.vx + gravityX) * .992;
    particle.vy = (particle.vy + gravityY) * .992;
    particle.x += particle.vx * multiplier;
    particle.y += particle.vy * multiplier;

    if (particle.y > 48) {
      const bounds = jarBoundsAt(particle.y);
      if (particle.x - particle.r < bounds.left) {
        particle.x = bounds.left + particle.r;
        particle.vx = Math.abs(particle.vx) * .18;
        particle.vy *= .86;
      } else if (particle.x + particle.r > bounds.right) {
        particle.x = bounds.right - particle.r;
        particle.vx = -Math.abs(particle.vx) * .18;
        particle.vy *= .86;
      }
    }

    const floor = floorAt(particle.x);
    if (particle.y + particle.r > floor && particle.y < floor + 20) {
      particle.y = floor - particle.r;
      particle.vy = -Math.abs(particle.vy) * .08;
      particle.vx *= .84;
      if (!state.tipped && Math.abs(particle.vy) + Math.abs(particle.vx) < .075) particle.sleeping = true;
    }
  }

  solveParticleCollisions();
}

function animate(now) {
  const elapsed = Math.min(32, now - lastFrame);
  lastFrame = now;
  if (state.tipped && tipStartedAt) {
    const progress = Math.min(1, (now - tipStartedAt) / 2050);
    const eased = 1 - Math.pow(1 - progress, 3);
    jarAngle = eased * 2.08;
    grains.forEach((particle) => { particle.sleeping = false; });
  }
  const steps = Math.max(1, Math.ceil(elapsed / 10));
  for (let i = 0; i < steps; i += 1) stepPhysics((elapsed / 16.67) / steps);
  drawScene();
  requestAnimationFrame(animate);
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
  drawScene();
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
  return spawnPhysicalGrain(mine);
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
  setTimeout(() => {
    completeThrow(true);
  }, 90);
  setTimeout(() => {
    state.throwing = false;
    throwButton.disabled = false;
  }, 620);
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
  tipStartedAt = performance.now();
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
  }, 2550);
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
  jarAngle = 0;
  tipStartedAt = 0;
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
requestAnimationFrame(animate);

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
