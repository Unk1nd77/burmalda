// Load, cost and start-up checks from the night audit (15.10), on the same mocked
// backend as game.spec.js. A guard aborts (and fails on) any request to the owner's
// production hosts that the mock did not answer.
import { test, expect } from '@playwright/test';
import { backend, url } from './backend.mjs';

const PROD = /burmalda\.fans|workers\.dev|toncenter|tonapi\.io|\.supabase\.co/;

async function guarded(context) {
  const leaks = [];
  // Registered before the mock: Playwright tries the newest route first, so this only sees what the mock let through.
  await context.route(PROD, (route) => { leaks.push(route.request().url()); return route.abort(); });
  return leaks;
}
const restCount = (db, since) => db.restRequests.filter((request) => request.at >= since).length;

test('H2: an idle tab with live Realtime does not poll the database', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  for (let n = 0; n < 499; n++) db.add();
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '499');
  await expect(page.locator('#connectionStatus')).toHaveText('Подключено · Realtime');
  // The chat shows 12 rows; the page no longer downloads the whole round.
  expect(await page.locator('#activityList li').count()).toBe(12);
  const since = Date.now();
  await page.waitForTimeout(20000);
  const requests = restCount(db, since);
  console.log(`[load] idle tab, Realtime live: ${requests} REST requests in 20 s (≈${requests * 3}/min)`);
  expect(leaks).toEqual([]);
  expect(requests).toBeLessThanOrEqual(1);
});

test('H1: other players throwing 5 grains/s never knock the page «offline»', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  for (let n = 0; n < 50; n++) db.add();
  await db.mount(context);
  await context.route(url + '/rest/v1/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 120)); // a slow database
    return route.fallback();
  });
  await page.goto('/?intro=0');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '50');
  const statuses = new Set();
  const timer = setInterval(() => {
    const round = db.rounds.find((r) => r.status === 'open');
    if (round.grain_count < 450) db.broadcast(db.add());
  }, 200);
  const since = Date.now();
  try {
    for (let i = 0; i < 40; i++) {
      statuses.add(await page.locator('#connectionStatus').textContent());
      await page.waitForTimeout(500);
    }
  } finally { clearInterval(timer); }
  const requests = restCount(db, since);
  console.log(`[load] busy round: ${requests} REST requests in 20 s (≈${requests * 3}/min); statuses: ${[...statuses].join(' | ')}`);
  expect(leaks).toEqual([]);
  expect([...statuses]).not.toContain('Нет связи · переподключаемся');
  expect(requests).toBeLessThanOrEqual(3);
  await expect(page.locator('#throwButton')).toBeEnabled();
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', String(db.rounds.find((r) => r.status === 'open').grain_count));
});

test('H2: Realtime down → a poll every 5 s; a hidden tab stops polling and reads once on return', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  db.realtimeDown = true;
  await db.mount(context);
  await context.addInitScript(() => {
    window.__hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (window.__hidden ? 'hidden' : 'visible') });
  });
  await page.goto('/?intro=0');
  await expect(page.locator('#connectionStatus')).toHaveText('Сверка с базой каждые 5 секунд');
  let since = Date.now();
  await page.waitForTimeout(11000);
  const polling = restCount(db, since);
  expect(polling).toBeGreaterThanOrEqual(2);
  expect(polling).toBeLessThanOrEqual(4);

  await page.evaluate(() => { window.__hidden = true; document.dispatchEvent(new Event('visibilitychange')); });
  since = Date.now();
  db.add(); // someone throws while the tab is in the background
  await page.waitForTimeout(11000);
  expect(restCount(db, since)).toBe(0);
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '0');

  await page.evaluate(() => { window.__hidden = false; document.dispatchEvent(new Event('visibilitychange')); });
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '1', { timeout: 2000 });
  console.log(`[load] Realtime down: ${polling} snapshot reads in 11 s; hidden 11 s: 0`);
  expect(leaks).toEqual([]);
});

test('«Мои» lists every own grain of the round even when it is far below the feed', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#throwButton')).toBeEnabled();
  await page.locator('#throwButton').click();
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '1');
  for (let n = 0; n < 40; n++) db.broadcast(db.add());
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '41');
  await page.reload();
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '41');
  // The chat shows the newest 12 throws (yours among them would read «вы закинули №…»).
  expect(await page.locator('#activityList li').count()).toBe(12);
  expect(leaks).toEqual([]);
});

// ---- H6: the game starts without WebGL and without any CDN ----

const noWebGL = (context) => context.addInitScript(() => {
  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    return /webgl/i.test(type) ? null : original.call(this, type, ...rest);
  };
});

