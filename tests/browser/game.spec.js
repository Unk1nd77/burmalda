import { test, expect } from '@playwright/test';
import { backend, storageKey, url } from './backend.mjs';

const immediateUiBudgetMs = process.env.CI ? 250 : 100;
// The winner never waits for the physics longer than WINNER_CAP_MS (8 s, app.js; audit M4).
const finalOverlayTimeoutMs = process.env.CI ? 30000 : 15000;

test('lost response keeps the UUID; retry after reload is idempotent', async ({ page, context }) => {
  const db = backend();
  await db.mount(context);
  await page.goto('/?intro=0');
  db.loseNext = true;
  await page.locator('#throwButton').click();
  await expect(page.locator('#throwButton')).toContainText('ПОВТОРИТЬ');
  const id = db.rpcCalls[0];

  await page.reload();
  await expect(page.locator('#throwButton')).toContainText('ПОВТОРИТЬ');
  await page.locator('#throwButton').click();
  await expect(page.locator('#activityList li.sys').last()).toContainText('повтор без второго');
  expect(db.rpcCalls).toEqual([id, id]);
  expect(db.grains).toHaveLength(1);
});

test('IP throttle gives actionable feedback and does not animate or confirm', async ({ page, context }) => {
  const db = backend();
  await db.mount(context);
  await context.route('**/api/throw-grain', (route) => route.fulfill({ status: 429,
    headers: { 'retry-after': '60' }, json: { code: 'RATE_LIMITED', message: 'Слишком много запросов с этой сети. Подождите минуту.' } }));
  await page.goto('/?intro=0');
  await page.locator('#throwButton').click();
  await expect(page.locator('#activityList li.sys').last()).toContainText('Подождите минуту');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '0');
  await expect(page.locator('#throwButton')).toBeDisabled();
  await expect(page.locator('#throwButton').locator('strong')).toContainText(/ПОДОЖДИТЕ 60 С|ПОДОЖДИТЕ 59 С/);
  expect(db.grains).toHaveLength(0);

  // The response body intentionally omits retry_after_seconds: this verifies
  // the client propagates Retry-After and persists the ingress wait.
  await page.reload();
  await expect(page.locator('#throwButton')).toBeDisabled();
  await expect(page.locator('#throwButton').locator('strong')).toContainText(/ПОДОЖДИТЕ/);
});

test('missing key: safe disabled UI without signup or fabricated game', async ({ page, context }) => {
  const errors = [];
  let supabaseRequests = 0;
  page.on('pageerror', (error) => errors.push(error.message));

  // The repository contains a real public publishable key. This test must create the
  // missing-key condition explicitly instead of depending on repository configuration.
  await context.route('**/supabase-config.js', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: `export const SUPABASE_URL = '${url}'; export const SUPABASE_PUBLISHABLE_KEY = 'replace-me...';` +
      ` export const SUPABASE_BROWSER_URL = '${url}'; export const SUPABASE_STORAGE_KEY = '${storageKey}';`,
  }));
  await context.route(url + '/**', (route) => {
    supabaseRequests++;
    return route.abort();
  });

  await page.goto('/?intro=0');
  await expect(page.locator('#statusHint')).toContainText('publishable key');
  await expect(page.locator('#throwButton')).toBeDisabled();
  await expect(page.locator('#potValue')).toHaveText('—');
  expect(supabaseRequests).toBe(0);
  expect(errors).toEqual([]);
});

test('real SDK: two visitors, Realtime, reload, failed RPC, idempotent retry and XSS-safe history', async ({ browser }) => {
  const db = backend();
  const a = await browser.newContext(), b = await browser.newContext();
  await db.mount(a); await db.mount(b);
  const page = await a.newPage(), other = await b.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  other.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/?intro=0'); await other.goto('/?intro=0');
  await expect(page.locator('#throwButton')).toBeEnabled();
  await expect(other.locator('#connectionStatus')).toContainText('Realtime');
  const grainRealtime = db.realtimeConfigs.find((config) => config.table === 'grains');
  expect(grainRealtime?.select).toEqual(['id', 'round_id', 'number', 'nickname', 'created_at']);
  expect(JSON.stringify(grainRealtime)).not.toContain('user_id');
  expect(JSON.stringify(grainRealtime)).not.toContain('request_id');
  await page.locator('#throwButton').click();
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '1');
  await expect(other.locator('#grainCount')).toHaveAttribute('data-count', '1', { timeout: 4000 });
  await expect(page.locator('#potValue')).toHaveText('0,008 TON');
  await page.reload();
  await expect(page.locator('#activityList li.mine')).toHaveCount(1);
  expect(db.signIns).toBe(2);
  db.failNext = true;
  await page.locator('#throwButton').click();
  await expect(page.locator('#activityList li.sys').last()).toContainText('2 секунды');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '1');
  db.loseNext = true;
  await page.locator('#throwButton').click();
  await expect(page.locator('#throwButton')).toContainText('ПОВТОРИТЬ');
  await page.reload();
  await expect(page.locator('#throwButton')).toContainText('ПОВТОРИТЬ');
  await page.locator('#throwButton').click();
  await expect(page.locator('#activityList li.sys').last()).toContainText('повтор без второго');
  expect(db.rpcCalls.at(-1)).toBe(db.rpcCalls.at(-2));
  expect(db.grains.length).toBe(2);
  const foreign = db.add(); db.broadcast(foreign);
  await expect(page.locator('#activityList')).toContainText('<img src=x onerror=alert(1)>');
  expect(await page.locator('#activityList img').count()).toBe(0);
  expect(db.directThrowRpcCalls).toBe(0);
  expect(db.directGrainReads).toBe(0);
  expect(errors).toEqual([]);
  await a.close(); await b.close();
});

