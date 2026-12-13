// Migration 021 (test coins, the previous round's winner) and the pre-launch wipe
// (supabase/maintenance/wipe_test_money.sql) on a throwaway local Postgres
// (pg.mjs: Unix socket only, temporary directory, removed at the end).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SECRET, findPostgres, migrationFiles, startDatabase, stubFile } from './pg.mjs';

const skip = findPostgres() ? false : 'no local Postgres (set PG_BIN to its bin directory)';
const q = (value) => (value === null ? 'NULL' : `'${String(value).replace(/'/g, "''")}'`);
const TON = 1000000000n;
let db;
let walletN = 0;

const newUser = async () => {
  const id = randomUUID();
  await db.exec(`INSERT INTO auth.users (id) VALUES ('${id}')`);
  return id;
};
async function player() {
  const user = await newUser();
  const wallet = `0:${(++walletN).toString(16).padStart(64, 'd')}`;
  const result = await db.as(user, `public.link_wallet(${q(wallet)}, false, ${q(SECRET)})`);
  assert.equal(result.error, undefined, JSON.stringify(result.error));
  return { user, account: await db.exec(`SELECT account_id FROM sand_private.account_sessions WHERE user_id = '${user}'`) };
}
const balance = async (account) => BigInt(await db.exec(`SELECT ton_balance FROM sand_private.accounts WHERE id = '${account}'`));
// Since 026/027 the Worker names the amount (nanoTON, at most 10 TON; TEST_COINS in wrangler.jsonc).
const grant = (user, requestId = randomUUID(), secret = SECRET, amount = TON) => db.as(user,
  `public.grant_test_coins(${q(requestId)}, ${amount === null ? 'NULL' : amount}, ${q(secret)})`);
// The books balance per currency (026).
const ledgerBroken = () => db.exec(`
  SELECT count(*) FROM (
    SELECT a.id FROM sand_private.accounts a LEFT JOIN sand_private.ton_ledger l ON l.account_id = a.id
    GROUP BY a.id, a.ton_balance, a.usdt_balance
    HAVING a.ton_balance <> COALESCE(sum(l.amount) FILTER (WHERE l.currency = 'TON'), 0)
        OR a.usdt_balance <> COALESCE(sum(l.amount) FILTER (WHERE l.currency = 'USDT'), 0)
  ) broken`).then(Number);

before(async () => {
  if (skip) return;
  db = await startDatabase();
  await db.migrate([stubFile, ...migrationFiles()]);
  await db.exec(`CREATE OR REPLACE FUNCTION sand_private.throw_cooldown_ms(p_successes_last_minute integer) RETURNS integer
    LANGUAGE sql IMMUTABLE SET search_path = '' AS 'SELECT 0'`);
});
after(() => db?.stop());

test('test coins: +1 TON through the ledger (test_credit), once per request id; the books balance', { skip }, async () => {
  const a = await player();
  const requestId = randomUUID();
  const first = await grant(a.user, requestId);
  assert.equal(first.error, undefined, JSON.stringify(first.error));
  assert.deepEqual(first.data, { replayed: false, credited_nanoton: String(TON), ton_balance: String(TON) });
  const again = await grant(a.user, requestId);
  assert.equal(again.data.replayed, true);
  assert.equal(await balance(a.account), TON);
  assert.equal((await grant(a.user)).data.ton_balance, String(2n * TON));
  assert.equal(await db.exec(`SELECT count(*) || ':' || sum(amount) FROM sand_private.ton_ledger
    WHERE account_id = '${a.account}' AND entry_type = 'test_credit'`), `2:${2n * TON}`);
  // Another profile cannot reuse the id.
  const b = await player();
  assert.equal((await grant(b.user, requestId)).error?.hint, 'REQUEST_ID_REUSED');
  // The amount is bounded: nothing, nothing negative, nothing above 10 TON.
  for (const amount of [0, -1, null, 10n * TON + 1n]) {
    assert.equal((await grant(b.user, randomUUID(), SECRET, amount)).error?.hint, 'INVALID_AMOUNT', String(amount));
  }
  assert.equal(await balance(b.account), 0n);
  assert.equal((await grant(b.user, randomUUID(), SECRET, 10n * TON)).data.ton_balance, String(10n * TON));
  // Test coins buy grains like any TON.
  assert.equal((await db.as(a.user, `public.buy_grains(${q(randomUUID())}, 10, ${q(SECRET)})`)).error, undefined);
  assert.equal(await balance(a.account), 2n * TON - 80000000n);
  assert.equal(await ledgerBroken(), 0);
});

