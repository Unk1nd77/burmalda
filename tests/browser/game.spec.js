import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { randomUUID } from 'node:crypto';

const url = 'https://owxsetpqaonywaiwsnrb.supabase.co';
const sdk = (await build({ stdin: { contents: "export { createClient } from '@supabase/supabase-js';", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' })).outputFiles[0].text;
const openRound = (id = 1) => ({ id, status: 'open', grain_count: 0, price_cents: 25, winner_grain: null, started_at: new Date().toISOString(), ended_at: null });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const immediateUiBudgetMs = process.env.CI ? 250 : 100;
const finalOverlayTimeoutMs = process.env.CI ? 120000 : 45000;

function backend() {
  const state = {
    rounds: [openRound()], grains: [], signIns: 0, rpcCalls: [], sockets: [],
    directThrowRpcCalls: 0, directGrainReads: 0, realtimeConfigs: [],
    failNext: false, loseNext: false, lastRpcResponseAt: null, selectDelayOnce: 0, selectsInFlight: 0,
    cooldownMs: 2000, failCooldownMs: 2000, challengeTokens: [],
    delays: { rpc: 0, realtime: 0, reconciliation: 0 },
  };

  const publicGrain = (grain, userId = null) => ({
    id: grain.id,
    round_id: grain.round_id,
    number: grain.number,
    nickname: grain.nickname,
    created_at: grain.created_at,
    is_mine: userId != null && grain.user_id === userId,
  });
  const realtimeGrain = (grain) => {
    const row = publicGrain(grain);
    delete row.is_mine;
    return row;
  };
  const authUser = (request) => {
    const authorization = request.headers().authorization || '';
    const token = authorization.replace(/^Bearer\s+/i, '');
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
  };
  const delayedSelect = async () => {
    if (!state.selectDelayOnce) return;
    const wait = state.selectDelayOnce;
    state.selectDelayOnce = 0;
    state.selectsInFlight++;
    try { await sleep(wait); }
    finally { state.selectsInFlight--; }
  };

  state.broadcast = (grain = null) => {
    const send = () => {
      for (const { ws, topic, joinRef } of state.sockets) {
        if (grain) {
          ws.send(JSON.stringify([joinRef, null, topic, 'postgres_changes', { ids: [2], data: {
            schema: 'public', table: 'grains', type: 'INSERT', record: realtimeGrain(grain),
            old_record: {}, columns: [], commit_timestamp: new Date().toISOString(),
          } }]));
        }
        ws.send(JSON.stringify([joinRef, null, topic, 'postgres_changes', { ids: [1], data: {
          schema: 'public', table: 'rounds', type: 'UPDATE',
          record: state.rounds.find((r) => r.id === (grain?.round_id ?? state.rounds[0].id)) ?? state.rounds[0],
          old_record: {}, columns: [], commit_timestamp: new Date().toISOString(),
        } }]));
      }
    };
    if (state.delays.realtime) setTimeout(send, state.delays.realtime);
    else send();
  };

  state.add = (userId = 'other', requestId = randomUUID()) => {
    const round = state.rounds.find((r) => r.status === 'open');
    const grain = {
      id: state.grains.length + 1,
      round_id: round.id,
      number: ++round.grain_count,
      user_id: userId,
      nickname: userId === 'other' ? '<img src=x onerror=alert(1)>' : 'Игрок-тест',
      request_id: requestId,
      created_at: new Date().toISOString(),
    };
    state.grains.push(grain);
    if (round.grain_count === 500) {
      Object.assign(round, { status: 'tipped', winner_grain: 123, ended_at: new Date().toISOString() });
      state.rounds.push(openRound(round.id + 1));
    }
    return grain;
  };

  state.mount = async (context) => {
    await context.route('**/api/client-config', (route) => route.fulfill({ json: { turnstile_site_key: 'test-key' } }));
    await context.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({
      contentType: 'text/javascript', body: `
        let serial = 0;
        const widgets = new Map();
        globalThis.turnstile = {
          ready: () => { throw new Error('Turnstile ready() is invalid with async/defer loading'); },
          remove: (id) => { clearTimeout(widgets.get(id)); widgets.delete(id); },
          render: (container, options) => {
            globalThis.__challengeOptions = {action: options.action, cData: options.cData};
            globalThis.__challengeCallbacks = options;
            globalThis.__challengeRenders = (globalThis.__challengeRenders || 0) + 1;
            const token = 'test-token-' + (++serial) + '-' + crypto.randomUUID() + '-' + options.cData;
            const id = String(serial);
            widgets.set(id, setTimeout(() => {
              const mode = globalThis.__challengeMode || 'success';
              if (mode === 'success') options.callback(token);
              else if (mode !== 'manual') options[mode + '-callback']();
            }, globalThis.__challengeDelay || 0));
            return id;
          }
        };`,
    }));
    await context.route('**/supabase-config.js', (route) => route.fulfill({ contentType: 'text/javascript', body:
      `export const SUPABASE_URL = '${url}'; export const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_local_test_only';` }));
    await context.route('https://esm.sh/**', (route) => route.fulfill({ contentType: 'text/javascript', body: sdk }));

    // Browser writes must use the same-origin Worker endpoint, never Supabase RPC directly.
    await context.route('**/api/throw-grain', async (route) => {
      const request = route.request();
      const respond = (data, status = 200) => route.fulfill({
        status, contentType: 'application/json', body: JSON.stringify(data),
      });
      const { request_id: requestId, turnstile_token: token } = request.postDataJSON();
      expect(token).toMatch(/^test-token-/);
      expect(token.endsWith(requestId)).toBe(true);
      expect(state.challengeTokens).not.toContain(token);
      state.challengeTokens.push(token);
      state.rpcCalls.push(requestId);
      if (state.failNext) {
        state.failNext = false;
        const remainingMs = state.failCooldownMs;
        return respond({
          code: 'P0001',
          message: 'Wait before throwing again',
          details: JSON.stringify({
            cooldown_ms: remainingMs,
            remaining_ms: remainingMs,
            next_allowed_at: new Date(Date.now() + remainingMs).toISOString(),
          }),
        }, 400);
      }

      const userId = authUser(request);
      const existing = state.grains.find((g) => g.request_id === requestId && g.user_id === userId);
      const grain = existing || state.add(userId, requestId);
      if (!existing) state.broadcast(grain);
      if (state.loseNext) {
        state.loseNext = false;
        return route.abort('connectionfailed');
      }
      if (state.delays.rpc) await sleep(state.delays.rpc);
      state.selectDelayOnce = state.delays.reconciliation;
      state.lastRpcResponseAt = Date.now();
      return respond({
        round_id: grain.round_id,
        grain_number: grain.number,
        pot_cents: grain.number * 25,
        round_closed: grain.number === 500,
        winner_grain: state.rounds.find((r) => r.id === grain.round_id).winner_grain,
        replayed: !!existing,
        cooldown_ms: state.cooldownMs,
        cooldown_remaining_ms: state.cooldownMs,
        next_allowed_at: new Date(Date.now() + state.cooldownMs).toISOString(),
      });
    });

    // Every Supabase HTTP and WS request is intercepted; no live DB or auth writes.
    await context.route(url + '/**', async (route) => {
      const request = route.request(), target = new URL(request.url());
      const respond = (data, status = 200) => route.fulfill({
        status, contentType: 'application/json', body: JSON.stringify(data),
      });

      if (target.pathname === '/auth/v1/signup') {
        state.signIns++;
        const id = randomUUID(), exp = Math.floor(Date.now() / 1000) + 3600;
        const jwt = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url') + '.' +
          Buffer.from(JSON.stringify({ sub: id, exp, role: 'authenticated' })).toString('base64url') + '.signature';
        return respond({
          access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: exp,
          refresh_token: randomUUID(), user: { id, aud: 'authenticated', role: 'authenticated', is_anonymous: true },
        });
      }

      if (target.pathname === '/rest/v1/rpc/throw_grain') {
        state.directThrowRpcCalls++;
        return respond({ code: 'DIRECT_RPC_DISABLED', message: 'Use Worker endpoint' }, 403);
      }

      if (target.pathname === '/rest/v1/rpc/list_public_grains') {
        await delayedSelect();
        const { p_round_id: roundId } = request.postDataJSON();
        const userId = authUser(request);
        const rows = state.grains
          .filter((grain) => grain.round_id === roundId)
          .sort((a, b) => b.number - a.number)
          .slice(0, 500)
          .map((grain) => publicGrain(grain, userId));
        return respond(rows);
      }

      const table = target.pathname.split('/').at(-1);
      if (table === 'grains') {
        state.directGrainReads++;
        return respond({ code: '42501', message: 'permission denied for sensitive grain columns' }, 403);
      }
      if (table !== 'rounds') throw new Error(`Unexpected Supabase request: ${target.pathname}`);

      await delayedSelect();
      let rows = [...state.rounds];
      for (const [key, value] of target.searchParams) {
        if (value.startsWith('eq.')) rows = rows.filter((r) => String(r[key]) === value.slice(3));
      }
      const order = target.searchParams.get('order')?.split('.')[0];
      if (order) rows.sort((a, b) => b[order] - a[order]);
      rows = rows.slice(0, Number(target.searchParams.get('limit') || 1000));
      return respond(request.headers().accept?.includes('vnd.pgrst.object') ? rows[0] ?? null : rows);
    });

    await context.routeWebSocket(/supabase\.co\/realtime\//, (ws) => {
      ws.onMessage((raw) => {
        const [joinRef, ref, topic, event, payload] = JSON.parse(raw.toString());
        if (event === 'phx_join') {
          state.sockets.push({ ws, topic, joinRef });
          state.realtimeConfigs.push(...payload.config.postgres_changes);
          const filters = payload.config.postgres_changes.map((filter, n) => ({ ...filter, id: n + 1 }));
          ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', {
            status: 'ok', response: { postgres_changes: filters },
          }]));
        } else if (event === 'heartbeat') {
          ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} }]));
        }
      });
      ws.onClose(() => { state.sockets = state.sockets.filter((socket) => socket.ws !== ws); });
    });
  };

  return state;
}

