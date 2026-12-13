// Migration 016 (get_round_snapshot) against a throwaway local Postgres (see pg.mjs).
// One SELECT gives the page one consistent picture: no cross-checks, no retries.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { findPostgres, migrationFiles, startDatabase, stubFile } from './pg.mjs';

const skip = findPostgres() ? false : 'no local Postgres (set PG_BIN to its bin directory)';
const GRAIN_KEYS = ['created_at', 'id', 'is_mine', 'nickname', 'number', 'round_id'];

let db;
const A = randomUUID(), B = randomUUID();
const snapshot = (user, roundId = null, limit = null) => db.as(user,
  `public.get_round_snapshot(${roundId ?? 'NULL'}${limit == null ? '' : `, ${limit}`})`);

// Adds grains to the open round the way throw_grain does: the count and the row together.
const addGrains = (owners) => db.exec(owners.map((owner) => `
  WITH r AS (UPDATE public.rounds SET grain_count = grain_count + 1 WHERE status = 'open' RETURNING id, grain_count)
  INSERT INTO public.grains (round_id, number, user_id, nickname, request_id)
  SELECT r.id, r.grain_count, '${owner}', 'Игрок-${owner.slice(0, 4)}', '${randomUUID()}' FROM r;`).join('\n'));

before(async () => {
  if (skip) return;
  db = await startDatabase();
  await db.migrate([stubFile, ...migrationFiles()]);
  await db.exec(`INSERT INTO auth.users (id) VALUES ('${A}'), ('${B}')`);
  // 30 grains in round 1: A owns #3 and #25, B the rest.
  await addGrains(Array.from({ length: 30 }, (_, n) => (n + 1 === 3 || n + 1 === 25 ? A : B)));
});

after(() => db?.stop());

test('one call: open round, newest 20 grains in the public projection, my numbers', { skip }, async () => {
  const { data, error } = await snapshot(A);
  assert.equal(error, undefined);
  assert.equal(data.active.id, 1);
  assert.equal(data.round.id, 1);
  assert.equal(data.round.status, 'open');
  assert.equal(data.round.grain_count, 30);
  // 0.008 TON a grain: moved there by 020 (empty round), to USDT by 026 and back to TON by 027
  // (026 renamed grain_price_nanoton → grain_price and added the round's currency).
  assert.equal(data.round.grain_price, 8000000);
  assert.equal(data.round.currency, 'TON');
  assert.equal(data.previous, null);
  assert.deepEqual(data.grains.map((g) => g.number), Array.from({ length: 20 }, (_, n) => 30 - n));
  for (const grain of data.grains) assert.deepEqual(Object.keys(grain).sort(), GRAIN_KEYS);
  assert.deepEqual(data.grains.filter((g) => g.is_mine).map((g) => g.number), [25]);
  assert.deepEqual(data.mine, [25, 3]);
  assert.ok(!JSON.stringify(data).includes(A), 'no user id anywhere in the answer');

  const other = (await snapshot(B)).data;
  assert.equal(other.mine.length, 28);
  assert.equal(other.grains.filter((g) => g.is_mine).length, 19);
});

test('the feed size is bounded: 9 when asked, never more than 50 or less than 1', { skip }, async () => {
  assert.equal((await snapshot(A, null, 9)).data.grains.length, 9);
  assert.equal((await snapshot(A, null, 1000)).data.grains.length, 30);
  await addGrains(Array.from({ length: 40 }, () => B));
  assert.equal((await snapshot(A, null, 1000)).data.grains.length, 50);
  assert.equal((await snapshot(A, null, 0)).data.grains.length, 1);
  assert.equal((await snapshot(A, null, -5)).data.grains.length, 1);
});

test('a finished round stays readable; an unknown round falls back to the open one', { skip }, async () => {
  const count = Number(await db.exec('SELECT grain_count FROM public.rounds WHERE id = 1'));
  await db.exec(`BEGIN;
    UPDATE public.rounds SET status = 'tipped', winner_grain = 3, ended_at = now() WHERE id = 1;
    INSERT INTO public.rounds DEFAULT VALUES;
    COMMIT;`);
  const watched = (await snapshot(A, 1)).data;
  assert.equal(watched.round.id, 1);
  assert.equal(watched.round.status, 'tipped');
  assert.equal(watched.round.winner_grain, 3);
  assert.equal(watched.round.grain_count, count);
  assert.equal(watched.active.id, 2);
  assert.equal(watched.previous.id, 1);
  assert.deepEqual(watched.mine, [25, 3]);

  const fresh = (await snapshot(A)).data;
  assert.equal(fresh.round.id, 2);
  assert.deepEqual(fresh.grains, []);
  assert.deepEqual(fresh.mine, []);
  assert.equal(fresh.previous.id, 1);

  const unknown = (await snapshot(A, 999)).data;
  assert.equal(unknown.round.id, 2);
});

test('only signed-in sessions may call it; a guest without a session is refused', { skip }, async () => {
  const { error } = await db.as(null, 'public.get_round_snapshot(NULL)');
  assert.equal(error?.code, '42501');
  const grants = await db.exec(`SELECT string_agg(grantee, ',' ORDER BY grantee) FROM information_schema.routine_privileges
    WHERE routine_name = 'get_round_snapshot' AND privilege_type = 'EXECUTE'`);
  assert.equal(grants, 'authenticated,postgres');
});

test('while grains keep landing, every snapshot is internally consistent (count = newest grain)', { skip }, async () => {
  // A writer commits one grain at a time; readers never see the count and the rows disagree.
  const writer = db.run(`DO $$
    DECLARE n integer;
    BEGIN
      FOR i IN 1..150 LOOP
        UPDATE public.rounds SET grain_count = grain_count + 1 WHERE status = 'open' RETURNING grain_count INTO n;
        INSERT INTO public.grains (round_id, number, user_id, nickname, request_id)
        SELECT id, n, '${B}', 'Игрок-поток', gen_random_uuid() FROM public.rounds WHERE status = 'open';
        COMMIT;
        PERFORM pg_sleep(0.002);
      END LOOP;
    END $$;`);
  let done = false;
  const finished = writer.then((result) => { done = true; return result; });
  const results = [];
  while (!done && results.length < 80) results.push(...await Promise.all([snapshot(A), snapshot(A), snapshot(A)]));
  assert.equal((await finished).ok, true);
  const moving = new Set();
  for (const { data } of results) {
    const { round, grains } = data;
    moving.add(round.grain_count);
    assert.equal(grains.length, Math.min(round.grain_count, 20));
    if (round.grain_count) assert.equal(grains[0].number, round.grain_count);
    grains.forEach((grain, n) => assert.equal(grain.number, round.grain_count - n));
  }
  assert.ok(moving.size > 1, 'the readers really ran while grains were landing');
});