test('H6: without WebGL the counter, feed, button and profile work over a static jar', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  for (let n = 0; n < 7; n++) db.add();
  await db.mount(context);
  await noWebGL(context);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/?intro=0');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '7');
  await expect(page.locator('#staticJar')).toBeVisible();
  await expect(page.locator('#jarCanvas')).toBeHidden();
  await expect(page.locator('#activityList li')).toHaveCount(7);
  await expect(page.locator('#profileNick')).toHaveText('Игрок-ТЕСТ');
  await expect(page.locator('#throwButton')).toBeEnabled();
  await page.locator('#throwButton').click();
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '8');
  await expect(page.locator('#activityList li.mine')).toHaveCount(1);
  const sand = Number(await page.locator('#staticSand').getAttribute('height'));
  expect(sand).toBe(Math.round(8 / 500 * 200));
  expect(errors).toEqual([]);
  expect(leaks).toEqual([]);
});

test('H6: with every outside host unreachable (CDNs, fonts) the game still starts; no CDN is even asked', async ({ page, context }) => {
  const outside = [];
  await context.route((target) => !/^(127\.0\.0\.1|localhost)$/.test(target.hostname), (route) => {
    outside.push(route.request().url());
    return route.abort('connectionfailed');
  });
  const db = backend();
  for (let n = 0; n < 7; n++) db.add();
  await db.mount(context); // the mocked Supabase answers before the catch-all above
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/?intro=0');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '7');
  await expect(page.locator('#throwButton')).toBeEnabled();
  expect(outside.filter((address) => /jsdelivr|esm\.sh|unpkg/.test(address))).toEqual([]);
  expect(outside.every((address) => /fonts\.(googleapis|gstatic)\.com/.test(address))).toBe(true);
  expect(errors).toEqual([]);
});

test('H6: if the sand physics cannot start, the page switches to the static jar and throws still work', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  await db.mount(context);
  await context.route('**/sand-worker.js', (route) => route.fulfill({ status: 404, body: 'gone' }));
  await page.goto('/?intro=0');
  await expect(page.locator('#staticJar')).toBeVisible({ timeout: 10000 });
  await expect(page.locator('#throwButton')).toBeEnabled();
  await page.locator('#throwButton').click();
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '1');
  expect(leaks).toEqual([]);
});

// ---- M8: CSP and framing ----

test('M8: the page runs under its CSP without violations, and refuses to be framed', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  await db.mount(context);
  const violations = [];
  page.on('console', (message) => { if (/Content Security Policy|Refused to/i.test(message.text())) violations.push(message.text()); });
  const response = await page.goto('/?intro=0');
  expect(response.headers()['content-security-policy']).toMatch(/frame-ancestors 'none'/);
  await expect(page.locator('#throwButton')).toBeEnabled();
  await page.locator('#throwButton').click();
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '1');
  await page.locator('#profileButton').click();
  await expect(page.locator('#profileModal')).toBeVisible();
  expect(violations).toEqual([]);

  // Another site puts the game in a frame: the browser refuses to show it.
  const framed = await context.newPage();
  let asked = false;
  framed.on('request', (request) => { if (request.url().startsWith('http://127.0.0.1:4173/?intro=0')) asked = true; });
  await framed.route('http://framer.test/', (route) => route.fulfill({ contentType: 'text/html', body: '<iframe src="http://127.0.0.1:4173/?intro=0"></iframe>' }));
  await framed.goto('http://framer.test/');
  await expect.poll(() => asked, { timeout: 5000 }).toBe(true);
  await framed.waitForTimeout(2500);
  const child = framed.frames().find((frame) => frame !== framed.mainFrame());
  expect(child).toBeTruthy();
  expect(await child.locator('#grainCount').count()).toBe(0);
  await framed.close();
  expect(leaks).toEqual([]);
});

test('M8: the vendored TON Connect UI opens its wallet list under the CSP', async ({ page, context }) => {
  const outside = [];
  await context.route((target) => !/^(127\.0\.0\.1|localhost)$/.test(target.hostname), (route) => {
    outside.push(route.request().url());
    return route.abort('connectionfailed');
  });
  const db = backend();
  await db.mount(context);
  await context.unroute('**/vendor/tonconnect-ui.js'); // the real library this time, not the test stand-in
  // Every CSP violation, from the browser's own event (with its directive and source).
  await page.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push({
      directive: e.violatedDirective, blocked: e.blockedURI, sample: e.sample, source: e.sourceFile, line: e.lineNumber,
    }));
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/?intro=0');
  await expect(page.locator('#throwButton')).toBeEnabled();
  await page.evaluate(async () => {
    const { TonConnectUI } = await import('./vendor/tonconnect-ui.js');
    const ui = new TonConnectUI({ manifestUrl: `${location.origin}/tonconnect-manifest.json` });
    window.__tonUi = ui;
    void ui.openModal().catch(() => {});
  });
  await expect(page.locator('tc-root, #tc-widget-root').first()).toBeAttached({ timeout: 10000 });
  await page.waitForTimeout(1500);
  // The one known and harmless case: TON Connect UI sets an empty ontouchstart="" on <body>
  // (an iOS :active trick); the CSP blocks that empty handler and nothing is lost. Any other
  // violation — a blocked script, style, connection or another inline handler — still fails.
  const violations = await page.evaluate(() => {
    const emptyTouch = document.body.getAttribute('ontouchstart') === '';
    return window.__csp.filter((v) => !(emptyTouch && v.directive === 'script-src-attr' && v.blocked === 'inline' && v.sample === ''));
  });
  expect(violations).toEqual([]);
  expect(errors).toEqual([]);
});