test('background challenge refreshes before click; ready throw does not wait for another challenge', async ({ page, context }) => {
  const db = backend();
  await db.mount(context);
  await context.addInitScript(() => { globalThis.__challengeMode = 'manual'; });
  await page.goto('/');
  await expect(page.locator('#throwButton')).toBeEnabled();
  await expect.poll(() => page.evaluate(() => globalThis.__challengeRenders)).toBe(1);
  const preparedId = await page.evaluate(() => globalThis.__challengeOptions.cData);
  for (const mode of ['error', 'expired', 'timeout']) {
    await page.evaluate((value) => { globalThis.__challengeCallbacks[value + '-callback'](); }, mode);
    expect(db.rpcCalls).toHaveLength(0);
    await expect(page.locator('#grainCount')).toHaveText('0');
  }
  await page.evaluate(() => {
    const options = globalThis.__challengeCallbacks;
    options.callback('test-token-prefetched-' + options.cData);
  });
  await expect(page.locator('#securityStatus')).toContainText('Проверка пройдена');
  expect(await page.evaluate(() => Object.keys(sessionStorage).some((key) => key.startsWith('sand-jar:pending:')))).toBe(false);
  await page.locator('#throwButton').click();
  await expect(page.locator('#grainCount')).toHaveText('1');
  expect(db.rpcCalls).toEqual([preparedId]);
  expect(db.challengeTokens).toHaveLength(1);
  await expect.poll(() => page.evaluate(() => globalThis.__challengeRenders)).toBe(2);
  expect(await page.evaluate(() => globalThis.__challengeOptions.cData)).not.toBe(preparedId);
  const trace = await page.evaluate(() => globalThis.__sandJarTiming);
  const first = (name) => trace.findIndex((entry) => entry.name === name);
  expect(first('challenge.ready')).toBeLessThan(first('throw.click'));
  expect(first('throw.click')).toBeLessThan(first('throw.request-start'));
  expect(first('throw.request-start')).toBeLessThan(first('throw.rpc-confirmed'));
  // The second challenge is deliberately unresolved: it cannot delay confirmation.
  expect(db.grains).toHaveLength(1);
});