test('server cooldown metadata drives the displayed countdown instead of a fixed 2 seconds', async ({ page, context }) => {
  const db = backend();
  db.failCooldownMs = 8000;
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#throwButton')).toBeEnabled();

  db.failNext = true;
  await page.locator('#throwButton').click();

  await expect(page.locator('#activityList li.sys').last()).toContainText('8 секунд');
  await expect(page.locator('#throwButton')).toBeDisabled();
  await expect(page.locator('#throwButton').locator('strong')).toContainText(/ПОДОЖДИТЕ [78] С/);
  expect(db.rpcCalls.length).toBe(1);
});

test('RPC 400ms updates core immediately; Realtime 700ms enriches metadata without reconciliation', async ({ page, context }) => {
  await context.addInitScript(() => {
    const original = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message?.type === 'add' && window.__fastPathTrace && window.__fastPathTrace.animationAt == null) {
        window.__fastPathTrace.animationAt = Date.now();
      }
      return original.call(this, message, ...rest);
    };
  });
  const db = backend();
  await db.mount(context);
  await page.goto('/?debugTiming=1&intro=0');
  await expect(page.locator('#throwButton')).toBeEnabled();
  // The start-up reads must be over before the throw: when Realtime connects after the first
  // snapshot the store reads once more (backfill), and a read a throw cuts short is rightly
  // repeated after it — that is not the «normal sequential» case this test is about.
  await expect(page.locator('#connectionStatus')).toHaveText('Подключено · Realtime');
  await expect.poll(() => Date.now() - (db.restRequests.at(-1)?.at ?? 0)).toBeGreaterThan(500);
  db.delays.rpc = 400;
  db.delays.realtime = 700;
  db.delays.reconciliation = 1500;

  await page.evaluate(() => {
    window.__sandJarTiming = [];
    const trace = window.__fastPathTrace = {
      started: Date.now(),
      countAt: null,
      activityAt: null,
      animationAt: null,
    };
    const count = document.getElementById('grainCount');
    const activity = document.getElementById('activityList');
    const captureCount = () => {
      if (trace.countAt == null && count.dataset.count === '1') trace.countAt = Date.now();
    };
    const captureActivity = () => {
      if (trace.activityAt == null && activity.textContent.includes('вы закинули №1')) trace.activityAt = Date.now();
    };
    new MutationObserver(captureCount).observe(count, { attributes: true, childList: true, subtree: true, characterData: true });
    new MutationObserver(captureActivity).observe(activity, { childList: true, subtree: true, characterData: true });
    document.getElementById('throwButton').click();
  });

  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '1', { timeout: 1000 });
  await expect(page.locator('#potValue')).toHaveText('0,008 TON');
  const coreTrace = await page.evaluate(() => window.__fastPathTrace);
  expect(coreTrace.countAt).not.toBeNull();
  expect(coreTrace.animationAt).not.toBeNull();
  expect(coreTrace.countAt - db.lastRpcResponseAt).toBeGreaterThanOrEqual(0);
  expect(coreTrace.countAt - db.lastRpcResponseAt).toBeLessThan(immediateUiBudgetMs);
  expect(coreTrace.animationAt - db.lastRpcResponseAt).toBeGreaterThanOrEqual(0);
  expect(coreTrace.animationAt - db.lastRpcResponseAt).toBeLessThan(immediateUiBudgetMs);
  // Do not assert the transient empty-history DOM here. On a loaded shared
  // runner Realtime can legitimately arrive after the core fast-path but
  // before Playwright performs the next locator assertion. The trace below
  // verifies the actual contract: core/animation precede metadata enrichment.
  await expect(page.locator('#activityList')).toContainText('вы закинули №1', { timeout: 1300 });
  const enrichedTrace = await page.evaluate(() => window.__fastPathTrace);
  expect(enrichedTrace.activityAt).not.toBeNull();
  expect(enrichedTrace.activityAt - enrichedTrace.started).toBeGreaterThanOrEqual(600);
  expect(enrichedTrace.activityAt - enrichedTrace.started).toBeLessThan(1300);
  expect(enrichedTrace.countAt).toBeLessThan(enrichedTrace.activityAt);
  expect(enrichedTrace.animationAt).toBeLessThan(enrichedTrace.activityAt);
  expect(await page.locator('#activityList li.throw').getAttribute('data-at')).toBe(db.grains[0].created_at);

  // Normal sequential Realtime must not start the expensive REST reconciliation path.
  await page.waitForTimeout(1500);
  expect(db.selectsInFlight).toBe(0);
  expect(db.selectDelayOnce).toBe(1500);
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', String(db.rounds[0].grain_count));
  await expect(page.locator('#potValue')).toHaveText('0,008 TON');
  expect(await page.locator('#activityList li').count()).toBe(1);
  expect(await page.locator('#activityList li.mine').count()).toBe(1);
  await expect(page.locator('#activityList li.mine')).toHaveCount(1);

  const timing = await page.evaluate(() => {
    const trace = window.__sandJarTiming || [];
    const first = (name) => trace.find((entry) => entry.name === name)?.at ?? null;
    const realtimeAppliedIndex = trace.findIndex((entry) => entry.name === 'realtime.ui-applied');
    const realtimeReceived = realtimeAppliedIndex < 0 ? null :
      trace.slice(0, realtimeAppliedIndex).findLast((entry) => entry.name === 'realtime.received')?.at ?? null;

    const reconcileDurations = [];
    let reconcileStartedAt = null;
    for (const entry of trace) {
      if (entry.name === 'reconcile.start') reconcileStartedAt = entry.at;
      else if (entry.name === 'reconcile.end' && reconcileStartedAt != null) {
        reconcileDurations.push(entry.at - reconcileStartedAt);
        reconcileStartedAt = null;
      }
    }

    return {
      names: trace.map((entry) => entry.name),
      clickToRpc: first('throw.rpc-confirmed') - first('throw.click'),
      rpcToUi: first('throw.ui-applied') - first('throw.rpc-confirmed'),
      realtimeToUi: first('realtime.ui-applied') - realtimeReceived,
      longestReconcileDuration: Math.max(0, ...reconcileDurations),
    };
  });
  for (const name of [
    'throw.click', 'throw.rpc-confirmed', 'throw.ui-applied',
    'realtime.received', 'realtime.ui-applied',
  ]) expect(timing.names).toContain(name);
  expect(timing.names).not.toContain('reconcile.start');
  expect(timing.names).not.toContain('reconcile.end');
  expect(timing.clickToRpc).toBeGreaterThanOrEqual(350);
  expect(timing.clickToRpc).toBeLessThan(900);
  expect(timing.rpcToUi).toBeGreaterThanOrEqual(0);
  expect(timing.rpcToUi).toBeLessThan(immediateUiBudgetMs);
  expect(timing.realtimeToUi).toBeGreaterThanOrEqual(0);
  expect(timing.realtimeToUi).toBeLessThan(immediateUiBudgetMs);
  expect(timing.longestReconcileDuration).toBe(0);
});