test('test coins: only the Worker (gateway secret), only a signed-in profile; anon cannot call it at all', { skip }, async () => {
  const a = await player();
  for (const secret of ['wrong', null]) assert.equal((await grant(a.user, randomUUID(), secret)).error?.code, '42501');
  // Not even as a player holding the secret without a profile, nor as anon with it.
  assert.equal((await db.as(null, `public.grant_test_coins(${q(randomUUID())}, ${TON}, ${q(SECRET)})`)).error?.code, '42501');
  assert.equal((await grant(null)).error?.code, '42501');
  assert.equal((await grant(await newUser())).error?.hint, 'SIGN_IN_REQUIRED');
  assert.equal(await balance(a.account), 0n);
});

test('snapshot: the previous round says who won it and what the winner got', { skip }, async () => {
  const a = await player();
  const round = Number(await db.exec(`SELECT id FROM public.rounds WHERE status = 'open'`));
  await db.exec(`INSERT INTO public.grains (round_id, number, user_id, nickname, request_id)
      SELECT ${round}, n, '${a.user}', 'vovan228', gen_random_uuid() FROM generate_series(1, 500) AS n;
    INSERT INTO sand_private.grain_owners (grain_id, account_id) SELECT id, '${a.account}' FROM public.grains WHERE round_id = ${round};
    UPDATE public.rounds SET status = 'tipped', grain_count = 500, winner_grain = 7, ended_at = now() WHERE id = ${round};
    INSERT INTO public.rounds DEFAULT VALUES;
    SELECT sand_private.settle_round(${round});`);
  const mine = (await db.as(a.user, 'public.get_round_snapshot(NULL)')).data.previous;
  assert.equal(mine.id, round);
  assert.equal(mine.winner_nickname, 'vovan228');
  assert.equal(mine.winner_is_mine, true);
  // 026: «prize» in the round's currency (was prize_nanoton).
  assert.equal(mine.prize, String(3600000000n));
  assert.equal(mine.currency, 'TON');
  const other = (await db.as(await newUser(), 'public.get_round_snapshot(NULL)')).data.previous;
  assert.equal(other.winner_is_mine, false);
});

test('pre-launch wipe: no money, no rounds, round 1 open; profiles stay', { skip }, async () => {
  const a = await player();
  await grant(a.user);
  // A pending payout request (027) is wiped too.
  assert.notEqual(await db.exec('SELECT count(*) FROM sand_private.withdrawals'), '0');
  const profiles = await db.exec('SELECT count(*) FROM sand_private.accounts');
  await db.exec(readFileSync(new URL('../../supabase/maintenance/wipe_test_money.sql', import.meta.url), 'utf8'));
  assert.equal(await db.exec('SELECT count(*) FROM sand_private.ton_ledger'), '0');
  assert.equal(await db.exec('SELECT count(*) FROM sand_private.withdrawals'), '0');
  assert.equal(await db.exec('SELECT coalesce(sum(usdt_balance), 0) FROM sand_private.accounts'), '0');
  assert.equal(await db.exec('SELECT count(*) FROM public.grains'), '0');
  assert.equal(await db.exec('SELECT coalesce(sum(ton_balance), 0) FROM sand_private.accounts'), '0');
  assert.equal(await db.exec('SELECT coalesce(sum(balance), 0) FROM sand_private.grain_balances'), '0');
  assert.equal(await db.exec(`SELECT string_agg(id || ':' || status || ':' || currency || ':' || grain_price, ',') FROM public.rounds`), '1:open:TON:8000000');
  assert.equal(await db.exec('SELECT count(*) FROM sand_private.accounts'), profiles);
  assert.equal(await ledgerBroken(), 0);
  // The game goes on: a coin, a purchase, a throw into round 1.
  assert.equal((await grant(a.user)).error, undefined);
  assert.equal((await db.as(a.user, `public.buy_grains(${q(randomUUID())}, 1, ${q(SECRET)})`)).error, undefined);
  const thrown = await db.as(a.user, `public.throw_grain(${q(randomUUID())}, ${q(SECRET)})`);
  assert.equal(thrown.error, undefined, JSON.stringify(thrown.error));
  assert.equal(thrown.data.round_id, 1);
});