test('lost response + challenge failure + reload retains idempotency UUID and reacquires a token', async ({ page, context }) => {
  const db = backend();
  await db.mount(context);
  await page.goto('/');
  db.loseNext = true;
  await page.locator('#throwButton').click();
  await expect(page.locator('#throwButton')).toContainText('ПОВТОРИТЬ');
  const id = db.rpcCalls[0];
  await expect(page.locator('#securityStatus')).toContainText('Проверка пройдена');
  await page.evaluate(() => { globalThis.__challengeCallbacks['expired-callback'](); });
  await page.locator('#throwButton').click();
  await expect(page.locator('#throwButton')).toContainText('ПРОВЕРЯЕМ');
  await page.evaluate(() => { globalThis.__challengeCallbacks['error-callback'](); });
  await expect(page.locator('#toast')).toContainText('временно недоступна');
  await expect(page.locator('#throwButton')).toContainText('ПОВТОРИТЬ');
  await page.reload();
  await expect(page.locator('#throwButton')).toContainText('ПОВТОРИТЬ');
  await page.locator('#throwButton').click();
  await expect(page.locator('#toast')).toContainText('повтор без второго');
  expect(db.rpcCalls).toEqual([id, id]);
  expect(db.challengeTokens[0]).not.toBe(db.challengeTokens[1]);
  expect(db.grains).toHaveLength(1);
});