// ---- M4: the winner and «Следить за банкой» do not wait for the physics ----

test('M4: the winner shows within the cap even when the sand physics crawls', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  for (let n = 0; n < 499; n++) db.add();
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '499');
  await expect(page.locator('#throwButton')).toBeEnabled();
  // Starve the physics: from now on the worker gets no steps at all.
  await page.evaluate(() => {
    const original = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...rest) {
      return message?.type === 'step' ? undefined : original.call(this, message, ...rest);
    };
  });
  await page.locator('#throwButton').click();
  await expect(page.locator('#statusLabel')).toHaveText('РАУНД ЗАВЕРШЁН');
  const tippedAt = Date.now();
  await expect(page.locator('#winnerOverlay')).not.toHaveClass(/show/, { timeout: 3000 }); // the animation gets its moment
  await expect(page.locator('#winnerOverlay')).toHaveClass(/show/, { timeout: 12000 });
  const shownAfter = Date.now() - tippedAt;
  console.log(`[load] winner overlay ${shownAfter} ms after the round tipped (physics starved)`);
  expect(shownAfter).toBeLessThan(11000);
  await expect(page.locator('#winnerWho')).toContainText('Песчинка №123');
  expect(leaks).toEqual([]);
});

test('M4: «Следить за банкой» marks the title as soon as the round ends, even without animation frames', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  for (let n = 0; n < 499; n++) db.add();
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '499');
  await page.locator('#notifyButton').click();
  await page.evaluate(() => { window.requestAnimationFrame = () => 0; }); // like a background tab
  db.broadcast(db.add()); // another player throws #500
  await expect(page.locator('#statusLabel')).toHaveText('РАУНД ЗАВЕРШЁН', { timeout: 10000 });
  await expect(page).toHaveTitle(/Раунд #1 завершён/, { timeout: 2000 });
  expect(leaks).toEqual([]);
});

// ---- L4 / L5 / L12 ----

test('L4: without memes.json, pulling the lever raises no page error', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  await db.mount(context);
  await context.route('**/memes/memes.json', (route) => route.fulfill({ status: 404, body: 'not found' }));
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await page.locator('#spinBtn').click();
  await expect(page.locator('html')).not.toHaveClass(/gated/, { timeout: 10000 });
  await page.waitForTimeout(1500);
  expect(errors).toEqual([]);
  expect(leaks).toEqual([]);
});

test('L5: the aria-live feed is not rebuilt while nothing happens; a new throw adds one row', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  for (let n = 0; n < 12; n++) db.add();
  db.realtimeDown = true; // polling every 5 s: the old page rebuilt the list on every poll
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '12');
  await page.evaluate(() => {
    window.__added = 0; window.__removed = 0;
    new MutationObserver((list) => list.forEach((m) => { window.__added += m.addedNodes.length; window.__removed += m.removedNodes.length; }))
      .observe(document.getElementById('activityList'), { childList: true });
  });
  await page.waitForTimeout(11000);
  expect(await page.evaluate(() => [window.__added, window.__removed])).toEqual([0, 0]);
  db.add();
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '13', { timeout: 7000 });
  expect(await page.evaluate(() => [window.__added, window.__removed])).toEqual([1, 1]);
  await expect(page.locator('#activityList li').last()).toContainText('закинул №13');
  expect(leaks).toEqual([]);
});

test('L12: a background tab plays no webcam clips and no meme drops', async ({ page, context }) => {
  const leaks = await guarded(context);
  const db = backend();
  await db.mount(context);
  await context.addInitScript(() => {
    window.__hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hidden });
    window.__hiddenPlays = 0; window.__plays = 0;
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      window.__plays++;
      if (window.__hidden) window.__hiddenPlays++;
      return play.apply(this, args);
    };
  });
  const memeRequests = [];
  page.on('request', (request) => { if (request.url().includes('/memes/')) memeRequests.push(request.url()); });
  await page.goto('/?intro=0');
  await expect(page.locator('#throwButton')).toBeEnabled();
  await page.waitForTimeout(1500);
  await page.evaluate(() => { window.__hidden = true; document.dispatchEvent(new Event('visibilitychange')); });
  const before = memeRequests.length;
  await page.evaluate(() => dispatchEvent(new CustomEvent('burmalda:throw', { detail: { number: 1 } })));
  await page.waitForTimeout(12000);
  expect(await page.evaluate(() => window.__hiddenPlays)).toBe(0);
  expect(memeRequests.length).toBe(before);
  const playsBefore = await page.evaluate(() => window.__plays);
  await page.evaluate(() => { window.__hidden = false; document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => page.evaluate(() => window.__plays), { timeout: 5000 }).toBeGreaterThan(playsBefore); // the webcam goes on
  expect(leaks).toEqual([]);
});