test('own Realtime before RPC does not expose unconfirmed activity', async ({ page, context }) => {
  const db = backend();
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#throwButton')).toBeEnabled();

  db.delays.rpc = 400;
  db.delays.realtime = 100;

  await page.locator('#throwButton').click({ noWaitAfter: true });
  await page.waitForTimeout(220);

  // The DB INSERT has already arrived through Realtime, but this tab still waits for its RPC.
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '0');
  await expect(page.locator('#activityList')).toContainText('В этом раунде пока нет бросков.');
  expect(await page.locator('#activityList li.mine').count()).toBe(0);

  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '1', { timeout: 500 });
  await expect(page.locator('#potValue')).toHaveText('0,008 TON');
  await expect(page.locator('#activityList')).toContainText('вы закинули №1', { timeout: 500 });
  expect(await page.locator('#activityList li').count()).toBe(1);
  expect(await page.locator('#activityList li.mine').count()).toBe(1);
});

test('second client applies sequential Realtime without starting reconciliation', async ({ page, context }) => {
  const db = backend();
  await db.mount(context);
  await page.goto('/?debugTiming=1&intro=0');
  await expect(page.locator('#throwButton')).toBeEnabled();

  db.selectDelayOnce = 1500;
  const foreign = db.add();
  db.broadcast(foreign);

  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '1', { timeout: 500 });
  await expect(page.locator('#activityList')).toContainText('<img src=x onerror=alert(1)>', { timeout: 500 });
  await page.waitForTimeout(150);
  expect(db.selectsInFlight).toBe(0);
  expect(db.selectDelayOnce).toBe(1500);

  const realtimeTiming = await page.evaluate(() => {
    const trace = window.__sandJarTiming || [];
    const appliedIndex = trace.findIndex((entry) => entry.name === 'realtime.ui-applied');
    const received = appliedIndex < 0 ? null :
      trace.slice(0, appliedIndex).findLast((entry) => entry.name === 'realtime.received')?.at ?? null;
    const applied = appliedIndex < 0 ? null : trace[appliedIndex].at;
    return { received, applied };
  });
  expect(realtimeTiming.received).not.toBeNull();
  expect(realtimeTiming.applied - realtimeTiming.received).toBeLessThan(immediateUiBudgetMs);

  await page.waitForTimeout(1500);
  expect(db.selectsInFlight).toBe(0);
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '1');
  expect(await page.locator('#activityList li').count()).toBe(1);
});