test('missing security config or blocked SDK fails closed but preserves read-only page', async ({ page, context }) => {
  const db = backend();
  await db.mount(context);
  await context.route('**/api/client-config', (route) => route.fulfill({ status: 503, json: { code: 'SECURITY_UNAVAILABLE' } }));
  await page.goto('/');
  await page.locator('#throwButton').click();
  await expect(page.locator('#toast')).toContainText('ещё не настроена');
  expect(db.rpcCalls).toHaveLength(0);
  await expect(page.locator('#grainCount')).toHaveText('0');
  await context.unroute('**/api/client-config');
  await context.route('**/api/client-config', (route) => route.fulfill({ json: { turnstile_site_key: 'test-key' } }));
  await context.route('https://challenges.cloudflare.com/**', (route) => route.abort());
  await page.reload();
  await page.locator('#throwButton').click();
  await expect(page.locator('#toast')).toContainText('заблокирована');
  expect(db.rpcCalls).toHaveLength(0);
});

test('IP throttle gives actionable feedback and does not animate or confirm', async ({ page, context }) => {
  const db = backend();
  await db.mount(context);
  await context.route('**/api/throw-grain', (route) => route.fulfill({ status: 429,
    headers: { 'retry-after': '60' }, json: { code: 'RATE_LIMITED', message: 'Слишком много запросов с этой сети. Подождите минуту.' } }));
  await page.goto('/');
  await page.locator('#throwButton').click();
  await expect(page.locator('#toast')).toContainText('Подождите минуту');
  await expect(page.locator('#grainCount')).toHaveText('0');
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
    body: `export const SUPABASE_URL = '${url}'; export const SUPABASE_PUBLISHABLE_KEY = 'replace-me...';`,
  }));
  await context.route(url + '/**', (route) => {
    supabaseRequests++;
    return route.abort();
  });

  await page.goto('/');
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
  await page.goto('/'); await other.goto('/');
  await expect(page.locator('#throwButton')).toBeEnabled();
  await expect(other.locator('#connectionStatus')).toContainText('Realtime');
  const grainRealtime = db.realtimeConfigs.find((config) => config.table === 'grains');
  expect(grainRealtime?.select).toEqual(['id', 'round_id', 'number', 'nickname', 'created_at']);
  expect(JSON.stringify(grainRealtime)).not.toContain('user_id');
  expect(JSON.stringify(grainRealtime)).not.toContain('request_id');
  await page.locator('#throwButton').click();
  await expect(page.locator('#grainCount')).toHaveText('1');
  await expect(other.locator('#grainCount')).toHaveText('1', { timeout: 4000 });
  await expect(page.locator('#potValue')).toHaveText('$0.25');
  await page.reload();
  await expect(page.locator('#myCountBadge')).toHaveText('1');
  expect(db.signIns).toBe(2);
  db.failNext = true;
  await page.locator('#throwButton').click();
  await expect(page.locator('#toast')).toContainText('2 секунды');
  await expect(page.locator('#grainCount')).toHaveText('1');
  db.loseNext = true;
  await page.locator('#throwButton').click();
  await expect(page.locator('#throwButton')).toContainText('ПОВТОРИТЬ');
  await page.reload();
  await expect(page.locator('#throwButton')).toContainText('ПОВТОРИТЬ');
  await page.locator('#throwButton').click();
  await expect(page.locator('#toast')).toContainText('повтор без второго');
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
  await page.goto('/');
  await expect(page.locator('#throwButton')).toBeEnabled();

  db.failNext = true;
  await page.locator('#throwButton').click();

  await expect(page.locator('#toast')).toContainText('8 секунд');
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
  await page.goto('/?debugTiming=1');
  await expect(page.locator('#throwButton')).toBeEnabled();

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
      if (trace.countAt == null && count.textContent.trim() === '1') trace.countAt = Date.now();
    };
    const captureActivity = () => {
      if (trace.activityAt == null && activity.textContent.includes('Ваша песчинка')) trace.activityAt = Date.now();
    };
    new MutationObserver(captureCount).observe(count, { childList: true, subtree: true, characterData: true });
    new MutationObserver(captureActivity).observe(activity, { childList: true, subtree: true, characterData: true });
    document.getElementById('throwButton').click();
  });

  await expect(page.locator('#grainCount')).toHaveText('1', { timeout: 1000 });
  await expect(page.locator('#potValue')).toHaveText('$0.25');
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
  await expect(page.locator('#activityList')).toContainText('Ваша песчинка', { timeout: 1300 });
  const enrichedTrace = await page.evaluate(() => window.__fastPathTrace);
  expect(enrichedTrace.activityAt).not.toBeNull();
  expect(enrichedTrace.activityAt - enrichedTrace.started).toBeGreaterThanOrEqual(600);
  expect(enrichedTrace.activityAt - enrichedTrace.started).toBeLessThan(1300);
  expect(enrichedTrace.countAt).toBeLessThan(enrichedTrace.activityAt);
  expect(enrichedTrace.animationAt).toBeLessThan(enrichedTrace.activityAt);
  expect(await page.locator('#activityList time').getAttribute('datetime')).toBe(db.grains[0].created_at);

  // Normal sequential Realtime must not start the expensive REST reconciliation path.
  await page.waitForTimeout(1500);
  expect(db.selectsInFlight).toBe(0);
  expect(db.selectDelayOnce).toBe(1500);
  await expect(page.locator('#grainCount')).toHaveText(String(db.rounds[0].grain_count));
  await expect(page.locator('#potValue')).toHaveText('$0.25');
  expect(await page.locator('#activityList li').count()).toBe(1);
  expect(await page.locator('#myList li').count()).toBe(1);
  await expect(page.locator('#myCountBadge')).toHaveText('1');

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
  await page.goto('/');
  await expect(page.locator('#throwButton')).toBeEnabled();

  db.delays.rpc = 400;
  db.delays.realtime = 100;

  await page.locator('#throwButton').click({ noWaitAfter: true });
  await page.waitForTimeout(220);

  // The DB INSERT has already arrived through Realtime, but this tab still waits for its RPC.
  await expect(page.locator('#grainCount')).toHaveText('0');
  await expect(page.locator('#activityList')).toContainText('В этом раунде пока нет бросков.');
  expect(await page.locator('#myList li').count()).toBe(0);

  await expect(page.locator('#grainCount')).toHaveText('1', { timeout: 500 });
  await expect(page.locator('#potValue')).toHaveText('$0.25');
  await expect(page.locator('#activityList')).toContainText('Ваша песчинка', { timeout: 500 });
  expect(await page.locator('#activityList li').count()).toBe(1);
  expect(await page.locator('#myList li').count()).toBe(1);
});

