import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FEED_LIMIT, GameStore, POLL_DOWN_MS, POLL_LIVE_MS, potCents } from '../site/game-store.js';
import { SceneSync } from '../site/scene-sync.js';

const round = (count = 0, id = 1) => ({ id, status: 'open', grain_count: count, price_cents: 25, winner_grain: null });
const publicGrain = (grain) => ({
  id: grain.id,
  round_id: grain.round_id,
  number: grain.number,
  nickname: grain.nickname,
  created_at: grain.created_at,
  is_mine: grain.user_id === 'user',
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const memory = () => {
  const values = new Map();
  return { getItem: (k) => values.get(k), setItem: (k, v) => values.set(k, v), removeItem: (k) => values.delete(k) };
};
const cooldown = (ms = 2000) => ({
  cooldown_ms: ms,
  cooldown_remaining_ms: ms,
  next_allowed_at: new Date(Date.now() + ms).toISOString(),
});
function fakeClient(existingSession = true) {
  const fake = {
    rows: { rounds: [round()], grains: [] }, signIns: 0, requests: [], handlers: [],
    auth: {
      getSession: async () => ({ data: { session: existingSession ? { user: { id: 'user' } } : null } }),
      signInAnonymously: async () => { fake.signIns++; return { data: { session: { user: { id: 'user' } } } }; },
    },
    from(table) {
      const filters = []; let order, limit = Infinity, single = false;
      const q = {
        select: () => q, eq: (k, v) => { filters.push([k, v]); return q; },
        order: (k) => { order = k; return q; }, limit: (n) => { limit = n; return q; },
        single: () => { single = true; return q; }, maybeSingle: () => { single = true; return q; },
        then(resolve, reject) {
          const execute = async () => {
            if (fake.queryDelayOnce) {
              const wait = fake.queryDelayOnce;
              fake.queryDelayOnce = 0;
              await sleep(wait);
            }
            const rows = fake.rows[table].filter((r) => filters.every(([k, v]) => r[k] === v))
              .sort((a, b) => b[order] - a[order]).slice(0, limit);
            return { data: structuredClone(single ? rows[0] ?? null : rows) };
          };
          return execute().then(resolve, reject);
        },
      };
      return q;
    },
    channel: () => {
      const c = { on: (_, filter, fn) => { fake.handlers.push({ filter, fn }); return c; },
        subscribe: (fn) => { fake.subscription = fn; return c; } };
      return c;
    },
    removeChannel: () => {},
    rpc: async (name, args) => {
      // Stand-in for 016 get_round_snapshot: one call, one consistent picture.
      if (name === 'get_round_snapshot') {
        fake.snapshotReads = (fake.snapshotReads ?? 0) + 1;
        fake.snapshotArgs = args;
        if (fake.queryDelayOnce) {
          const wait = fake.queryDelayOnce;
          fake.queryDelayOnce = 0;
          await sleep(wait);
        }
        if (fake.snapshotError) return { data: null, error: fake.snapshotError, status: 0 };
        const latest = (status) => fake.rows.rounds.filter((r) => r.status === status).sort((a, b) => b.id - a.id)[0] ?? null;
        const active = latest('open');
        const shown = fake.rows.rounds.find((r) => r.id === args.p_round_id) ?? active;
        const grains = fake.rows.grains.filter((grain) => grain.round_id === shown?.id).sort((a, b) => b.number - a.number);
        return { data: structuredClone({
          active, round: shown, previous: latest('tipped'),
          grains: grains.slice(0, args.p_feed_limit ?? 20).map(publicGrain),
          mine: grains.filter((grain) => grain.user_id === 'user').map((grain) => grain.number),
        }), error: null, status: 200 };
      }
      if (name === 'list_public_grains') {
        const rows = fake.rows.grains
          .filter((grain) => grain.round_id === args.p_round_id)
          .sort((a, b) => b.number - a.number)
          .slice(0, 500)
          .map(publicGrain);
        return { data: structuredClone(rows), error: null, status: 200 };
      }
      fake.requests.push({ name, ...args });
      return fake.reply;
    },
  };
  return fake;
}

test('restores session once, or creates one anonymous session on first visit', async () => {
  for (const existing of [true, false]) {
    const client = fakeClient(existing);
    const store = new GameStore(client, { storage: memory() });
    try {
      await Promise.all([store.start(), store.start()]);
      assert.equal(client.signIns, existing ? 0 : 1);
      assert.equal(client.handlers.length, 2);
      assert.equal(store.snapshot.round.grain_count, 0);
    } finally { store.dispose(); }
  }
});

test('lost RPC response retains UUID across reload; replay does not create new request', async () => {
  const client = fakeClient(), storage = memory();
  const first = new GameStore(client, { storage });
  await first.start();
  client.reply = { error: { message: 'network' }, status: 0 };
  await assert.rejects(first.throwGrain());
  const id = client.requests[0].p_request_id;
  first.dispose();
  const second = new GameStore(client, { storage });
  try {
    await second.start();
    client.reply = { data: { round_id: 1, grain_number: 1, pot_cents: 25, replayed: true, ...cooldown() } };
    await second.throwGrain();
    assert.equal(client.requests[1].p_request_id, id);
    assert.equal(second.pending, null);
    assert.equal(second.snapshot.grains.length, 0); // Replay core must not invent an activity row.

    const real = {
      id: 1, round_id: 1, number: 1, user_id: 'user', nickname: 'Игрок-сервер',
      request_id: id, created_at: '2026-09-25T10:00:00.000Z',
    };
    const grainHandler = client.handlers.filter(({ filter }) => filter.table === 'grains').at(-1);
    grainHandler.fn({ new: structuredClone(real) });
    grainHandler.fn({ new: structuredClone(real) });
    assert.equal(second.snapshot.grains.length, 1);
    assert.deepEqual(second.snapshot.grains[0], { ...publicGrain(real), is_mine: true });
    assert.equal('user_id' in second.snapshot.grains[0], false);
    assert.equal('request_id' in second.snapshot.grains[0], false);
  } finally { second.dispose(); }
});

test('definite API rejection during an ambiguous retry retains UUID for safe replay', async () => {
  const client = fakeClient(), storage = memory(), ids = [];
  let reply = { status: 0, error: { message: 'lost response' } };
  const throwRequest = async (id) => { ids.push(id); return reply; };
  const first = new GameStore(client, { storage, throwRequest });
  await first.start();
  await assert.rejects(first.throwGrain());
  const id = first.pending.requestId;
  first.dispose();

  const second = new GameStore(client, { storage, throwRequest });
  try {
    await second.start();
    reply = { status: 401, error: { code: 'PGRST301', message: 'JWT expired' } };
    await assert.rejects(second.throwGrain(), (error) => error.code === 'PGRST301' && !error.ambiguous);
    assert.equal(second.pending.requestId, id);
    assert.equal(second.snapshot.round.grain_count, 0);

    reply = { status: 200, data: { round_id: 1, grain_number: 1, pot_cents: 25, replayed: true, ...cooldown() } };
    await second.throwGrain();
    assert.ok(ids.every((value) => value === id));
    assert.equal(second.pending, null);
    assert.equal(second.snapshot.round.grain_count, 1);
  } finally { second.dispose(); }
});
test('fresh request rejected by ingress rate limit clears UUID and blocks immediate resubmission', async () => {
  const client = fakeClient(), shared = memory();
  let calls = 0;
  const store = new GameStore(client, {
    storage: memory(), cooldownStorage: shared,
    throwRequest: async () => {
      calls++;
      return { data: null, status: 429, error: {
        code: 'RATE_LIMITED', message: 'Подождите минуту.', retry_after_seconds: 60,
      } };
    },
  });
  await store.start();
  try {
    await assert.rejects(store.throwGrain(), (error) =>
      error.code === 'RATE_LIMITED' && error.retryAfterMs === 60000 && error.ambiguous === false);
    assert.equal(store.pending, null);
    assert.ok(store.rateLimitRemainingMs() > 59000);

    await assert.rejects(store.throwGrain(), (error) =>
      error.code === 'LOCAL_RATE_LIMIT' && error.status === 429);
    assert.equal(calls, 1);
  } finally { store.dispose(); }
});

test('ingress rate limit preserves an older ambiguous UUID but blocks replay until the wait expires', async () => {
  const client = fakeClient(), storage = memory(), shared = memory(), ids = [];
  let reply = { data: null, status: 0, error: { message: 'lost response' } };
  const store = new GameStore(client, {
    storage, cooldownStorage: shared,
    throwRequest: async (id) => { ids.push(id); return reply; },
  });
  await store.start();
  try {
    await assert.rejects(store.throwGrain());
    const id = store.pending.requestId;

    reply = { data: null, status: 429, error: {
      code: 'RATE_LIMITED', message: 'Подождите минуту.', retry_after_seconds: 60,
    } };
    await assert.rejects(store.throwGrain(), (error) => error.code === 'RATE_LIMITED');
    assert.equal(store.pending.requestId, id);
    assert.ok(store.rateLimitRemainingMs() > 59000);

    await assert.rejects(store.throwGrain(), (error) => error.code === 'LOCAL_RATE_LIMIT');
    assert.deepEqual(ids, [id, id]);

    shared.removeItem(store.rateLimitKey);
    reply = { data: { round_id: 1, grain_number: 1, pot_cents: 25,
      round_closed: false, winner_grain: null, replayed: true, ...cooldown() }, status: 200 };
    await store.throwGrain();
    assert.deepEqual(ids, [id, id, id]);
    assert.equal(store.pending, null);
  } finally { store.dispose(); }
});

test('double click guarded; no snapshot update while RPC is unconfirmed', async () => {
  const client = fakeClient();
  let resolve;
  const store = new GameStore(client, {
    storage: memory(),
    throwRequest: () => new Promise((r) => { resolve = r; }),
  });
  await store.start();
  try {
    const request = store.throwGrain();
    await assert.rejects(store.throwGrain(), /уже/);
    client.rows.rounds[0].grain_count = 1;
    await store.refresh();
    assert.equal(store.snapshot.round.grain_count, 0);
    resolve({ data: {
      round_id: 1, grain_number: 1, pot_cents: 25,
      round_closed: false, winner_grain: null, replayed: false, ...cooldown(),
    }, status: 200 });
    await request;
  } finally { store.dispose(); }
});

test('shared cooldown blocks a second tab with the same auth user before RPC', async () => {
  const sharedCooldown = memory();
  const aClient = fakeClient(), bClient = fakeClient();
  const a = new GameStore(aClient, { storage: memory(), cooldownStorage: sharedCooldown });
  const b = new GameStore(bClient, { storage: memory(), cooldownStorage: sharedCooldown });
  await a.start();
  await b.start();
  try {
    aClient.reply = { data: {
      round_id: 1, grain_number: 1, pot_cents: 25,
      round_closed: false, winner_grain: null, replayed: false, ...cooldown(),
    }, error: null, status: 200 };
    await a.throwGrain();

    bClient.reply = { data: {
      round_id: 1, grain_number: 2, pot_cents: 50,
      round_closed: false, winner_grain: null, replayed: false, ...cooldown(),
    }, error: null, status: 200 };
    await assert.rejects(b.throwGrain(), /2 секунды/);
    assert.equal(bClient.requests.length, 0);
    assert.ok(b.cooldownRemainingMs() > 0);
  } finally {
    a.dispose();
    b.dispose();
  }
});

test('P0001 preserves the authoritative remaining cooldown and starts shared cooldown', async () => {
  const client = fakeClient();
  const sharedCooldown = memory();
  const store = new GameStore(client, { storage: memory(), cooldownStorage: sharedCooldown });
  await store.start();
  try {
    client.reply = {
      data: null,
      error: {
        code: 'P0001',
        message: 'Wait before throwing again',
        details: JSON.stringify({
          cooldown_ms: 8000,
          remaining_ms: 7300,
          next_allowed_at: new Date(Date.now() + 7300).toISOString(),
        }),
      },
      status: 400,
    };
    await assert.rejects(store.throwGrain(), /8 секунд/);
    const remaining = store.cooldownRemainingMs();
    assert.ok(remaining > 7000 && remaining <= 7300);
    assert.equal(store.pending, null);
  } finally { store.dispose(); }
});

test('successful RPC persists every authoritative progressive cooldown tier', async () => {
  for (const ms of [2000, 4000, 8000, 15000, 30000]) {
    const client = fakeClient();
    const sharedCooldown = memory();
    const store = new GameStore(client, { storage: memory(), cooldownStorage: sharedCooldown });
    await store.start();
    try {
      client.reply = {
        data: {
          round_id: 1,
          grain_number: 1,
          pot_cents: 25,
          round_closed: false,
          winner_grain: null,
          replayed: false,
          ...cooldown(ms),
        },
        error: null,
        status: 200,
      };
      await store.throwGrain();
      const remaining = store.cooldownRemainingMs();
      assert.ok(remaining > ms - 150 && remaining <= ms, `expected ~${ms}ms, got ${remaining}ms`);
    } finally { store.dispose(); }
  }
});

test('foreign sequential Realtime INSERT applies without REST reconciliation', async () => {
  const client = fakeClient();
  const scene = { adds: 0, reset() {}, add() { this.adds++; }, tip() {} };
  const bridge = new SceneSync(scene);
  let store;
  store = new GameStore(client, {
    storage: memory(),
    onSnapshot: (next) => bridge.update(next, Boolean(store?.pending)),
  });
  await store.start();
  const originalRead = store.readSnapshot.bind(store);
  let reads = 0;
  store.readSnapshot = async () => { reads++; return originalRead(); };
  try {
    const foreign = {
      id: 9, round_id: 1, number: 1, user_id: 'other', nickname: 'Другой игрок',
      request_id: '22222222-2222-4222-8222-222222222222',
      created_at: '2026-09-25T10:00:00.000Z',
    };
    client.rows.rounds[0].grain_count = 1;
    client.rows.grains = [structuredClone(foreign)];
    client.queryDelayOnce = 300;
    client.handlers.find(({ filter }) => filter.table === 'grains').fn({ new: foreign });
    assert.equal(store.snapshot.round.grain_count, 1);
    assert.equal(potCents(store.snapshot.round), 25);
    assert.equal(store.snapshot.grains.length, 1);
    assert.equal(store.snapshot.grains[0].id, 9);
    assert.equal(scene.adds, 1);

    await sleep(120);
    assert.equal(reads, 0);
    assert.equal(store.refreshPromise, null);
    assert.equal(store.snapshot.round.grain_count, 1);
  } finally { store.dispose(); }
});

test('own Realtime arriving before RPC stays hidden until RPC confirmation', async () => {
  const client = fakeClient();
  const scene = { adds: 0, reset() {}, add() { this.adds++; }, tip() {} };
  const bridge = new SceneSync(scene);
  let store;
  store = new GameStore(client, {
    storage: memory(),
    onSnapshot: (next) => bridge.update(next, Boolean(store?.pending)),
  });
  await store.start();

  let rpcResolve;
  try {
    store.throwRequest = (requestId) => new Promise((resolve) => {
      rpcResolve = resolve;
      const grain = {
        id: 1, round_id: 1, number: 1, user_id: 'user', nickname: 'Игрок-сервер',
        request_id: requestId, created_at: '2026-09-25T10:00:00.000Z',
      };
      client.handlers.find(({ filter }) => filter.table === 'grains').fn({ new: structuredClone(grain) });
    });

    const pending = store.throwGrain();
    await sleep(20);

    // Realtime proves a DB row exists, but this tab's own throw is not confirmed until RPC resolves.
    assert.equal(store.snapshot.round.grain_count, 0);
    assert.equal(store.snapshot.grains.length, 0);
    assert.equal(scene.adds, 0);

    rpcResolve({ data: {
      round_id: 1, grain_number: 1, pot_cents: 25,
      round_closed: false, winner_grain: null, replayed: false, ...cooldown(),
    }, status: 200 });

    const response = await pending;
    assert.equal(store.snapshot.round.grain_count, 1);
    assert.equal(potCents(store.snapshot.round), 25);
    assert.equal(store.snapshot.grains.length, 0);

    bridge.confirm(response);
    assert.equal(scene.adds, 1);
    store.flushDeferredRealtime(response);
    assert.equal(store.snapshot.grains.length, 1);
    assert.equal(store.snapshot.grains[0].nickname, 'Игрок-сервер');
    assert.equal(store.snapshot.grains[0].is_mine, true);
    assert.equal('user_id' in store.snapshot.grains[0], false);
    assert.equal('request_id' in store.snapshot.grains[0], false);
    assert.equal(scene.adds, 1);
  } finally { store.dispose(); }
});

test('RPC core is immediate while Realtime enriches metadata before slow reconciliation', async () => {
  const client = fakeClient();
  const scene = { adds: 0, reset() {}, add() { this.adds++; }, tip() {} };
  const bridge = new SceneSync(scene);
  let store;
  store = new GameStore(client, {
    storage: memory(),
    onSnapshot: (next) => bridge.update(next, Boolean(store?.pending)),
  });
  await store.start();

  let realtimeTimer;
  try {
    client.queryDelayOnce = 1500;
    store.throwRequest = async (requestId) => {
      const grain = {
        id: 1,
        round_id: 1,
        number: 1,
        user_id: 'user',
        nickname: 'Игрок-сервер',
        request_id: requestId,
        created_at: '2026-09-25T10:00:00.000Z',
      };
      realtimeTimer = setTimeout(() => {
        client.handlers.find(({ filter }) => filter.table === 'grains').fn({ new: structuredClone(grain) });
      }, 700);
      await sleep(400);
      client.rows.rounds[0].grain_count = 1;
      client.rows.grains = [grain];
      return { data: {
        round_id: 1,
        grain_number: 1,
        pot_cents: 25,
        round_closed: false,
        winner_grain: null,
        replayed: false,
        ...cooldown(),
      }, status: 200 };
    };

    const started = Date.now();
    const response = await store.throwGrain();
    const rpcElapsed = Date.now() - started;
    assert.ok(rpcElapsed >= 350 && rpcElapsed < 900, `RPC fast path took ${rpcElapsed}ms`);

    // Phase 1: core state is already visible, but no DB row was invented.
    assert.equal(store.snapshot.round.grain_count, 1);
    assert.equal(potCents(store.snapshot.round), 25);
    assert.equal(store.snapshot.grains.length, 0);
    bridge.confirm(response);
    assert.equal(scene.adds, 1);

    let reconciled = false;
    const reconciliation = store.refresh().finally(() => { reconciled = true; });
    const remaining = Math.max(0, 850 - (Date.now() - started));
    await sleep(remaining);

    // Phase 2: Realtime supplied the real row while SELECT is still delayed.
    assert.equal(reconciled, false);
    assert.equal(store.snapshot.grains.length, 1);
    assert.equal(store.snapshot.grains[0].id, 1);
    assert.equal(store.snapshot.grains[0].nickname, 'Игрок-сервер');
    assert.equal(store.snapshot.grains[0].created_at, '2026-09-25T10:00:00.000Z');
    assert.equal(scene.adds, 1);

    await reconciliation;
    assert.equal(store.snapshot.round.grain_count, client.rows.rounds[0].grain_count);
    assert.deepEqual(store.snapshot.grains, client.rows.grains.map(publicGrain));
    assert.equal(scene.adds, 1);
  } finally {
    clearTimeout(realtimeTimer);
    store.dispose();
  }
});

test('stale deferred round event cannot regress a newer RPC confirmation', async () => {
  const client = fakeClient(), store = new GameStore(client, { storage: memory() });
  await store.start();
  try {
    const roundHandler = client.handlers.find(({ filter }) => filter.table === 'rounds');
    store.throwRequest = async () => {
      roundHandler.fn({ new: { ...round(499, 1), status: 'open', winner_grain: null, ended_at: null } });
      await sleep(20);
      return { data: {
        round_id: 1, grain_number: 500, pot_cents: 12500,
        round_closed: true, winner_grain: 123, replayed: false, ...cooldown(),
      }, status: 200 };
    };
    await store.throwGrain();
    assert.equal(store.snapshot.round.grain_count, 500);
    assert.equal(store.snapshot.round.status, 'tipped');
    assert.equal(store.snapshot.round.winner_grain, 123);
    assert.equal(potCents(store.snapshot.round), 12500);
  } finally { store.dispose(); }
});

test('Realtime burst applies immediately without reconciliation when there is no gap', async () => {
  const client = fakeClient(), store = new GameStore(client, { storage: memory() });
  await store.start();
  const originalRead = store.readSnapshot.bind(store);
  let reads = 0;
  store.readSnapshot = async () => { reads++; return originalRead(); };
  try {
    const rows = [1, 2, 3].map((number) => ({
      id: number, round_id: 1, number, user_id: 'other', nickname: `Игрок-${number}`,
      request_id: `00000000-0000-4000-8000-00000000000${number}`,
      created_at: `2026-09-25T10:00:0${number}.000Z`,
    }));
    client.rows.rounds[0].grain_count = 3;
    client.rows.grains = rows;
    const handler = client.handlers.find(({ filter }) => filter.table === 'grains');
    for (const row of rows) handler.fn({ new: structuredClone(row) });

    assert.equal(store.snapshot.round.grain_count, 3);
    assert.equal(store.snapshot.grains.length, 3);
    await sleep(180);
    assert.equal(reads, 0);
    assert.equal(store.refreshPromise, null);
    assert.equal(store.snapshot.grains.length, 3);
  } finally { store.dispose(); }
});

test('grain-number gap triggers immediate reconciliation and restores missed metadata', async () => {
  const client = fakeClient(), store = new GameStore(client, { storage: memory() });
  await store.start();
  try {
    const rows = [1, 2, 3].map((number) => ({
      id: number, round_id: 1, number, user_id: 'other', nickname: `Игрок-${number}`,
      request_id: `10000000-0000-4000-8000-00000000000${number}`,
      created_at: `2026-09-25T10:01:0${number}.000Z`,
    }));
    client.rows.rounds[0].grain_count = 3;
    client.rows.grains = rows;
    client.handlers.find(({ filter }) => filter.table === 'grains').fn({ new: structuredClone(rows[2]) });

    // The confirmed #3 can advance core state immediately, while missing #1/#2 require recovery.
    assert.equal(store.snapshot.round.grain_count, 3);
    assert.deepEqual(store.snapshot.grains.map((g) => g.number), [3]);
    await sleep(80);
    await store.refreshPromise;
    assert.deepEqual(store.snapshot.grains.map((g) => g.number), [3, 2, 1]);
    assert.equal(store.snapshot.round.grain_count, 3);
  } finally { store.dispose(); }
});

test('reconciliation corrects an artificially desynchronized local snapshot', async () => {
  const client = fakeClient(), store = new GameStore(client, { storage: memory() });
  await store.start();
  try {
    store.snapshot = {
      ...store.snapshot,
      round: { ...store.snapshot.round, grain_count: 7, pot_cents: 175 },
      grains: [{ id: 99, round_id: 1, number: 7, user_id: 'ghost', nickname: 'ghost',
        request_id: '99999999-9999-4999-8999-999999999999', created_at: '2026-09-25T10:02:00.000Z' }],
    };
    await store.refresh();
    assert.equal(store.snapshot.round.grain_count, 0);
    assert.equal(potCents(store.snapshot.round), 0);
    assert.deepEqual(store.snapshot.grains, []);
  } finally { store.dispose(); }
});

test('Realtime round close applies winner immediately and a new open round does not auto-switch view', async () => {
  const client = fakeClient(), store = new GameStore(client, { storage: memory() });
  await store.start();
  try {
    const roundHandler = client.handlers.find(({ filter }) => filter.table === 'rounds');
    roundHandler.fn({ new: {
      ...round(500, 1), status: 'tipped', winner_grain: 77,
      ended_at: '2026-09-25T10:03:00.000Z',
    } });
    assert.equal(store.snapshot.round.id, 1);
    assert.equal(store.snapshot.round.status, 'tipped');
    assert.equal(store.snapshot.round.winner_grain, 77);
    assert.equal(store.snapshot.round.ended_at, '2026-09-25T10:03:00.000Z');

    roundHandler.fn({ new: round(0, 2) });
    assert.equal(store.snapshot.round.id, 1);
  } finally { store.dispose(); }
});

test('round Realtime ahead of grain metadata triggers one short recovery watchdog', async () => {
  const client = fakeClient(), store = new GameStore(client, { storage: memory() });
  await store.start();
  const originalRead = store.readSnapshot.bind(store);
  let reads = 0;
  store.readSnapshot = async () => { reads++; return originalRead(); };
  try {
    client.rows.rounds[0].grain_count = 1;
    client.rows.grains = [{
      id: 1, round_id: 1, number: 1, user_id: 'other', nickname: 'Recovered',
      request_id: '44444444-4444-4444-8444-444444444444', created_at: '2026-09-25T10:04:30.000Z',
    }];

    // Simulate a delivered rounds UPDATE while the matching grains INSERT is lost.
    client.handlers.find(({ filter }) => filter.table === 'rounds').fn({ new: structuredClone(client.rows.rounds[0]) });
    assert.equal(store.snapshot.round.grain_count, 1);
    assert.equal(store.snapshot.grains.length, 0);

    await sleep(750);
    if (store.refreshPromise) await store.refreshPromise;
    assert.equal(reads, 1);
    assert.equal(store.snapshot.grains[0].nickname, 'Recovered');
  } finally { store.dispose(); }
});

test('polling fallback reconciliation can recover state without Realtime delivery', async () => {
  const statuses = [];
  const client = fakeClient();
  const store = new GameStore(client, { storage: memory(), onConnection: (status) => statuses.push(status) });
  await store.start();
  try {
    client.subscription('CHANNEL_ERROR');
    client.rows.rounds[0].grain_count = 1;
    client.rows.grains = [{
      id: 1, round_id: 1, number: 1, user_id: 'other', nickname: 'Polling',
      request_id: '33333333-3333-4333-8333-333333333333', created_at: '2026-09-25T10:04:00.000Z',
    }];
    store.scheduleRefresh(0); // Same recovery path used by the 5-second fallback polling tick.
    await sleep(40);
    await store.refreshPromise;
    assert.equal(store.snapshot.round.grain_count, 1);
    assert.equal(store.snapshot.grains[0].nickname, 'Polling');
    assert.ok(statuses.includes('polling'));
  } finally { store.dispose(); }
});

test('500th grain preserves DB winner while new open round exists; next is read-only', async () => {
  const client = fakeClient(), store = new GameStore(client, { storage: memory() });
  await store.start();
  try {
    client.rows.rounds = [{ ...round(500), status: 'tipped', winner_grain: 123 }, round(0, 2)];
    client.rows.grains = Array.from({ length: 500 }, (_, n) => ({ id: n + 1, round_id: 1, number: n + 1 }));
    await store.refresh();
    assert.equal(store.snapshot.round.id, 1);
    assert.equal(store.snapshot.round.winner_grain, 123);
    assert.equal(potCents(store.snapshot.round), 12500);
    await store.followActive();
    assert.equal(store.snapshot.round.id, 2);
    assert.equal(store.snapshot.round.grain_count, 0);
    assert.equal(client.requests.length, 0);
  } finally { store.dispose(); }
});

test('reconnect backfills missed changes and reads real history', async () => {
  const client = fakeClient(), store = new GameStore(client, { storage: memory() });
  await store.start();
  try {
    client.rows.rounds[0].grain_count = 1;
    client.rows.grains.push({ id: 1, round_id: 1, number: 1, nickname: '<script>not markup</script>' });
    client.subscription('SUBSCRIBED');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(store.snapshot.round.grain_count, 1);
    assert.equal(store.snapshot.grains[0].nickname, '<script>not markup</script>');
  } finally { store.dispose(); }
});

test('physics uses independent population, no duplicate animation, and only DB can tip', () => {
  const scene = { count: 100000, adds: 0, tips: 0, reset: () => {}, add() { this.adds++; }, tip() { this.tips++; } };
  const bridge = new SceneSync(scene);
  const initial = { round: round(), grains: [], userId: 'user' };
  bridge.update(initial);
  const response = { round_id: 1, grain_number: 1, replayed: false };
  bridge.confirm(response);
  bridge.confirm(response);
  const updated = { ...initial, round: round(1), grains: [{ round_id: 1, number: 1, is_mine: true }] };
  bridge.update(updated);
  bridge.update(updated);
  assert.equal(scene.adds, 1);
  assert.equal(updated.round.grain_count, 1);
  assert.equal(scene.tips, 0);
  bridge.update({
    ...updated,
    round: { ...round(500), status: 'tipped', winner_grain: 123 },
    grains: [...updated.grains, { round_id: 1, number: 500, is_mine: false }],
  });
  assert.equal(scene.tips, 1);
  clearTimeout(bridge.settleTimer);
});

test('final RPC core animates grain before the tipped state is applied visually', () => {
  const scene = { adds: 0, tips: 0, reset() {}, add() { this.adds++; }, tip() { this.tips++; } };
  const bridge = new SceneSync(scene);
  bridge.update({ round: round(499), grains: [], userId: 'user' });
  bridge.update({ round: { ...round(500), status: 'tipped', winner_grain: 123 }, grains: [], userId: 'user' });
  assert.equal(scene.adds, 0);
  assert.equal(scene.tips, 0);
  bridge.confirm({ round_id: 1, grain_number: 500, replayed: false });
  assert.equal(scene.adds, 1);
  assert.equal(scene.tips, 1);
});

test('repeated tipped snapshots without final row preserve pending tip until confirm', () => {
  const scene = {
    falling: false, adds: 0, tips: 0,
    reset() {},
    add() { if (!this.falling) this.adds++; },
    tip() {
      if (this.falling) return;
      this.falling = true;
      this.tips++;
    },
  };
  const bridge = new SceneSync(scene);
  bridge.update({ round: round(499), grains: [], userId: 'user' });

  const tippedWithoutFinalRow = {
    round: { ...round(500), status: 'tipped', winner_grain: 123 },
    grains: [],
    userId: 'user',
  };
  bridge.update(tippedWithoutFinalRow);
  assert.equal(bridge.tipPending, true);
  assert.equal(scene.tips, 0);

  // A second tipped snapshot with the same count used to clear tipPending and tip too early.
  bridge.update(tippedWithoutFinalRow);
  assert.equal(bridge.tipPending, true);
  assert.equal(scene.tips, 0);
  assert.equal(scene.adds, 0);

  const response = { round_id: 1, grain_number: 500, replayed: false };
  bridge.confirm(response);
  assert.equal(scene.adds, 1);
  assert.equal(scene.tips, 1);
  assert.equal(bridge.tipPending, false);

  // Later metadata enrichment contains the real row; SandScene.tip() stays idempotent.
  bridge.update({
    ...tippedWithoutFinalRow,
    grains: [{
      id: 500, round_id: 1, number: 500, nickname: 'Игрок',
      created_at: '2026-09-25T10:05:00.000Z', is_mine: true,
    }],
  });
  assert.equal(scene.adds, 1);
  assert.equal(scene.tips, 1);
});

test('failed pending own request cannot animate from a realtime snapshot', () => {
  const scene = { adds: 0, reset() {}, add() { this.adds++; } };
  const bridge = new SceneSync(scene);
  assert.doesNotThrow(() => bridge.ready()); // First empty worker reset precedes DB load.
  bridge.update({ round: round(), grains: [], userId: 'user' });
  bridge.update({ round: round(1), grains: [{ round_id: 1, number: 1, is_mine: true }], userId: 'user' }, true);
  assert.equal(scene.adds, 0);
  clearTimeout(bridge.settleTimer);
});

// ---- Night audit H1/H2: one snapshot per refresh, no retry storm, sane polling ----

const grainRow = (number, userId = 'other', roundId = 1) => ({
  id: number, round_id: roundId, number, user_id: userId, nickname: `Игрок-${number}`,
  request_id: `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`,
  created_at: new Date(Date.UTC(2026, 9, 15, 10, 0, number)).toISOString(),
});

test('one refresh is one request: newest rows for the feed, own grains as numbers from the server', async () => {
  const client = fakeClient();
  client.rows.rounds[0].grain_count = 60;
  client.rows.grains = Array.from({ length: 60 }, (_, n) => grainRow(n + 1, n + 1 === 5 || n + 1 === 58 ? 'user' : 'other'));
  const store = new GameStore(client, { storage: memory() });
  try {
    await store.start();
    assert.equal(client.snapshotReads, 1);
    assert.equal(client.snapshotArgs.p_feed_limit, FEED_LIMIT);
    assert.equal(store.snapshot.grains.length, FEED_LIMIT);
    assert.equal(store.snapshot.grains[0].number, 60);
    assert.deepEqual(store.snapshot.mine, [58, 5]); // #5 is far below the feed, still «мой»
    await store.refresh();
    assert.equal(client.snapshotReads, 2);
    assert.equal(client.requests.length, 0);
  } finally { store.dispose(); }
});

test('a snapshot older than what Realtime already confirmed is kept back, without retries and without «offline»', async () => {
  const statuses = [];
  const client = fakeClient();
  const store = new GameStore(client, { storage: memory(), onConnection: (status) => statuses.push(status) });
  try {
    await store.start();
    client.subscription('SUBSCRIBED');
    await sleep(20);
    if (store.refreshPromise) await store.refreshPromise;
    const before = client.snapshotReads;
    client.queryDelayOnce = 150; // the read starts before grain #1 lands in "the database"
    const refresh = store.refresh();
    await sleep(30);
    const foreign = grainRow(1);
    client.handlers.find(({ filter }) => filter.table === 'grains').fn({ new: structuredClone(foreign) });
    assert.equal(store.snapshot.round.grain_count, 1);
    await refresh;
    assert.equal(store.snapshot.round.grain_count, 1, 'the older answer (0 grains) did not roll the page back');
    assert.equal(store.snapshot.grains[0].nickname, foreign.nickname);
    assert.equal(client.snapshotReads - before, 1, 'no retry loop');
    assert.ok(!statuses.includes('offline'));
  } finally { store.dispose(); }
});

test('a busy round (grains landing during every read) never reports «offline» and costs one request per refresh', async () => {
  const statuses = [];
  const client = fakeClient();
  const store = new GameStore(client, { storage: memory(), onConnection: (status) => statuses.push(status) });
  await store.start();
  client.subscription('SUBSCRIBED');
  const handler = client.handlers.find(({ filter }) => filter.table === 'grains');
  let number = 0;
  const land = setInterval(() => {
    const row = grainRow(++number);
    client.rows.rounds[0].grain_count = number;
    client.rows.grains.push(row);
    handler.fn({ new: structuredClone(row) });
  }, 5);
  try {
    await sleep(20);
    const before = client.snapshotReads;
    for (let i = 0; i < 20; i++) {
      client.queryDelayOnce = 15;
      await store.refresh();
    }
    assert.ok(client.snapshotReads - before <= 40, `${client.snapshotReads - before} reads for 20 refreshes`);
    assert.ok(!statuses.includes('offline'), statuses.join(','));
    assert.ok(store.snapshot.round.grain_count >= number - 1);
  } finally {
    clearInterval(land);
    store.dispose();
  }
});

test('polling: every 60 s with live Realtime, every 5 s without, none in a background tab, one read on return', async () => {
  assert.equal(POLL_LIVE_MS, 60000);
  assert.equal(POLL_DOWN_MS, 5000);
  const client = fakeClient();
  const visibility = new EventTarget();
  visibility.hidden = false;
  // Same rules, shorter clock: "60 s" = 300 ms, "5 s" = 25 ms.
  const store = new GameStore(client, { storage: memory(), visibility, pollLiveMs: 300, pollDownMs: 25 });
  const reads = async (ms) => {
    const before = client.snapshotReads;
    await sleep(ms);
    if (store.refreshPromise) await store.refreshPromise;
    return client.snapshotReads - before;
  };
  try {
    await store.start();
    assert.ok(await reads(200) >= 3, 'Realtime not up yet: fast polling');

    client.subscription('SUBSCRIBED');
    await reads(40); // the reconnect backfill
    assert.equal(await reads(200), 0, 'Realtime healthy: no polling within the long interval');
    assert.ok(await reads(200) >= 1, 'but still a rare safety-net poll');

    visibility.hidden = true;
    visibility.dispatchEvent(new Event('visibilitychange'));
    client.subscription('CHANNEL_ERROR');
    assert.equal(store.pollTimer, null);
    assert.equal(await reads(200), 0, 'background tab: no polling even with Realtime down');

    visibility.hidden = false;
    visibility.dispatchEvent(new Event('visibilitychange'));
    assert.ok(await reads(15) === 1, 'one read on return');
    assert.ok(await reads(200) >= 3, 'then polling resumes (Realtime still down: fast)');
  } finally { store.dispose(); }
});

test('a failed read is a connection problem; the next successful one recovers the status', async () => {
  const statuses = [];
  const client = fakeClient();
  const store = new GameStore(client, { storage: memory(), onConnection: (status) => statuses.push(status) });
  try {
    await store.start();
    client.snapshotError = { message: 'fetch failed' };
    store.scheduleRefresh(0);
    await sleep(20);
    assert.equal(statuses.at(-1), 'offline');
    client.snapshotError = null;
    await store.refresh();
    assert.equal(statuses.at(-1), 'polling');
  } finally { store.dispose(); }
});
