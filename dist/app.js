import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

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
const grainColors = [0xf6b83f, 0xffd269, 0xe89a29, 0xf0c165, 0xd98522, 0xffe29a];
const MAX_GRAINS = 900;
let particles = [];
let myGrains = [];
let foreignTimer;
let countdownTimer;
let toastTimer;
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

const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: true,
  alpha: true,
  powerPreference: 'high-performance',
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.18;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 30);
camera.position.set(0.2, 0.15, 6.8);

const controls = new OrbitControls(camera, canvas);
controls.target.set(0, -0.05, 0);
controls.enablePan = false;
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.minDistance = 5.2;
controls.maxDistance = 8.2;
controls.minPolarAngle = Math.PI * 0.32;
controls.maxPolarAngle = Math.PI * 0.68;
controls.autoRotate = true;
controls.autoRotateSpeed = 0.42;
controls.addEventListener('start', () => {
  controls.autoRotate = false;
  stage.classList.add('interacted');
});

const tipPivot = new THREE.Group();
tipPivot.position.y = -1.62;
scene.add(tipPivot);
const jarGroup = new THREE.Group();
jarGroup.position.y = 1.62;
tipPivot.add(jarGroup);

function createJar() {
  const profile = [
    new THREE.Vector2(1.19, -1.63),
    new THREE.Vector2(1.38, -1.57),
    new THREE.Vector2(1.5, -1.38),
    new THREE.Vector2(1.52, -1.12),
    new THREE.Vector2(1.52, 0.72),
    new THREE.Vector2(1.45, 0.98),
    new THREE.Vector2(1.1, 1.28),
    new THREE.Vector2(0.83, 1.45),
    new THREE.Vector2(0.8, 1.68),
  ];
  const glassGeometry = new THREE.LatheGeometry(profile, 96);
  const glassMaterial = new THREE.MeshPhysicalMaterial({
    color: 0xf4fbf8,
    roughness: 0.015,
    metalness: 0,
    transmission: 1,
    transparent: true,
    opacity: 0.115,
    thickness: 0.07,
    ior: 1.46,
    clearcoat: 1,
    clearcoatRoughness: 0.015,
    side: THREE.FrontSide,
    depthWrite: false,
  });
  const glass = new THREE.Mesh(glassGeometry, glassMaterial);
  glass.renderOrder = 4;
  jarGroup.add(glass);

  const rimMaterial = new THREE.MeshPhysicalMaterial({
    color: 0xf1f7f4,
    roughness: 0.035,
    transmission: 0.96,
    transparent: true,
    opacity: 0.38,
    thickness: 0.12,
  });
  const rim = new THREE.Mesh(new THREE.TorusGeometry(0.82, 0.055, 18, 96), rimMaterial);
  rim.rotation.x = Math.PI / 2;
  rim.position.y = 1.68;
  rim.renderOrder = 5;
  jarGroup.add(rim);

  const innerRim = new THREE.Mesh(
    new THREE.TorusGeometry(0.73, 0.018, 10, 80),
    new THREE.MeshStandardMaterial({ color: 0xdce5e1, roughness: 0.18, transparent: true, opacity: 0.2 }),
  );
  innerRim.rotation.x = Math.PI / 2;
  innerRim.position.y = 1.68;
  jarGroup.add(innerRim);

  const base = new THREE.Mesh(
    new THREE.TorusGeometry(1.2, 0.065, 16, 96),
    new THREE.MeshPhysicalMaterial({
      color: 0xe7efeb,
      roughness: 0.04,
      transmission: 0.92,
      transparent: true,
      opacity: 0.24,
      thickness: 0.14,
    }),
  );
  base.rotation.x = Math.PI / 2;
  base.position.y = -1.59;
  base.scale.z = 0.92;
  jarGroup.add(base);

  const labelCanvas = document.createElement('canvas');
  labelCanvas.width = 512;
  labelCanvas.height = 170;
  const labelCtx = labelCanvas.getContext('2d');
  labelCtx.fillStyle = 'rgba(10,11,10,.2)';
  labelCtx.roundRect(16, 16, 480, 138, 28);
  labelCtx.fill();
  labelCtx.strokeStyle = 'rgba(255,255,255,.25)';
  labelCtx.lineWidth = 2;
  labelCtx.stroke();
  labelCtx.textAlign = 'center';
  labelCtx.fillStyle = 'rgba(255,255,255,.78)';
  labelCtx.font = '700 40px Manrope, sans-serif';
  labelCtx.fillText('SAND JAR', 256, 82);
  labelCtx.fillStyle = 'rgba(255,255,255,.38)';
  labelCtx.font = '600 18px Manrope, sans-serif';
  labelCtx.fillText('LIVE ROUND', 256, 116);
  const texture = new THREE.CanvasTexture(labelCanvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const label = new THREE.Mesh(
    new THREE.PlaneGeometry(1.72, 0.57),
    new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false }),
  );
  label.position.set(0, -0.08, 1.505);
  label.renderOrder = 6;
  jarGroup.add(label);
}