test('second client applies sequential Realtime without starting reconciliation', async ({ page, context }) => {
  const db = backend();
  await db.mount(context);
  await page.goto('/?debugTiming=1');
  await expect(page.locator('#throwButton')).toBeEnabled();

  db.selectDelayOnce = 1500;
  const foreign = db.add();
  db.broadcast(foreign);

  await expect(page.locator('#grainCount')).toHaveText('1', { timeout: 500 });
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
  await expect(page.locator('#grainCount')).toHaveText('1');
  expect(await page.locator('#activityList li').count()).toBe(1);
});

test('two tabs sharing one auth session coordinate the 2-second cooldown', async ({ context }) => {
  const db = backend();
  await db.mount(context);
  const page = await context.newPage();
  const other = await context.newPage();
  try {
    await page.goto('/');
    await other.goto('/');
    await expect(page.locator('#throwButton')).toBeEnabled();
    await expect(other.locator('#throwButton')).toBeEnabled();

    await page.locator('#throwButton').click();
    await expect(page.locator('#grainCount')).toHaveText('1');

    // localStorage cooldown is shared across tabs and storage events disable
    // the other tab before it can hit the server-side P0001 rate limit.
    await expect(other.locator('#throwButton')).toBeDisabled();
    expect(db.rpcCalls.length).toBe(1);

    await expect(other.locator('#throwButton')).toBeEnabled({ timeout: 3500 });
    await other.locator('#throwButton').click();
    await expect(other.locator('#grainCount')).toHaveText('2');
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
    await page.goto('/'); await other.goto('/');
    await expect(page.locator('#throwButton')).toBeEnabled();
    await expect(other.locator('#throwButton')).toBeEnabled();

    await Promise.all([
      page.locator('#throwButton').click(),
      other.locator('#throwButton').click(),
    ]);

    await expect(page.locator('#grainCount')).toHaveText('2', { timeout: 4000 });
    await expect(other.locator('#grainCount')).toHaveText('2', { timeout: 4000 });
    await expect(page.locator('#myCountBadge')).toHaveText('1');
    await expect(other.locator('#myCountBadge')).toHaveText('1');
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
  await page.goto('/');
  await expect(page.locator('#throwButton')).toBeEnabled();

  db.add(); // Intentionally do not broadcast: simulate a missed Realtime event.
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('#grainCount')).toHaveText('1');

  db.add();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('#grainCount')).toHaveText('2');
  expect(await page.locator('#activityList li').count()).toBe(2);
});

