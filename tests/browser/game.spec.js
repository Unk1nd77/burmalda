import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { randomUUID } from 'node:crypto';

const url = 'https://owxsetpqaonywaiwsnrb.supabase.co';
const sdk = (await build({ stdin: { contents: "export { createClient } from '@supabase/supabase-js';", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' })).outputFiles[0].text;
const openRound = (id = 1) => ({ id, status: 'open', grain_count: 0, price_cents: 25, winner_grain: null, started_at: new Date().toISOString(), ended_at: null });

function backend() {
  const state = { rounds: [openRound()], grains: [], signIns: 0, rpcCalls: [], sockets: [], failNext: false, loseNext: false };
  state.broadcast = () => {
    for (const { ws, topic, joinRef } of state.sockets) {
      ws.send(JSON.stringify([joinRef, null, topic, 'postgres_changes', { ids: [1], data: {
        schema: 'public', table: 'rounds', type: 'UPDATE', record: state.rounds[0], old_record: {}, columns: [], commit_timestamp: new Date().toISOString(),
      } }]));
    }
  };
  state.add = (userId = 'other', requestId = randomUUID()) => {
    const round = state.rounds.find((r) => r.status === 'open');
    const grain = { id: state.grains.length + 1, round_id: round.id, number: ++round.grain_count, user_id: userId,
      nickname: userId === 'other' ? '<img src=x onerror=alert(1)>' : 'Игрок-тест', request_id: requestId, created_at: new Date().toISOString() };
    state.grains.push(grain);
    if (round.grain_count === 500) {
      Object.assign(round, { status: 'tipped', winner_grain: 123, ended_at: new Date().toISOString() });
      state.rounds.push(openRound(round.id + 1));
    }
    return grain;
  };
  state.mount = async (context) => {
    await context.route('**/supabase-config.js', (route) => route.fulfill({ contentType: 'text/javascript', body:
      `export const SUPABASE_URL = '${url}'; export const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_local_test_only';` }));
    await context.route('https://esm.sh/**', (route) => route.fulfill({ contentType: 'text/javascript', body: sdk }));
    // Every Supabase HTTP and WS request is intercepted; no live DB or auth writes.
    await context.route(url + '/**', async (route) => {
      const request = route.request(), target = new URL(request.url());
      const respond = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
      if (target.pathname === '/auth/v1/signup') {
        state.signIns++;
        const id = randomUUID(), exp = Math.floor(Date.now() / 1000) + 3600;
        const jwt = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url') + '.' +
          Buffer.from(JSON.stringify({ sub: id, exp, role: 'authenticated' })).toString('base64url') + '.signature';
        return respond({ access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: randomUUID(), user: { id, aud: 'authenticated', role: 'authenticated', is_anonymous: true } });
      }
      if (target.pathname === '/rest/v1/rpc/throw_grain') {
        const { p_request_id: requestId } = request.postDataJSON();
        state.rpcCalls.push(requestId);
        if (state.failNext) { state.failNext = false; return respond({ code: 'P0001', message: 'Wait before throwing again' }, 400); }
        const userId = JSON.parse(Buffer.from(request.headers().authorization.split('.')[1], 'base64url').toString()).sub;
        const existing = state.grains.find((g) => g.request_id === requestId && g.user_id === userId);
        const grain = existing || state.add(userId, requestId);
        state.broadcast();
        if (state.loseNext) { state.loseNext = false; return route.abort('connectionfailed'); }
        return respond({ round_id: grain.round_id, grain_number: grain.number, pot_cents: grain.number * 25,
          round_closed: grain.number === 500, winner_grain: state.rounds.find((r) => r.id === grain.round_id).winner_grain, replayed: !!existing });
      }
      const table = target.pathname.split('/').at(-1);
      if (!['rounds', 'grains'].includes(table)) throw new Error(`Unexpected Supabase request: ${target.pathname}`);
      let rows = [...state[table]];
      for (const [key, value] of target.searchParams) if (value.startsWith('eq.')) rows = rows.filter((r) => String(r[key]) === value.slice(3));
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
          const filters = payload.config.postgres_changes.map((f, n) => ({ ...f, id: n + 1 }));
          ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: { postgres_changes: filters } }]));
        } else if (event === 'heartbeat') ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} }]));
      });
      ws.onClose(() => { state.sockets = state.sockets.filter((s) => s.ws !== ws); });
    });
  };
  return state;
}

test('missing key: safe disabled UI without signup or fabricated game', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await expect(page.locator('#statusHint')).toContainText('publishable key');
  await expect(page.locator('#throwButton')).toBeDisabled();
  await expect(page.locator('#potValue')).toHaveText('—');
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
  db.add(); db.broadcast();
  await expect(page.locator('#activityList')).toContainText('<img src=x onerror=alert(1)>');
  expect(await page.locator('#activityList img').count()).toBe(0);
  expect(errors).toEqual([]);
  await a.close(); await b.close();
});

test('final throw keeps old round and DB winner visible before joining new round', async ({ page, context }) => {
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
  await expect(page.locator('#winnerOverlay')).toHaveClass(/show/, { timeout: 45000 });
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