test('two tabs sharing one auth session coordinate the 2-second cooldown', async ({ context }) => {
  const db = backend();
  await db.mount(context);
  const page = await context.newPage();
  const other = await context.newPage();
  try {
    await page.goto('/?intro=0');
    await other.goto('/?intro=0');
    await expect(page.locator('#throwButton')).toBeEnabled();
    await expect(other.locator('#throwButton')).toBeEnabled();

    await page.locator('#throwButton').click();
    await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '1');

    // localStorage cooldown is shared across tabs and storage events disable
    // the other tab before it can hit the server-side P0001 rate limit.
    await expect(other.locator('#throwButton')).toBeDisabled();
    expect(db.rpcCalls.length).toBe(1);

    await expect(other.locator('#throwButton')).toBeEnabled({ timeout: 3500 });
    await other.locator('#throwButton').click();
    await expect(other.locator('#grainCount')).toHaveAttribute('data-count', '2');
    expect(db.rpcCalls.length).toBe(2);
  } finally {
    await page.close();
    await other.close();
  }
});

test('two users throwing nearly simultaneously stay deduplicated on both clients', async ({ browser }) => {
  const db = backend();
  const a = await browser.newContext(), b = await browser.newContext();
  await db.mount(a); await db.mount(b);
  const page = await a.newPage(), other = await b.newPage();
  try {
    await page.goto('/?intro=0'); await other.goto('/?intro=0');
    await expect(page.locator('#throwButton')).toBeEnabled();
    await expect(other.locator('#throwButton')).toBeEnabled();

    await Promise.all([
      page.locator('#throwButton').click(),
      other.locator('#throwButton').click(),
    ]);

    await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '2', { timeout: 4000 });
    await expect(other.locator('#grainCount')).toHaveAttribute('data-count', '2', { timeout: 4000 });
    await expect(page.locator('#activityList li.mine')).toHaveCount(1);
    await expect(other.locator('#activityList li.mine')).toHaveCount(1);
    expect(await page.locator('#activityList li').count()).toBe(2);
    expect(await other.locator('#activityList li').count()).toBe(2);
    expect(db.grains.length).toBe(2);
  } finally {
    await a.close(); await b.close();
  }
});

test('online and visibility recovery reconcile changes missed by Realtime', async ({ page, context }) => {
  const db = backend();
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#throwButton')).toBeEnabled();

  db.add(); // Intentionally do not broadcast: simulate a missed Realtime event.
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '1');

  db.add();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '2');
  expect(await page.locator('#activityList li').count()).toBe(2);
});

test('final throw keeps old round and DB winner visible before joining new round', async ({ page, context }) => {
  if (process.env.CI) test.setTimeout(150000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const db = backend();
  for (let n = 0; n < 499; n++) db.add();
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '499');
  await page.locator('#throwButton').click();
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '500');
  await expect(page.locator('#potValue')).toHaveText('4 TON');
  await expect(page.locator('#statusLabel')).toHaveText('РАУНД ЗАВЕРШЁН');
  await expect(page.locator('#winnerOverlay')).toHaveClass(/show/, { timeout: finalOverlayTimeoutMs });
  await expect(page.locator('#winnerWho')).toContainText('Песчинка №123');
  await page.screenshot({ path: 'test-results/completed-round.png' });
  await page.locator('#nextRoundButton').click();
  await expect(page.locator('#roundNumber')).toHaveText('0002');
  await expect(page.locator('#grainCount')).toHaveAttribute('data-count', '0');
  await expect(page.locator('#potValue')).toHaveText('0 TON');
  await expect(page.locator('#throwButton')).toBeEnabled();
  await page.screenshot({ path: 'test-results/new-round.png', animations: 'disabled' });
  expect(errors).toEqual([]);
});

// Records the stream events (burmalda:*) the page sends to efir.js.
const recordSignals = (context) => context.addInitScript(() => {
  window.__signals = [];
  for (const name of ['throw', 'topup', 'empty', 'near', 'round-end', 'login']) {
    addEventListener(`burmalda:${name}`, () => window.__signals.push(name));
  }
});
const signals = (page) => page.evaluate(() => window.__signals);

test('a guest throws nothing and sees the meme; Купить opens the profile with the three sign-in buttons', async ({ page, context }) => {
  const db = backend();
  db.guest = true;
  await recordSignals(context);
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#throwPrice')).toHaveText('песчинки кончились');
  await expect(page.locator('#profileNick')).toHaveText('Войти');
  await expect(page.locator('#balanceChip')).toBeHidden();

  // Nothing is thrown: the "out of grains" meme and a hint instead.
  await expect(page.locator('#throwButton')).toBeEnabled();
  await page.locator('#throwButton').click();
  await expect(page.locator('#activityList li.sys').last()).toContainText('Песчинки кончились');
  expect(db.grains).toHaveLength(0);
  expect(await signals(page)).toEqual(['empty']);

  // No separate "sign in" popup: Купить opens the profile, whose top is the sign-in.
  await page.locator('#buyButton').click();
  await expect(page.locator('#profileModal')).toBeVisible();
  await expect(page.locator('#shopModal')).toBeHidden();
  await expect(page.locator('#profileLogin')).toBeVisible();
  await expect(page.locator('#profileAccount')).toBeHidden();
  for (const name of ['Через Telegram', 'Через кошелёк', 'Через Google']) {
    await expect(page.getByRole('button', { name })).toBeVisible();
  }
  await page.locator('#closeProfile').click();

  // Войти in the header opens the same dialog.
  await page.locator('#profileButton').click();
  await expect(page.locator('#profileLogin')).toBeVisible();
});