test('final throw keeps old round and DB winner visible before joining new round', async ({ page, context }) => {
  if (process.env.CI) test.setTimeout(150000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const db = backend();
  for (let n = 0; n < 499; n++) db.add();
  await db.mount(context);
  await page.goto('/');
  await expect(page.locator('#grainCount')).toHaveText('499');
  await page.locator('#throwButton').click();
  await expect(page.locator('#grainCount')).toHaveText('500');
  await expect(page.locator('#potValue')).toHaveText('$125.00');
  await expect(page.locator('#statusLabel')).toHaveText('РАУНД ЗАВЕРШЁН');
  await expect(page.locator('#winnerOverlay')).toHaveClass(/show/, { timeout: finalOverlayTimeoutMs });
  await expect(page.locator('#winnerGrain')).toHaveText('#123');
  await page.screenshot({ path: 'test-results/completed-round.png' });
  await page.locator('#nextRoundButton').click();
  await expect(page.locator('#roundNumber')).toHaveText('#0002');
  await expect(page.locator('#grainCount')).toHaveText('0');
  await expect(page.locator('#potValue')).toHaveText('$0.00');
  await expect(page.locator('#throwButton')).toBeEnabled();
  await page.screenshot({ path: 'test-results/new-round.png', animations: 'disabled' });
  expect(errors).toEqual([]);
});
