import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GameStore, potCents } from '../site/game-store.js';
import { SceneSync } from '../site/scene-sync.js';

const round = (count = 0, id = 1) => ({ id, status: 'open', grain_count: count, price_cents: 25, winner_grain: null });
const memory = () => {
  const values = new Map();
  return { getItem: (k) => values.get(k), setItem: (k, v) => values.set(k, v), removeItem: (k) => values.delete(k) };
};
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
          const rows = fake.rows[table].filter((r) => filters.every(([k, v]) => r[k] === v))
            .sort((a, b) => b[order] - a[order]).slice(0, limit);
          return Promise.resolve({ data: structuredClone(single ? rows[0] ?? null : rows) }).then(resolve, reject);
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
    rpc: async (name, args) => { fake.requests.push({ name, ...args }); return fake.reply; },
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
    client.reply = { data: { round_id: 1, grain_number: 1, pot_cents: 25, replayed: true } };
    const reply = await second.throwGrain();
    assert.equal(reply.request_id, id);
    assert.equal(client.requests[1].p_request_id, id);
    assert.equal(second.pending, null);
  } finally { second.dispose(); }
});

test('double click guarded; no snapshot update while RPC is unconfirmed', async () => {
  const client = fakeClient();
  const store = new GameStore(client, { storage: memory() });
  await store.start();
  let resolve;
  client.rpc = () => new Promise((r) => { resolve = r; });
  try {
    const request = store.throwGrain();
    await assert.rejects(store.throwGrain(), /уже/);
    client.rows.rounds[0].grain_count = 1;
    await store.refresh();
    assert.equal(store.snapshot.round.grain_count, 0);
    resolve({ data: { round_id: 1, grain_number: 1 } });
    await request;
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
  const response = { round_id: 1, request_id: 'request', grain_number: 1, replayed: false };
  bridge.confirm(response);
  bridge.confirm(response);
  const updated = { ...initial, round: round(1), grains: [{ request_id: 'request', user_id: 'user' }] };
  bridge.update(updated);
  bridge.update(updated);
  assert.equal(scene.adds, 1);
  assert.equal(updated.round.grain_count, 1);
  assert.equal(scene.tips, 0);
  bridge.update({ ...updated, round: { ...round(500), status: 'tipped', winner_grain: 123 } });
  assert.equal(scene.tips, 1);
  clearTimeout(bridge.settleTimer);
});

test('failed pending own request cannot animate from a realtime snapshot', () => {
  const scene = { adds: 0, reset() {}, add() { this.adds++; } };
  const bridge = new SceneSync(scene);
  assert.doesNotThrow(() => bridge.ready()); // First empty worker reset precedes DB load.
  bridge.update({ round: round(), grains: [], userId: 'user' });
  bridge.update({ round: round(1), grains: [{ request_id: 'pending', user_id: 'user' }], userId: 'user' }, 'pending');
  assert.equal(scene.adds, 0);
  clearTimeout(bridge.settleTimer);
});