test('sign in with a wallet, top up 0,5 TON, buy 10 grains and throw one', async ({ page, context }) => {
  const db = backend();
  db.guest = true;
  db.balance = 0;
  await recordSignals(context);
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#throwPrice')).toHaveText('песчинки кончились');

  await page.locator('#profileButton').click();
  await page.getByRole('button', { name: 'Через кошелёк' }).click();
  // The wallet's proof of the server challenge goes to the Worker; the same dialog turns into the profile.
  await expect(page.locator('#profileAccount')).toBeVisible();
  expect(db.walletLinks).toHaveLength(1);
  expect(db.walletLinks[0]).toMatchObject({ address: `0:${'ab'.repeat(32)}`, payload: 'challenge-payload', link: false });
  await expect(page.locator('#profileNick')).toHaveText('Игрок-ТЕСТ');
  await expect(page.locator('#profileAvatar')).toHaveText('И');
  await expect(page.locator('#balanceChip')).toHaveText('0 TON');
  await expect(page.locator('#profileBalance')).toHaveText('0');
  await expect(page.locator('#loginLinks')).toContainText('Кошелёкпривязан');
  await expect(page.locator('#loginLinks button')).toHaveCount(2);
  expect(await signals(page)).toEqual([]); // a brand-new profile, not a return

  // Top-up: TON amounts 0,5 / 1 / 5, the transfer is filled in for the player.
  await expect(page.locator('#topupAmounts .pack')).toHaveCount(3);
  await expect(page.locator('#rateNote')).toContainText('TON с подключённого кошелька, от 0,5 TON');
  await page.locator('#topupAmounts .pack').first().click();
  await expect(page.locator('#topupButton')).toHaveText('ПОПОЛНИТЬ НА 0,5 TON');
  await page.locator('#topupButton').click();
  await expect(page.locator('#topupStatus')).toContainText('Перевод ушёл');
  expect(db.topups).toEqual([{ paymentId: db.topups[0].paymentId, amount: '500000000' }]);
  expect(db.transfers).toHaveLength(1);
  expect(db.transfers[0].messages).toEqual([{ address: 'UQTestWalletAddress', amount: '500000000', payload: `payload-${db.topups[0].paymentId}` }]);

  // The wallet scan credits the balance on the server; the open dialog polls it every 5 s.
  db.ton = 500000000;
  await expect(page.locator('#activityList li.sys').last()).toContainText('Баланс пополнен на 0,5 TON', { timeout: 15000 });
  await expect(page.locator('#profileModal')).toBeHidden();
  await expect(page.locator('#balanceChip')).toHaveText('0,5 TON');
  expect(await signals(page)).toEqual(['topup']);

  // Buying is instant, straight from the balance.
  await page.locator('#buyButton').click();
  await expect(page.locator('#shopModal')).toBeVisible();
  await expect(page.locator('#shopBalance')).toHaveText('0,5');
  await expect(page.locator('#shopPacks .pack')).toHaveText(['10песчинок0,08 TON', '50песчинок0,4 TON', '100песчинок0,8 TON']);
  await page.locator('#shopPacks .pack').first().click();
  await expect(page.locator('#shopStatus')).toHaveText('Готово: +10 песчинок, списано 0,08 TON');
  await expect(page.locator('#shopModal')).toBeHidden();
  await expect(page.locator('#balanceChip')).toHaveText('0,42 TON');
  await expect(page.locator('#throwPrice')).toHaveText('осталось 10');
  expect(db.ton).toBe(420000000);
  expect(await signals(page)).toEqual(['topup', 'topup']);

  await page.locator('#throwButton').click();
  await expect(page.locator('#activityList li.mine').last()).toHaveText('вы закинули №1'); // 7ff6d25: the throw is a chat row
  await expect(page.locator('#throwPrice')).toHaveText('осталось 9');
  expect(db.grains).toHaveLength(1);
});

