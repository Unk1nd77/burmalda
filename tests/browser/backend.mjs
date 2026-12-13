// The mocked world the browser tests run in: Supabase (REST, RPC, Auth, Realtime
// WebSocket) and the Worker's /api/* routes, all answered inside Playwright.
// Nothing here reaches burmalda.fans, workers.dev, Supabase or toncenter.
import { randomUUID } from 'node:crypto';

export const url = 'https://owxsetpqaonywaiwsnrb.supabase.co';
export const storageKey = `sb-${new URL(url).hostname.split('.')[0]}-auth-token`;
export const openRound = (id = 1) => ({ id, status: 'open', grain_count: 0, price_cents: 25, grain_price_nanoton: 8000000, commission_percent: 10, winner_grain: null, started_at: new Date().toISOString(), ended_at: null });
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function backend() {
  const state = {
    rounds: [openRound()], grains: [], signIns: 0, rpcCalls: [], sockets: [],
    directThrowRpcCalls: 0, directGrainReads: 0, realtimeConfigs: [],
    failNext: false, loseNext: false, lastRpcResponseAt: null, selectDelayOnce: 0, selectsInFlight: 0,
    cooldownMs: 2000, failCooldownMs: 2000,
    // One profile in this little world. Every session is signed in to it unless
    // `guest` is set; then only sessions that signed in (state.linked) are.
    // balance = its grains, ton = its TON balance in nanoTON.
    balance: 1000, ton: 0, nickname: 'Игрок-ТЕСТ', identities: [{ provider: 'ton', label: null }],
    guest: false, linked: new Set(), returning: false, buys: new Map(), topups: [], logouts: 0, nicknames: [],
    walletLinks: [], transfers: [], rejectLink: false, config: null, googleEnabled: false, telegramLogins: [], starsInvoices: [],
    starsResponse: null, oauthRedirects: [], restRequests: [], snapshotReads: 0, realtimeDown: false,
    // audit2: what the page sent to /api/account/profile, unlinks and «Выйти на всех устройствах».
    profileBodies: [], unlinks: [], logoutOthers: 0, via: null, linkWindowMs: undefined, linkError: null, unlinkRefusal: null,
    delays: { rpc: 0, realtime: 0, reconciliation: 0 },
    // 019: winnings that may be withdrawn (nanoTON), the profile's TON wallet, requests made.
    testCoins: [],
    withdrawable: 0, withdrawWallet: 'UQBTv_M24QMqbiyEhnjNCfYU50L2RfmH9JCUiTw1xpknCQqR', withdrawItems: [], withdrawRequests: [],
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
  const signedIn = (userId) => !state.guest || state.linked.has(userId);
  state.profile = (userId) => (signedIn(userId) ? {
    signed_in: true, nickname: state.nickname, ton_balance: String(state.ton), grain_balance: state.balance, identities: state.identities,
    ...(state.via ? { via: state.via } : {}), ...(state.linkWindowMs === undefined ? {} : { link_window_ms: state.linkWindowMs }),
  } : { signed_in: false });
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
    await context.route('**/supabase-config.js', (route) => route.fulfill({ contentType: 'text/javascript', body:
      `export const SUPABASE_URL = '${url}'; export const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_local_test_only';` +
      // Same names as site/supabase-config.js. The browser address stays the direct one: the routes below catch it.
      ` export const SUPABASE_BROWSER_URL = '${url}'; export const SUPABASE_STORAGE_KEY = '${storageKey}';` }));
    // The real Supabase SDK is served from site/vendor (npm run vendor) like in production.

    // Stand-in for @tonconnect/ui: "connecting" picks window.__tonWallet at once
    // and returns the challenge as its proof; transfers are recorded, not sent.
    await context.route('**/vendor/tonconnect-ui.js', (route) => route.fulfill({ contentType: 'text/javascript', body: `
      const KEY = 'fake-ton-wallet';
      export const toUserFriendlyAddress = (raw) => 'UQ' + raw.slice(2, 10).toUpperCase() + 'xxxxxxxx' + raw.slice(-4).toUpperCase();
      export class TonConnectUI {
        constructor(options) {
          this.manifestUrl = options.manifestUrl;
          this.listeners = [];
          this.modalListeners = [];
          this.request = null;
          this.wallet = JSON.parse(localStorage.getItem(KEY) || 'null');
          this.connectionRestored = Promise.resolve(Boolean(this.wallet));
          window.__ton = this;
        }
        // As in @tonconnect/ui: both subscriptions return their unsubscribe.
        onStatusChange(listener) { this.listeners.push(listener); return () => { this.listeners = this.listeners.filter((l) => l !== listener); }; }
        onModalStateChange(listener) { this.modalListeners.push(listener); return () => { this.modalListeners = this.modalListeners.filter((l) => l !== listener); }; }
        emitModal(state) { for (const listener of [...this.modalListeners]) listener(state); }
        setConnectRequestParameters(request) { this.request = request; }
        emit(extra = {}) { for (const listener of this.listeners) listener(this.wallet ? { ...this.wallet, ...extra } : null); }
        async openModal() {
          const address = window.__tonWallet || '0:' + 'ab'.repeat(32);
          this.wallet = { account: { address, chain: '-239', publicKey: 'cd'.repeat(32), walletStateInit: 'state-init' } };
          localStorage.setItem(KEY, JSON.stringify(this.wallet));
          this.emit({ connectItems: { tonProof: { name: 'ton_proof', proof: { timestamp: 1, domain: { lengthBytes: 9, value: location.host }, payload: this.request?.value?.tonProof, signature: 'sig' } } } });
          this.emitModal({ status: 'closed', closeReason: 'wallet-selected' });
        }
        async disconnect() { this.wallet = null; localStorage.removeItem(KEY); this.emit(); }
        async sendTransaction(transaction) {
          if (window.__tonReject) throw new Error('User rejected');
          await window.__recordTransfer(transaction);
          return { boc: 'boc' };
        }
      }` }));
    await context.exposeFunction('__recordTransfer', (transaction) => { state.transfers.push(transaction); });
    const walletReply = (route, data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    await context.route('**/api/wallet/challenge', (route) => walletReply(route, { payload: 'challenge-payload' }));
    await context.route('**/api/wallet/link', (route) => {
      const body = route.request().postDataJSON();
      if (state.rejectLink) return walletReply(route, { code: 'INVALID_WALLET_PROOF', message: 'Wallet proof rejected: bad signature' }, 403);
      const userId = authUser(route.request());
      state.walletLinks.push({ userId, address: body.address, payload: body.proof.payload, link: body.link });
      state.linked.add(userId);
      if (!state.identities.some((identity) => identity.provider === 'ton')) state.identities = [...state.identities, { provider: 'ton', label: null }];
      return walletReply(route, { ...state.profile(userId), created: !state.returning, returning: state.returning });
    });

    // Profile endpoints of the Worker (worker/account.js), backed by `state`.
    await context.route('**/api/config', (route) => walletReply(route, state.config ?? {
      grain_price_nanoton: '8000000',
      packs: [10, 50, 100],
      topup: { ton: { min_nanoton: '500000000', amounts_nanoton: ['500000000', '1000000000', '5000000000'] }, stars: null },
      login: { ton: true, telegram: null },
    }));
    await context.route('**/api/account/profile', (route) => {
      const body = route.request().postDataJSON() ?? {};
      state.profileBodies.push(body);
      const profile = state.profile(authUser(route.request()));
      return walletReply(route, body.google === true && state.linkError && profile.signed_in ? { ...profile, link_error: state.linkError } : profile);
    });
    await context.route('**/api/account/unlink', (route) => {
      const { provider } = route.request().postDataJSON();
      state.unlinks.push(provider);
      if (state.unlinkRefusal) return walletReply(route, state.unlinkRefusal, state.unlinkRefusal.status ?? 403);
      state.identities = state.identities.filter((identity) => identity.provider !== provider);
      return walletReply(route, { ...state.profile(authUser(route.request())), signed_out: 1 });
    });
    await context.route('**/api/account/logout-others', (route) => {
      state.logoutOthers++;
      return walletReply(route, { ...state.profile(authUser(route.request())), signed_out: 2 });
    });
    // Stand-in for telegram-widget.js: "authorizes" at once with data the test chose.
    await context.route('https://telegram.org/js/telegram-widget.js*', (route) => route.fulfill({ contentType: 'text/javascript', body: `
      window.Telegram = { Login: { auth(options, callback) { window.__telegramOptions = options; callback(window.__telegramUser ?? false); } } };` }));
    await context.route('**/api/account/telegram', (route) => {
      const { auth, link } = route.request().postDataJSON();
      const userId = authUser(route.request());
      state.telegramLogins.push({ auth, link });
      state.linked.add(userId);
      if (!state.identities.some((identity) => identity.provider === 'telegram')) state.identities = [...state.identities, { provider: 'telegram', label: `@${auth.username}` }];
      return walletReply(route, { ...state.profile(userId), created: !state.returning, returning: state.returning });
    });
    await context.route('**/api/account/stars', (route) => {
      const { stars } = route.request().postDataJSON();
      const paymentId = randomUUID();
      state.starsInvoices.push({ paymentId, stars });
      return walletReply(route, { payment_id: paymentId, provider: 'stars', stars, credit_nanoton: String(stars * 4000000), invoice_url: `https://t.me/$invoice-${paymentId}` }, 201);
    });
    await context.route('**/api/account/nickname', (route) => {
      const { nickname } = route.request().postDataJSON();
      state.nicknames.push(nickname);
      state.nickname = nickname;
      return walletReply(route, state.profile(authUser(route.request())));
    });
    await context.route('**/api/account/logout', (route) => {
      state.logouts++;
      state.linked.delete(authUser(route.request()));
      return walletReply(route, { signed_in: false });
    });
    await context.route('**/api/account/buy', (route) => {
      const userId = authUser(route.request());
      if (!signedIn(userId)) return walletReply(route, { code: 'SIGN_IN_REQUIRED', message: 'Войдите в профиль.' }, 403);
      const { request_id: requestId, grains } = route.request().postDataJSON();
      const cost = grains * 8000000;
      const done = state.buys.get(requestId);
      if (done) return walletReply(route, { ...done, replayed: true });
      if (state.ton < cost) {
        // worker/account.js: INSUFFICIENT_BALANCE with the numbers from buy_grains (027).
        return walletReply(route, { code: 'INSUFFICIENT_BALANCE', message: 'Не хватает денег на балансе.', ton_balance: String(state.ton), cost_nanoton: String(cost) }, 402);
      }
      state.ton -= cost;
      state.balance += grains;
      const result = { replayed: false, grains, cost: String(cost), ton_balance: String(state.ton), grain_balance: state.balance };  // buy_grains (027)
      state.buys.set(requestId, result);
      return walletReply(route, result);
    });
    await context.route('**/api/account/topup', (route) => {
      const { amount_nanoton: amount } = route.request().postDataJSON();
      const paymentId = randomUUID();
      state.topups.push({ paymentId, amount });
      // worker/account.js (025): only the message the wallet sends — nothing to copy by hand.
      return walletReply(route, {
        payment_id: paymentId, currency: 'ton',
        message: { address: 'UQTestWalletAddress', amount_nanoton: amount, payload: `payload-${paymentId}` },
      }, 201);
    });

    // «Вывод» (worker/withdrawals.js): only winnings, only to the linked wallet, as a request.
    const withdrawState = () => ({
      withdrawable_nanoton: String(state.withdrawable), ton_balance: String(state.ton), wallet: state.withdrawWallet,
      items: [...state.withdrawItems].reverse(), min_nanoton: '100000000',
    });
    // Test mode (/api/config says test_coins: true): the top-up credits the picked amount at once.
    await context.route('**/api/test-coins', (route) => {
      // 022: the picked amount (amount_nanoton), as worker/test-coins.js takes it.
      const { request_id: requestId, amount_nanoton: amount = '1000000000' } = route.request().postDataJSON() ?? {};
      state.testCoins.push(requestId);
      state.ton += Number(amount);
      return walletReply(route, { replayed: false, credited_nanoton: amount, ton_balance: String(state.ton) }, 201);
    });
    await context.route('**/api/account/withdrawals', (route) => walletReply(route, withdrawState()));
    await context.route('**/api/account/withdraw', (route) => {
      const { request_id: requestId, amount_nanoton: amount } = route.request().postDataJSON();
      state.withdrawRequests.push({ requestId, amount });
      if (!state.withdrawWallet) return walletReply(route, { code: 'WALLET_REQUIRED', message: 'Сначала привяжите TON-кошелёк — выводим только на него.' }, 409);
      if (Number(amount) > state.withdrawable) {
        return walletReply(route, { code: 'NOT_WITHDRAWABLE', message: 'Вывести можно только выигрыш.', withdrawable_nanoton: String(state.withdrawable) }, 402);
      }
      state.withdrawable -= Number(amount);
      state.ton -= Number(amount);
      // The shape of 027's withdrawal JSON: amount, the network fee and what goes to the wallet.
      const fee = 10000000;
      const withdrawal = { id: requestId, kind: 'withdrawal', round_id: null, currency: 'TON', amount, amount_to_send: String(Number(amount) - fee),
        fee: String(fee), destination: state.withdrawWallet, status: 'requested', created_at: new Date().toISOString() };
      state.withdrawItems.push(withdrawal);
      return walletReply(route, { ...withdrawState(), replayed: false, withdrawal }, 201);
    });

    // Browser writes must use the same-origin Worker endpoint, never Supabase RPC directly.
    await context.route('**/api/throw-grain', async (route) => {
      const request = route.request();
      const respond = (data, status = 200) => route.fulfill({
        status, contentType: 'application/json', body: JSON.stringify(data),
      });
      const { request_id: requestId } = request.postDataJSON();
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
      // Migration 010: a new throw spends one purchased grain, a replay does not.
      if (!existing && (state.balance <= 0 || !signedIn(userId))) return respond({ code: 'PT402', message: 'No grains left' }, 402);
      if (!existing) state.balance--;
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
        grain_balance: state.balance,
      });
    });

    // Every Supabase HTTP and WS request is intercepted; no live DB or auth writes.
    await context.route(url + '/**', async (route) => {
      const request = route.request(), target = new URL(request.url());
      const respond = (data, status = 200) => route.fulfill({
        status, contentType: 'application/json', body: JSON.stringify(data),
      });

      const session = (id, email = null) => {
        const exp = Math.floor(Date.now() / 1000) + 3600;
        const jwt = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url') + '.' +
          Buffer.from(JSON.stringify({ sub: id, exp, role: 'authenticated', is_anonymous: !email })).toString('base64url') + '.signature';
        return {
          access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: randomUUID(),
          user: { id, aud: 'authenticated', role: 'authenticated', is_anonymous: !email, ...(email ? { email } : {}) },
        };
      };

      if (target.pathname === '/auth/v1/signup') {
        state.signIns++;
        return respond(session(randomUUID()));
      }

      if (target.pathname === '/rest/v1/rpc/throw_grain') {
        state.directThrowRpcCalls++;
        return respond({ code: 'DIRECT_RPC_DISABLED', message: 'Use Worker endpoint' }, 403);
      }

      if (target.pathname === '/rest/v1/rpc/get_my_balances') {
        const profile = state.profile(authUser(request));
        return respond(profile.signed_in
          ? { signed_in: true, ton_balance: profile.ton_balance, grain_balance: profile.grain_balance }
          : { signed_in: false, ton_balance: '0', grain_balance: 0 });
      }
      if (target.pathname === '/auth/v1/settings') return respond({ external: { google: state.googleEnabled } });
      if (target.pathname === '/auth/v1/logout') return route.fulfill({ status: 204 });
      // linkIdentity asks for the Google address first, then the browser goes there.
      if (target.pathname === '/auth/v1/user/identities/authorize') {
        state.oauthRedirects.push(target.href);
        return respond({ url: `${url}/auth/v1/authorize?provider=google&linking=1` });
      }
      if (target.pathname === '/auth/v1/authorize') {
        state.oauthRedirects.push(target.href);
        return route.fulfill({ contentType: 'text/html', body: '<p>Google</p>' });
      }

      if (target.pathname.startsWith('/rest/v1/')) state.restRequests.push({ path: target.pathname, at: Date.now() });

      // 016 get_round_snapshot: one consistent picture per call (same projection as list_public_grains).
      if (target.pathname === '/rest/v1/rpc/get_round_snapshot') {
        await delayedSelect();
        const { p_round_id: roundId = null, p_feed_limit: limit = 20 } = request.postDataJSON() ?? {};
        const userId = authUser(request);
        // 021: the previous round says who won it (the winning grain's nickname) and what the winner got;
        // since 026 the field is «prize» (get_round_snapshot), as site/app.js reads it.
        const lastWinner = (round, user) => {
          if (!round) return null;
          const grain = state.grains.find((g) => g.round_id === round.id && g.number === round.winner_grain);
          const pot = BigInt(round.grain_count) * BigInt(round.grain_price_nanoton ?? 8000000);
          return {
            ...round, winner_nickname: round.winner_nickname ?? grain?.nickname ?? null, winner_is_mine: grain ? grain.user_id === user : false,
            prize: round.prize ?? String(pot - pot * BigInt(round.commission_percent ?? 10) / 100n),
          };
        };
        const latest = (status) => state.rounds.filter((r) => r.status === status).sort((a, b) => b.id - a.id)[0] ?? null;
        const active = latest('open');
        const shown = state.rounds.find((r) => r.id === roundId) ?? active;
        const rows = state.grains.filter((grain) => grain.round_id === shown?.id).sort((a, b) => b.number - a.number);
        state.snapshotReads++;
        return respond({
          active, round: shown, previous: lastWinner(latest('tipped'), userId),
          grains: rows.slice(0, Math.min(50, Math.max(1, limit))).map((grain) => publicGrain(grain, userId)),
          mine: rows.filter((grain) => grain.user_id === userId).map((grain) => grain.number),
        });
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
        if (event === 'phx_join' && state.realtimeDown) {
          // Realtime refuses the channel: the page must fall back to polling.
          ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'error', response: { reason: 'down for the test' } }]));
        } else if (event === 'phx_join') {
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
