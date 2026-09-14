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
const grainColors = [0xffcb45, 0xff7a4f, 0xec5f9b, 0x7968ff, 0x35d1aa, 0xff9d3d];
const MAX_GRAINS = 900;
let particles = [];
let myGrains = [];
let foreignTimer;
let countdownTimer;
let toastTimer;
let tipStartedAt = 0;
let tipImpactTriggered = false;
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
  context.imageSmoothingEnabled = false;
  context.fillStyle = '#171316';
  context.fillRect(0, 0, 512, 512);
  const palette = [
    [255, 199, 54],
    [255, 112, 70],
    [230, 75, 143],
    [112, 92, 242],
    [35, 194, 153],
    [255, 146, 48],
  ];
  const pixel = 4;
  for (let y = 0; y < 512; y += pixel) {
    for (let x = 0; x < 512; x += pixel) {
      const wave = Math.sin(x * .035) * 13 + Math.sin(x * .083 + y * .018) * 6;
      const layer = Math.floor((y + wave) / 42);
      const bleed = seededRandom(x * 5.17 + y * 2.31) > .92 ? 1 : 0;
      const base = palette[((layer + bleed) % palette.length + palette.length) % palette.length];
      const shade = .82 + seededRandom(x * 1.71 + y * 4.13) * .27;
      context.fillStyle = `rgb(${Math.min(255, base[0] * shade)}, ${Math.min(255, base[1] * shade)}, ${Math.min(255, base[2] * shade)})`;
      context.fillRect(x, y, pixel, pixel);
      if (seededRandom(x * 8.7 + y * 7.9) > .78) {
        context.fillStyle = 'rgba(255,255,255,.16)';
        context.fillRect(x, y, pixel, 1);
      }
    }
  }
  const texture = new THREE.CanvasTexture(textureCanvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(.92, .92);
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.NearestMipmapNearestFilter;
  texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  return texture;
}

const sandTexture = createSandTexture();
const sandBottom = -1.47;
const sandBody = new THREE.Mesh(
  new THREE.CylinderGeometry(1.31, 1.28, 1, 128, 1, false),
  new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: sandTexture,
    roughness: .88,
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
    color: 0xffffff,
    map: sandTexture,
    roughness: .9,
    metalness: 0,
    side: THREE.DoubleSide,
  }),
);
sandTop.rotation.x = -Math.PI / 2;
sandTop.renderOrder = 2;
jarGroup.add(sandTop);

const surfacePalette = [0xffcb45, 0xff7a4f, 0xec5f9b, 0x7968ff, 0x35d1aa, 0xff9d3d];
const surfaceGrainCount = 2500;
const surfaceGrainGeometry = new THREE.BoxGeometry(.044, .022, .044);
const surfaceGrains = new THREE.InstancedMesh(
  surfaceGrainGeometry,
  new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: .94, metalness: 0 }),
  surfaceGrainCount,
);
const surfaceDummy = new THREE.Object3D();
for (let i = 0; i < surfaceGrainCount; i += 1) {
  const angle = i * 2.399963 + seededRandom(i * 1.17) * .06;
  const radius = Math.sqrt((i + .35) / surfaceGrainCount) * 1.27;
  const mound = .065 * (1 - Math.pow(radius / 1.31, 1.55));
  surfaceDummy.position.set(Math.cos(angle) * radius, mound + .008, Math.sin(angle) * radius);
  surfaceDummy.rotation.set(0, Math.round(seededRandom(i * 4.3) * 3) * Math.PI / 2, 0);
  const width = .88 + seededRandom(i * 3.6) * .2;
  surfaceDummy.scale.set(width, .72 + seededRandom(i * 6.4) * .28, .88 + seededRandom(i * 8.7) * .2);
  surfaceDummy.updateMatrix();
  surfaceGrains.setMatrixAt(i, surfaceDummy.matrix);
  const patch = Math.floor((radius * 4.6 + Math.sin(angle * 3) * .55 + 6) % surfacePalette.length);
  const color = new THREE.Color(surfacePalette[patch]);
  surfaceGrains.setColorAt(i, color);
}
surfaceGrains.instanceMatrix.needsUpdate = true;
surfaceGrains.instanceColor.needsUpdate = true;
surfaceGrains.renderOrder = 3;
jarGroup.add(surfaceGrains);

const grainGeometry = new THREE.BoxGeometry(.046, .046, .046);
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
  surfaceGrains.position.y = getSandTopY();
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
  if (particles.length >= MAX_GRAINS) {
    particles = particles.slice(-240);
  }
  const streamSeed = state.count + state.round * 997;
  const primaryHex = mine ? 0xffe9a0 : grainColors[Math.floor(seededRandom(streamSeed * 7.9) * grainColors.length)];
  const index = particles.length;
  const color = new THREE.Color(primaryHex);
  const particle = {
    position: new THREE.Vector3((Math.random() - .5) * .055, 2.28, (Math.random() - .5) * .045),
    target: fallTarget(index, streamSeed),
    velocityY: -.22,
    settled: false,
    bounce: 0,
    mine,
    color,
    scale: .9 + seededRandom(streamSeed * 8.3) * .18,
    rotation: new THREE.Euler(
      seededRandom(index * 2.1) * Math.PI,
      seededRandom(index * 3.7) * Math.PI,
      seededRandom(index * 5.4) * Math.PI,
    ),
  };
  particles.push(particle);
  grainMesh.setColorAt(index, color);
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
    const progress = Math.min(1, (now - tipStartedAt) / 2250);
    const fall = THREE.MathUtils.clamp((progress - .08) / .7, 0, 1);
    const eased = fall * fall * (3 - 2 * fall);
    const wobble = fall < .16 ? Math.sin(progress * 58) * .026 * (1 - fall / .16) : 0;
    const rebound = progress > .78
      ? Math.sin((progress - .78) * Math.PI * 7) * Math.exp(-(progress - .78) * 12) * .035
      : 0;
    tipPivot.rotation.z = eased * 1.5 + wobble - rebound;
    tipPivot.rotation.x = eased * -.075;
    tipPivot.position.x = eased * .26;
    tipPivot.position.y = -1.62 - eased * .12 + Math.max(0, rebound) * .7;
    shadow.position.x = eased * .28;
    shadow.scale.x = 1 + eased * .24;
    shadow.material.opacity = .38 - eased * .12;
    if (fall > .9 && !tipImpactTriggered) {
      tipImpactTriggered = true;
      stage.classList.add('impact');
      setTimeout(() => stage.classList.remove('impact'), 620);
    }
    particles.forEach((particle, index) => {
      if (fall > .34) {
        particle.position.x += dt * fall * (.32 + index % 7 * .009);
        particle.position.y -= dt * fall * .08;
        particle.rotation.z += dt * fall * .7;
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
  tipImpactTriggered = false;
  tipPivot.position.set(0, -1.62, 0);
  tipPivot.rotation.set(0, 0, 0);
  shadow.position.x = 0;
  shadow.scale.x = 1;
  shadow.material.opacity = .38;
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