test('not enough TON: the shop closes, the meme plays and НЕ ХВАТАЕТ leads to the top-up', async ({ page, context }) => {
  const db = backend();
  db.ton = 50000000; // 0,05 TON
  await recordSignals(context);
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#balanceChip')).toHaveText('0,05 TON');

  await page.locator('#buyButton').click();
  await page.locator('#shopPacks .pack').first().click();
  await expect(page.locator('#shopModal')).toBeHidden();
  await expect(page.locator('#lowModal')).toBeVisible();
  await expect(page.locator('#lowText')).toHaveText('10 песчинок стоят 0,08 TON, а на балансе 0,05 TON. Не хватает 0,03 TON.');
  expect(await signals(page)).toEqual(['empty']);
  expect(db.buys.size).toBe(0); // decided on the page: nothing was sent

  await page.getByRole('button', { name: 'ПОПОЛНИТЬ БАЛАНС' }).click();
  await expect(page.locator('#lowModal')).toBeHidden();
  await expect(page.locator('#profileModal')).toBeVisible();
  await expect(page.locator('#profileAccount')).toBeVisible();
  await page.locator('#closeProfile').click();

  // Topped up elsewhere: opening the profile reads the balance once.
  db.ton = 150000000;
  await page.locator('#balanceChip').click();
  await expect(page.locator('#profileBalance')).toHaveText('0,15');
  await page.locator('#closeProfile').click();

  // The page believes there is enough, but it was spent in another tab: the server's 402 leads to the same place.
  db.ton = 0;
  await page.locator('#buyButton').click();
  await expect(page.locator('#shopBalance')).toHaveText('0,15');
  await page.locator('#shopPacks .pack').first().click();
  await expect(page.locator('#lowText')).toHaveText('10 песчинок стоят 0,08 TON, а на балансе 0 TON. Не хватает 0,08 TON.');
  await expect(page.locator('#balanceChip')).toHaveText('0 TON');
  expect(await signals(page)).toEqual(['empty', 'empty']);
  expect(db.balance).toBe(1000);
});

test('a rejected wallet proof or a rejected transfer leaves nothing signed in or paid', async ({ page, context }) => {
  const db = backend();
  db.guest = true;
  db.rejectLink = true;
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#throwPrice')).toHaveText('песчинки кончились');

  await page.locator('#profileButton').click();
  await page.getByRole('button', { name: 'Через кошелёк' }).click();
  await expect(page.locator('#activityList li.sys').last()).toContainText('Wallet proof rejected');
  await expect(page.locator('#profileLogin')).toBeVisible();
  await expect(page.locator('#profileNick')).toHaveText('Войти');

  db.rejectLink = false;
  await page.getByRole('button', { name: 'Через кошелёк' }).click();
  await expect(page.locator('#profileAccount')).toBeVisible();
  await page.evaluate(() => { window.__tonReject = true; });
  await page.locator('#topupAmounts .pack').nth(1).click();
  await page.locator('#topupButton').click();
  await expect(page.locator('#topupStatus')).toHaveText('Перевод не подтверждён в кошельке. Деньги не ушли.');
  // The picked amount stays, so the player can try again at once (restoreTopup).
  await expect(page.locator('#topupButton')).toHaveText('ПОПОЛНИТЬ НА 1 TON');
  expect(db.transfers).toHaveLength(0);
});

test('without a connected wallet the top-up connects it first, then the wallet opens with the amount filled in', async ({ page, context }) => {
  const db = backend(); // signed in (e.g. through Telegram on another device): no TON Connect wallet here
  await db.mount(context);
  await page.goto('/?intro=0');
  await page.locator('#balanceChip').click();
  await page.locator('#topupAmounts .pack').nth(2).click();
  await expect(page.locator('#topupButton')).toHaveText('ПОПОЛНИТЬ НА 5 TON');
  await page.locator('#topupButton').click();
  await expect(page.locator('#topupStatus')).toContainText('Перевод ушёл');
  // 025: nothing to copy by hand — the transfer went through the wallet with everything filled in.
  await expect(page.locator('#manualTransfer')).toHaveCount(0);
  const { paymentId } = db.topups[0];
  expect(db.topups).toEqual([{ paymentId, amount: '5000000000' }]);
  expect(db.transfers).toHaveLength(1);
  expect(db.transfers[0].messages).toEqual([{ address: 'UQTestWalletAddress', amount: '5000000000', payload: `payload-${paymentId}` }]);
});

test('server-side "no grains" answer opens the shop instead of retrying', async ({ page, context }) => {
  const db = backend();
  db.balance = 1;
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#throwPrice')).toHaveText('осталось 1');
  db.balance = 0; // Spent in another tab: the page still believes it has one.
  await page.locator('#throwButton').click();
  await expect(page.locator('#activityList li.sys').last()).toContainText('Песчинки закончились');
  await expect(page.locator('#shopModal')).toBeVisible();
  await expect(page.locator('#throwPrice')).toHaveText('песчинки кончились');
  expect(db.grains).toHaveLength(0);
});

test('signing back in to an existing profile plays the returning meme; the profile survives a reload; leaving makes a guest', async ({ page, context }) => {
  const db = backend();
  db.guest = true;
  db.returning = true;
  db.ton = 1250000000;
  db.balance = 7;
  await recordSignals(context);
  await db.mount(context);
  await page.goto('/?intro=0');
  await page.locator('#profileButton').click();
  await page.getByRole('button', { name: 'Через кошелёк' }).click();
  await expect(page.locator('#activityList li.sys').last()).toContainText('Вы вошли через Кошелёк как Игрок-ТЕСТ');
  await expect(page.locator('#balanceChip')).toHaveText('1,25 TON');
  await expect(page.locator('#throwPrice')).toHaveText('осталось 7');
  expect(await signals(page)).toEqual(['login']);

  await page.reload();
  await expect(page.locator('#profileNick')).toHaveText('Игрок-ТЕСТ');
  await expect(page.locator('#balanceChip')).toHaveText('1,25 TON');
  expect(db.walletLinks).toHaveLength(1); // the server remembers the session; no new sign-in
  expect(await signals(page)).toEqual([]); // a reload is not a return

  const signInsBefore = db.signIns;
  await page.locator('#profileButton').click();
  await page.locator('#logoutButton').click();
  await expect(page.locator('#profileNick')).toHaveText('Войти');
  await expect(page.locator('#balanceChip')).toBeHidden();
  await expect(page.locator('#throwPrice')).toHaveText('песчинки кончились');
  expect(db.logouts).toBe(1);
  expect(db.signIns).toBe(signInsBefore + 1); // a fresh guest session
});