createJar();

function createSandTexture() {
  const textureCanvas = document.createElement('canvas');
  textureCanvas.width = 512;
  textureCanvas.height = 512;
  const context = textureCanvas.getContext('2d');
  const image = context.createImageData(textureCanvas.width, textureCanvas.height);
  for (let i = 0; i < image.data.length; i += 4) {
    const grain = Math.random();
    const warm = Math.random() > .82;
    image.data[i] = 187 + Math.floor(grain * 39) + (warm ? 13 : 0);
    image.data[i + 1] = 132 + Math.floor(grain * 42) + (warm ? 8 : 0);
    image.data[i + 2] = 39 + Math.floor(grain * 29);
    image.data[i + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  context.globalAlpha = .34;
  for (let i = 0; i < 7200; i += 1) {
    const shade = 32 + Math.floor(Math.random() * 34);
    context.fillStyle = Math.random() > .5
      ? `rgb(${214 + shade / 2}, ${151 + shade / 3}, ${47 + shade / 5})`
      : `rgb(${130 + shade}, ${82 + shade / 2}, ${22 + shade / 5})`;
    const size = .35 + Math.random() * 1.2;
    context.fillRect(Math.random() * 512, Math.random() * 512, size, size);
  }
  const texture = new THREE.CanvasTexture(textureCanvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(4.5, 4.5);
  texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  return texture;
}

const sandTexture = createSandTexture();
const sandBottom = -1.47;
const sandBody = new THREE.Mesh(
  new THREE.CylinderGeometry(1.31, 1.28, 1, 128, 1, false),
  new THREE.MeshStandardMaterial({
    color: 0xe2ac43,
    map: sandTexture,
    bumpMap: sandTexture,
    bumpScale: .018,
    roughness: 1,
    metalness: 0,
  }),
);
sandBody.renderOrder = 1;
jarGroup.add(sandBody);

const sandTopGeometry = new THREE.CircleGeometry(1.31, 128, 0, Math.PI * 2);
const topPositions = sandTopGeometry.attributes.position;
for (let i = 0; i < topPositions.count; i += 1) {
  const x = topPositions.getX(i);
  const y = topPositions.getY(i);
  const radius = Math.min(1, Math.hypot(x, y) / 1.31);
  const mound = .065 * (1 - Math.pow(radius, 1.55));
  const ripple = Math.sin(x * 19 + y * 13) * .006 + Math.sin(x * 37 - y * 29) * .003;
  topPositions.setZ(i, mound + ripple);
}
sandTopGeometry.computeVertexNormals();
const sandTop = new THREE.Mesh(
  sandTopGeometry,
  new THREE.MeshStandardMaterial({
    color: 0xefbd55,
    map: sandTexture,
    bumpMap: sandTexture,
    bumpScale: .026,
    roughness: 1,
    metalness: 0,
    side: THREE.DoubleSide,
  }),
);
sandTop.rotation.x = -Math.PI / 2;
sandTop.renderOrder = 2;
jarGroup.add(sandTop);

const surfacePositions = [];
const surfaceColors = [];
const surfacePalette = [0xf5cf72, 0xe4aa3f, 0xca8730, 0xffdc86, 0xb97727];
for (let i = 0; i < 3600; i += 1) {
  const angle = Math.random() * Math.PI * 2;
  const radius = Math.sqrt(Math.random()) * 1.285;
  const mound = .065 * (1 - Math.pow(radius / 1.31, 1.55));
  surfacePositions.push(
    Math.cos(angle) * radius,
    mound + .006 + Math.random() * .012,
    Math.sin(angle) * radius,
  );
  const color = new THREE.Color(surfacePalette[Math.floor(Math.random() * surfacePalette.length)]);
  surfaceColors.push(color.r, color.g, color.b);
}
const surfaceGeometry = new THREE.BufferGeometry();
surfaceGeometry.setAttribute('position', new THREE.Float32BufferAttribute(surfacePositions, 3));
surfaceGeometry.setAttribute('color', new THREE.Float32BufferAttribute(surfaceColors, 3));
const surfaceSpecks = new THREE.Points(
  surfaceGeometry,
  new THREE.PointsMaterial({
    size: .013,
    sizeAttenuation: true,
    vertexColors: true,
    transparent: true,
    opacity: .9,
  }),
);
surfaceSpecks.renderOrder = 3;
jarGroup.add(surfaceSpecks);

const grainGeometry = new THREE.IcosahedronGeometry(0.019, 0);
const grainMaterial = new THREE.MeshStandardMaterial({
  color: 0xffffff,
  roughness: 1,
  metalness: 0,
});
const grainMesh = new THREE.InstancedMesh(grainGeometry, grainMaterial, MAX_GRAINS);
grainMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
grainMesh.castShadow = false;
grainMesh.receiveShadow = true;
grainMesh.count = 0;
grainMesh.renderOrder = 2;
jarGroup.add(grainMesh);

const ambient = new THREE.HemisphereLight(0xffedc2, 0x101412, 1.65);
scene.add(ambient);
const keyLight = new THREE.DirectionalLight(0xffdf9c, 3.8);
keyLight.position.set(-3.5, 5, 4.5);
scene.add(keyLight);
const edgeLight = new THREE.PointLight(0x8adac6, 13, 10, 2);
edgeLight.position.set(3.4, 1.2, 2.8);
scene.add(edgeLight);
const sandLight = new THREE.PointLight(0xf4a92b, 8, 6, 2);
sandLight.position.set(-1.2, -1, 2.2);
scene.add(sandLight);

const backdrop = new THREE.Mesh(
  new THREE.CircleGeometry(2.35, 64),
  new THREE.MeshBasicMaterial({ color: 0x3a2b12, transparent: true, opacity: 0.11, depthWrite: false }),
);
backdrop.position.set(0, -0.1, -1.6);
scene.add(backdrop);

const shadow = new THREE.Mesh(
  new THREE.CircleGeometry(1.75, 64),
  new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.38, depthWrite: false }),
);
shadow.rotation.x = -Math.PI / 2;
shadow.scale.y = 0.35;
shadow.position.set(0, -1.7, 0.08);
scene.add(shadow);

const dustGeometry = new THREE.BufferGeometry();
const dustPositions = [];
for (let i = 0; i < 80; i += 1) {
  dustPositions.push((Math.random() - .5) * 6, (Math.random() - .5) * 4.5, -1.5 - Math.random() * 2);
}
dustGeometry.setAttribute('position', new THREE.Float32BufferAttribute(dustPositions, 3));
const dust = new THREE.Points(
  dustGeometry,
  new THREE.PointsMaterial({ color: 0xf6b83f, size: 0.014, transparent: true, opacity: 0.28, depthWrite: false }),
);
scene.add(dust);

const dummy = new THREE.Object3D();

function seededRandom(seed) {
  const value = Math.sin(seed * 1298.31) * 43758.5453;
  return value - Math.floor(value);
}

function getSandTopY() {
  return sandBottom + .42 + state.danger * 1.7;
}

function updateSandBed() {
  const height = getSandTopY() - sandBottom;
  sandBody.scale.y = height;
  sandBody.position.y = sandBottom + height / 2;
  sandTop.position.y = getSandTopY();
  surfaceSpecks.position.y = getSandTopY();
}

function fallTarget(index, streamSeed) {
  const angle = seededRandom(streamSeed * 3.71 + index * .91) * Math.PI * 2;
  const radius = Math.sqrt(seededRandom(streamSeed * 5.29 + index * 1.37)) * .34;
  return new THREE.Vector3(
    Math.cos(angle) * radius,
    getSandTopY() + .025 + seededRandom(index * 6.7) * .025,
    Math.sin(angle) * radius,
  );
}

function addParticle({ mine = false } = {}) {
  const grainsPerStream = mine ? 24 : 17;
  if (particles.length + grainsPerStream >= MAX_GRAINS) {
    particles = particles.filter((particle) => !particle.settled).slice(-120);
  }
  const streamSeed = state.count + state.round * 997;
  const primaryHex = mine ? 0xffe9a0 : grainColors[Math.floor(seededRandom(streamSeed * 7.9) * grainColors.length)];
  for (let streamIndex = 0; streamIndex < grainsPerStream; streamIndex += 1) {
    const index = particles.length;
    const target = fallTarget(streamIndex, streamSeed);
    const colorHex = mine && streamIndex < 5
      ? primaryHex
      : grainColors[Math.floor(seededRandom(streamSeed * 2.4 + streamIndex * 4.1) * grainColors.length)];
    const color = new THREE.Color(colorHex);
    const particle = {
      position: new THREE.Vector3(
        (Math.random() - .5) * .095,
        2.19 + streamIndex * .024 + Math.random() * .06,
        (Math.random() - .5) * .08,
      ),
      target,
      velocityY: -.24 - streamIndex * .006,
      settled: false,
      bounce: 0,
      mine,
      color,
      scale: .72 + seededRandom(streamSeed + streamIndex * 8.3) * .44,
      rotation: new THREE.Euler(
        seededRandom(index * 2.1) * Math.PI,
        seededRandom(index * 3.7) * Math.PI,
        seededRandom(index * 5.4) * Math.PI,
      ),
    };
    particles.push(particle);
    grainMesh.setColorAt(index, color);
  }
  grainMesh.instanceColor.needsUpdate = true;
  grainMesh.count = particles.length;
  return `#${new THREE.Color(primaryHex).getHexString()}`;
}

function buildInitialGrains() {
  particles = [];
  grainMesh.count = 0;
  updateSandBed();
  updateGrainInstances();
}

function updateGrainInstances() {
  for (let i = 0; i < particles.length; i += 1) {
    const particle = particles[i];
    dummy.position.copy(particle.position);
    dummy.rotation.copy(particle.rotation);
    dummy.scale.setScalar(particle.scale);
    dummy.updateMatrix();
    grainMesh.setMatrixAt(i, dummy.matrix);
  }
  grainMesh.instanceMatrix.needsUpdate = true;
}

function updateParticleMotion(dt) {
  for (const particle of particles) {
    if (particle.settled) continue;
    particle.velocityY -= 5.4 * dt;
    particle.position.y += particle.velocityY * dt;
    const settlePull = 1 - Math.exp(-5.8 * dt);
    particle.position.x = THREE.MathUtils.lerp(particle.position.x, particle.target.x, settlePull);
    particle.position.z = THREE.MathUtils.lerp(particle.position.z, particle.target.z, settlePull);
    particle.rotation.x += dt * 2.4;
    particle.rotation.z += dt * 1.7;
    if (particle.position.y <= particle.target.y) {
      particle.position.y = particle.target.y;
      particle.bounce += 1;
      if (particle.bounce < 3 && Math.abs(particle.velocityY) > .5) {
        particle.velocityY = Math.abs(particle.velocityY) * (.08 / particle.bounce);
      } else {
        particle.velocityY = 0;
        particle.position.copy(particle.target);
        particle.settled = true;
      }
    }
  }
}

function resizeRenderer() {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}

new ResizeObserver(resizeRenderer).observe(canvas);
resizeRenderer();

function animate(now) {
  const dt = Math.min(.033, (now - lastFrame) / 1000);
  lastFrame = now;
  if (state.tipped && tipStartedAt) {
    const progress = Math.min(1, (now - tipStartedAt) / 1900);
    const eased = 1 - Math.pow(1 - progress, 3);
    tipPivot.rotation.z = eased * 1.28;
    particles.forEach((particle, index) => {
      if (progress > .32) {
        particle.position.x += dt * progress * (.28 + index % 7 * .008);
        particle.rotation.z += dt * progress * .5;
      }
    });
  }
  updateParticleMotion(dt);
  updateGrainInstances();
  dust.rotation.y += dt * .025;
  controls.update();
  renderer.render(scene, camera);
  requestAnimationFrame(animate);
}

function formatMoney(value) {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function updateUI() {
  updateSandBed();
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
  const color = addParticle({ mine });
  addActivity(mine ? 'Вы' : names[Math.floor(Math.random() * names.length)], number, mine);
  if (mine) {
    addMyGrain(number, color);
    showToast(`Песчинка #${number} летит в банку`);
  }
  updateUI();
  stage.classList.remove('shake');
  void stage.offsetWidth;
  stage.classList.add('shake');

  const forceTip = state.danger > .975 && Math.random() < .55;
  if (forceTip || Math.random() < tipProbability()) setTimeout(tipRound, 850);
}

function throwMine() {
  if (state.throwing || state.tipped) return;
  state.throwing = true;
  throwButton.disabled = true;
  completeThrow(true);
  setTimeout(() => {
    state.throwing = false;
    throwButton.disabled = false;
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
  }, 2300);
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
  tipStartedAt = 0;
  tipPivot.rotation.z = 0;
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
requestAnimationFrame(animate);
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