test('Telegram, Google and Stars say clearly that they are not configured yet', async ({ page, context }) => {
  const db = backend();
  db.guest = true;
  await db.mount(context);
  await page.goto('/?intro=0');
  await page.locator('#profileButton').click();
  await page.getByRole('button', { name: 'Через Telegram' }).click();
  await expect(page.locator('#activityList li.sys').last()).toHaveText('Вход через Telegram пока не настроен.');
  await page.getByRole('button', { name: 'Через Google' }).click();
  await expect(page.locator('#activityList li.sys').last()).toHaveText('Вход через Google пока не настроен.');
  await expect(page.locator('#profileLogin')).toBeVisible();

  db.guest = false;
  await page.reload();
  await page.locator('#balanceChip').click();
  await page.locator('#methodStars').click();
  await expect(page.locator('#methodStars')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#topupAmounts .pack')).toHaveCount(0);
  await expect(page.locator('#rateNote')).toHaveText('Оплата звёздами Telegram пока не подключена.');
  await expect(page.locator('#topupButton')).toBeDisabled();
});

test('a top-up that lands after the dialog was closed still shows up; an empty-looking throw asks the server first (audit H4)', async ({ page, context }) => {
  const db = backend();
  db.balance = 0;
  await recordSignals(context);
  await db.mount(context);
  await page.goto('/?intro=0');
  await expect(page.locator('#throwPrice')).toHaveText('песчинки кончились');

  await page.locator('#balanceChip').click();
  await page.locator('#topupAmounts .pack').first().click();
  await page.locator('#topupButton').click();
  await expect(page.locator('#topupStatus')).toContainText('Перевод ушёл');
  await page.locator('#closeProfile').click(); // the player closes it while the transfer is on its way

  db.ton = 500000000;
  await expect(page.locator('#activityList li.sys').last()).toContainText('Баланс пополнен на 0,5 TON', { timeout: 20000 });
  await expect(page.locator('#balanceChip')).toHaveText('0,5 TON');
  expect(await signals(page)).toEqual(['topup']);

  // Grains bought on another device: this page still shows none, but asks before saying "кончились".
  db.balance = 3;
  await page.locator('#throwButton').click();
  await expect(page.locator('#activityList li.mine').last()).toHaveText('вы закинули №1'); // 7ff6d25: the throw is a chat row
  await expect(page.locator('#throwPrice')).toHaveText('осталось 2');
  expect(await signals(page)).toEqual(['topup', 'throw']);
});

test('nickname: invalid ones are refused on the page, a saved one shows in the header; others\' nicknames stay text', async ({ page, context }) => {
  const db = backend();
  await db.mount(context);
  await page.goto('/?intro=0');
  await page.locator('#profileButton').click();
  await expect(page.locator('#nickInput')).toHaveValue('Игрок-ТЕСТ');

  for (const bad of ['<img src=x onerror=alert(1)>', 'x', 'эмодзи😀']) {
    await page.locator('#nickInput').fill(bad);
    await page.locator('#nickSave').click();
    await expect(page.locator('#topupStatus')).toContainText('от 2 до 20');
  }
  expect(db.nicknames).toEqual([]);

  await page.locator('#nickInput').fill('  Тёмный   Лорд ');
  await page.locator('#nickInput').press('Enter');
  await expect(page.locator('#topupStatus')).toHaveText('Ник сохранён.');
  expect(db.nicknames).toEqual(['Тёмный Лорд']);
  await expect(page.locator('#profileNick')).toHaveText('Тёмный Лорд');
  await expect(page.locator('#profileAvatar')).toHaveText('Т');
  await page.locator('#closeProfile').click();

  // Another player's nickname with markup is shown as text, not as HTML.
  const foreign = db.add();
  foreign.nickname = '<b onmouseover=alert(1)>Вася</b>';
  db.broadcast(foreign);
  await expect(page.locator('#activityList')).toContainText('<b onmouseover=alert(1)>Вася</b>');
  // The name is one text node in its own <b>: no element came from the markup.
  expect(await page.locator('#activityList [onmouseover], #activityList b b').count()).toBe(0);
  await expect(page.locator('#activityList li.throw b').last()).toHaveText('<b onmouseover=alert(1)>Вася</b>');
});

test('Telegram sign-in sends the widget data to the Worker; Google goes to Supabase with a way back', async ({ page, context }) => {
  const db = backend();
  db.guest = true;
  db.identities = [];
  db.returning = true;
  db.config = {
    grain_price_nanoton: '8000000', packs: [10, 50, 100],
    topup: { ton: { min_nanoton: '500000000', amounts_nanoton: ['500000000', '1000000000', '5000000000'] }, stars: null },
    login: { ton: true, telegram: { bot_id: 123456789 } },
  };
  db.googleEnabled = true;
  await recordSignals(context);
  await db.mount(context);
  await page.goto('/?intro=0');
  await page.locator('#profileButton').click();

  // Closed the Telegram window: nothing happens.
  await page.getByRole('button', { name: 'Через Telegram' }).click();
  await expect(page.locator('#activityList li.sys').last()).toHaveText('Вход через Telegram отменён.');
  expect(db.telegramLogins).toHaveLength(0);

  const telegramUser = { id: 987654321, first_name: 'Вася', username: 'vasya_ton', auth_date: 1760000000, hash: 'a'.repeat(64) };
  await page.evaluate((user) => { window.__telegramUser = user; }, telegramUser);
  await page.getByRole('button', { name: 'Через Telegram' }).click();
  await expect(page.locator('#profileAccount')).toBeVisible();
  expect(await page.evaluate(() => window.__telegramOptions)).toEqual({ bot_id: 123456789, request_access: false });
  expect(db.telegramLogins).toEqual([{ auth: telegramUser, link: false }]);
  await expect(page.locator('#loginLinks')).toContainText('Telegramпривязан · @vasya_ton');
  expect(await signals(page)).toEqual(['login']);

  // Linking Google from the profile goes through Supabase Auth and comes back to the game without the gate.
  await page.locator('#loginLinks button[data-link="google"]').click();
  await expect.poll(() => db.oauthRedirects.some((href) => href.includes('/user/identities/authorize'))).toBe(true);
  const authorize = new URL(db.oauthRedirects.find((href) => href.includes('/user/identities/authorize')));
  expect(authorize.searchParams.get('provider')).toBe('google');
  expect(authorize.searchParams.get('redirect_to')).toBe('http://127.0.0.1:4173/?intro=0');
});

test('Stars top-up: 1 star = 1 grain, packs in grains, an invoice link to Telegram, the balance arrives in TON', async ({ page, context }) => {
  const db = backend();
  db.config = {
    grain_price_nanoton: '8000000', packs: [10, 50, 100],
    topup: { ton: null, stars: { star_price_nanoton: '8000000', min_stars: 10, amounts: [10, 50, 100] } },
    login: { ton: true, telegram: { bot_id: 123456789 } },
  };
  await recordSignals(context);
  await db.mount(context);
  await page.goto('/?intro=0');
  await page.locator('#balanceChip').click();
  await expect(page.locator('#rateNote')).toHaveText('Пополнение с кошелька пока не настроено.');
  await page.locator('#methodStars').click();
  await expect(page.locator('#topupAmounts .pack')).toHaveText(['10песчинок10 ⭐', '50песчинок50 ⭐', '100песчинок100 ⭐']);
  await expect(page.locator('#rateNote')).toHaveText('1 ⭐ = 1 песчинка (0,008 TON). Звёзды списываются в Telegram, баланс пополняется в TON.');
  await page.locator('#topupAmounts .pack').nth(1).click();
  await expect(page.locator('#topupButton')).toHaveText('ПОПОЛНИТЬ НА 50 ПЕСЧИНОК');
  await page.locator('#topupButton').click();
  const { paymentId } = db.starsInvoices[0];
  expect(db.starsInvoices).toEqual([{ paymentId, stars: 50 }]);
  await expect(page.locator('#starsInvoice')).toBeVisible();
  await expect(page.locator('#starsInvoice')).toHaveAttribute('href', `https://t.me/$invoice-${paymentId}`);

  db.ton = 400000000; // the webhook credited 50 × 0.008 TON
  await expect(page.locator('#activityList li.sys').last()).toContainText('Баланс пополнен на 0,4 TON', { timeout: 15000 });
  await expect(page.locator('#balanceChip')).toHaveText('0,4 TON');
  expect(await signals(page)).toEqual(['topup']);
});

test('Stars top-up at a rate that is not a whole grain: packs in stars with their TON', async ({ page, context }) => {
  const db = backend();
  db.config = {
    grain_price_nanoton: '8000000', packs: [10, 50, 100],
    topup: { ton: null, stars: { star_price_nanoton: '3000000', min_stars: 27, amounts: [27, 134, 267] } },
    login: { ton: true, telegram: { bot_id: 123456789 } },
  };
  await db.mount(context);
  await page.goto('/?intro=0');
  await page.locator('#balanceChip').click();
  await page.locator('#methodStars').click();
  await expect(page.locator('#topupAmounts .pack')).toHaveText(['27звёзд≈ 0,081 TON', '134звёзд≈ 0,402 TON', '267звёзд≈ 0,801 TON']);
  await expect(page.locator('#rateNote')).toContainText('1 звезда = 0,003 TON');
  await page.locator('#topupAmounts .pack').first().click();
  await expect(page.locator('#topupButton')).toHaveText('ПОПОЛНИТЬ НА 0,081 TON');
});
