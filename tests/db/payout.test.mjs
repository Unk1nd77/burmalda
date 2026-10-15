// Winner payout and withdrawal requests (migration 019) on a throwaway local
// Postgres (pg.mjs: Unix socket only, temporary directory, removed at the end).
// Skipped when no Postgres is installed.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SECRET, findPostgres, migrationFiles, startDatabase, stubFile } from './pg.mjs';

const skip = findPostgres() ? false : 'no local Postgres (set PG_BIN to its bin directory)';
const q = (value) => (value === null ? 'NULL' : `'${String(value).replace(/'/g, "''")}'`);
const TON = 1000000000n;
let db;
let walletN = 0;
const nextWallet = () => `0:${(++walletN).toString(16).padStart(64, 'c')}`;
const loginHash = () => randomUUID().replace(/-/g, '').repeat(2);

const newUser = async () => {
  const id = randomUUID();
  await db.exec(`INSERT INTO auth.users (id) VALUES ('${id}')`);
  return id;
};
const accountOf = (user) => db.exec(`SELECT account_id FROM sand_private.account_sessions WHERE user_id = '${user}'`);
// A signed-in player: a session and its profile (with a TON wallet unless telegram).
async function player({ telegram = false } = {}) {
  const user = await newUser();
  const result = telegram
    ? await db.as(user, `public.sign_in_telegram(${q(String(100000 + ++walletN))}, '@p', false, ${q(loginHash())}, ${q(SECRET)})`)
    : await db.as(user, `public.link_wallet(${q(nextWallet())}, false, ${q(SECRET)})`);
  assert.equal(result.error, undefined, JSON.stringify(result.error));
  return { user, account: await accountOf(user) };
}
const balance = async (account) => BigInt(await db.exec(`SELECT ton_balance FROM sand_private.accounts WHERE id = '${account}'`));
const withdrawable = async (account) => BigInt(await db.exec(`SELECT sand_private.withdrawable('${account}')`));
const credit = (account, type, amount, reference = randomUUID()) =>
  db.exec(`SELECT sand_private.ledger_credit('${account}', '${type}', ${amount}, '${type}:${reference}')`);
const buy = (user, grains) => db.as(user, `public.buy_grains(${q(randomUUID())}, ${grains}, ${q(SECRET)})`);
const throwGrain = (user, requestId = randomUUID()) => db.as(user, `public.throw_grain(${q(requestId)}, ${q(SECRET)})`);
const withdraw = (user, amount, requestId = randomUUID(), opts = {}) => db.as(user,
  `public.request_withdrawal(${q(requestId)}, ${amount}, ${q(SECRET)}${opts.min ? `, ${opts.min}` : ''})`, opts);
const listMine = (user) => db.as(user, `public.get_withdrawals(${q(SECRET)})`);
const overview = () => db.as(null, `public.admin_overview(${q(SECRET)})`);
const markSent = (id, hash = null, opts = {}) => db.as(null, `public.admin_mark_withdrawal_sent(${q(id)}, ${q(hash)}, ${q(SECRET)})`, opts);
const reject = (id, opts = {}) => db.as(null, `public.admin_reject_withdrawal(${q(id)}, ${q(SECRET)})`, opts);
const settle = (roundId) => db.exec(`SELECT sand_private.settle_round(${roundId})`).then(JSON.parse);
const payoutOf = async (roundId) => JSON.parse(await db.exec(`SELECT COALESCE((SELECT to_jsonb(p) FROM sand_private.round_payouts p WHERE round_id = ${roundId}), 'null')`));
const winningsRows = (roundId) => db.exec(`SELECT count(*) FROM sand_private.ton_ledger WHERE entry_type = 'winnings' AND reference = 'round:${roundId}'`).then(Number);
const ledgerConsistent = () => db.exec(`
  SELECT count(*) FROM (
    SELECT a.id FROM sand_private.accounts a LEFT JOIN sand_private.ton_ledger l ON l.account_id = a.id
    GROUP BY a.id, a.ton_balance HAVING a.ton_balance <> COALESCE(sum(l.amount), 0)
  ) broken`).then(Number);
// Paid rounds and the ledger agree, and every pot is split into prize + commission.
const booksBroken = () => db.exec(`
  SELECT count(*) FROM sand_private.round_payouts p
  LEFT JOIN sand_private.ton_ledger l ON l.entry_type = 'winnings' AND l.reference = 'round:' || p.round_id
  WHERE (p.status = 'paid') <> (l.id IS NOT NULL)
     OR (l.id IS NOT NULL AND (l.amount <> p.winnings_nanoton OR l.account_id <> p.account_id))
     OR p.winnings_nanoton + p.commission_nanoton <> p.pot_nanoton`).then(Number);

// A finished round made by hand: 500 grains of `user`, the winner `winner`,
// grains owned by `owner` (an account id) or by nobody; `source` 'backfill_017'
// makes the owner rows the 017 guesses.
async function finishedRound({ user = randomUUID(), owner = null, winner = 7, grains = 500, source = 'throw' } = {}) {
  const roundId = Number(await db.exec(`INSERT INTO public.rounds (status, grain_count, winner_grain, ended_at)
    VALUES ('tipped', 500, ${winner}, now()) RETURNING id`));
  if (grains) {
    await db.exec(`INSERT INTO public.grains (round_id, number, user_id, nickname, request_id)
      SELECT ${roundId}, n, '${user}', 'Игрок-тест', gen_random_uuid() FROM generate_series(1, ${grains}) AS n`);
  }
  if (owner) {
    await db.exec(`INSERT INTO sand_private.grain_owners (grain_id, account_id, source)
      SELECT id, '${owner}', '${source}' FROM public.grains WHERE round_id = ${roundId}`);
  }
  return roundId;
}

// A finished round won by `account` (3.6 TON: 500 × 0.008 TON = 4 TON, minus 10 %).
async function winRound(account) {
  const roundId = await finishedRound({ owner: account });
  assert.equal((await settle(roundId)).status, 'paid');
  return roundId;
}

before(async () => {
  if (skip) return;
  db = await startDatabase();
  await db.migrate([stubFile, ...migrationFiles()]);
  // Throws in the tests below must not wait for the progressive cooldown.
  await db.exec(`CREATE OR REPLACE FUNCTION sand_private.throw_cooldown_ms(p_successes_last_minute integer) RETURNS integer
    LANGUAGE sql IMMUTABLE SET search_path = '' AS 'SELECT 0'`);
});

after(() => db?.stop());

// ---------------------------------------------------------------- payout

test('the throw that tips the round pays the winning grain\'s owner 90% of the pot, once; the game keeps 10%', { skip }, async () => {
  const a = await player();
  const b = await player();
  await credit(a.account, 'topup_ton', 1n * TON);
  assert.equal((await buy(a.user, 10)).error, undefined);
  // 499 grains of B already in the open round; A throws the 500th.
  const roundId = Number(await db.exec(`SELECT id FROM public.rounds WHERE status = 'open'`));
  await db.exec(`INSERT INTO public.grains (round_id, number, user_id, nickname, request_id)
    SELECT ${roundId}, n, '${b.user}', 'B', gen_random_uuid() FROM generate_series(1, 499) AS n;
    INSERT INTO sand_private.grain_owners (grain_id, account_id) SELECT id, '${b.account}' FROM public.grains WHERE round_id = ${roundId};
    UPDATE public.rounds SET grain_count = 499 WHERE id = ${roundId};`);
  const before = { a: await balance(a.account), b: await balance(b.account) };

  const requestId = randomUUID();
  const thrown = await throwGrain(a.user, requestId);
  assert.equal(thrown.error, undefined, JSON.stringify(thrown.error));
  assert.equal(thrown.data.round_closed, true);
  const winner = thrown.data.winner_grain;
  const owner = winner === 500 ? a : b;

  const payout = await payoutOf(roundId);
  assert.equal(payout.status, 'paid');
  assert.equal(payout.account_id, owner.account);
  assert.equal(BigInt(payout.pot_nanoton), 4n * TON);                 // 500 × 0.008 TON (020)
  assert.equal(BigInt(payout.winnings_nanoton), 3600000000n);         // 90 %
  assert.equal(BigInt(payout.commission_nanoton), 400000000n);        // 10 %, the game's
  assert.equal(payout.commission_percent, 10);
  assert.equal(await winningsRows(roundId), 1);
  assert.equal(await balance(owner.account) - (owner === a ? before.a : before.b), 3600000000n);

  // The same throw again (a retry), and settle_round called twice at once: nothing more.
  const replay = await throwGrain(a.user, requestId);
  assert.equal(replay.data.replayed, true);
  const twice = await Promise.all([1, 2].map(() => db.run(`BEGIN; SELECT sand_private.settle_round(${roundId}); SELECT pg_sleep(0.3); COMMIT;`)));
  assert.ok(twice.every((result) => result.ok), JSON.stringify(twice));
  assert.equal((await settle(roundId)).replayed, true);
  assert.equal(await winningsRows(roundId), 1);
  assert.equal(await balance(owner.account) - (owner === a ? before.a : before.b), 3600000000n);
  assert.equal(await db.exec(`SELECT count(*) FROM sand_private.round_payouts WHERE round_id = ${roundId}`), '1');

  // The next round is open with the commission of the moment.
  assert.equal(await db.exec(`SELECT commission_percent FROM public.rounds WHERE status = 'open'`), '10');
  assert.equal(await booksBroken(), 0);
  assert.equal(await ledgerConsistent(), 0);
});

test('the commission percent is a setting; a new round takes it, a running round keeps its own', { skip }, async () => {
  const w = await player();
  const openBefore = await db.exec(`SELECT id FROM public.rounds WHERE status = 'open'`);
  await db.exec('UPDATE sand_private.settings SET commission_percent = 25');
  try {
    assert.equal(await db.exec(`SELECT commission_percent FROM public.rounds WHERE id = ${openBefore}`), '10');
    const roundId = await finishedRound({ owner: w.account });
    const payout = await settle(roundId);
    assert.equal(payout.commission_percent, 25);
    assert.equal(BigInt(payout.winnings_nanoton), 3000000000n);
    assert.equal(BigInt(payout.commission_nanoton), 1000000000n);
    assert.equal(await balance(w.account), 3000000000n);
    // A typo (more than half) is refused by the table itself.
    const typo = await db.run('UPDATE sand_private.settings SET commission_percent = 90');
    assert.equal(typo.ok, false);
  } finally {
    await db.exec('UPDATE sand_private.settings SET commission_percent = 10');
  }
  assert.equal(await booksBroken(), 0);
});

test('a winning grain with no owner row is not guessed: the payout waits for a person', { skip }, async () => {
  const roundId = await finishedRound({ owner: null });
  const payout = await settle(roundId);
  assert.equal(payout.status, 'needs_review');
  assert.equal(payout.account_id, null);
  assert.match(payout.note, /no owner/);
  assert.equal(BigInt(payout.winnings_nanoton) + BigInt(payout.commission_nanoton), BigInt(payout.pot_nanoton));
  assert.equal(await winningsRows(roundId), 0);
  // Settling again changes nothing.
  assert.equal((await settle(roundId)).status, 'needs_review');

  // A round whose winning grain is missing altogether is a review too.
  const empty = await finishedRound({ grains: 0 });
  assert.match((await settle(empty)).note, /not found/);

  // The owner's list shows both; paying by hand credits once.
  const list = await overview();
  const reviewed = list.data.reviews.map((item) => item.round_id);
  assert.ok(reviewed.includes(roundId) && reviewed.includes(empty));
  assert.equal(list.data.reviews.find((item) => item.round_id === roundId).winnings_nanoton, '3600000000');

  const chosen = await player();
  const paid = JSON.parse(await db.exec(`SELECT sand_private.pay_round_manually(${roundId}, '${chosen.account}', 'checked by hand')`));
  assert.equal(paid.status, 'paid');
  assert.equal(await balance(chosen.account), 3600000000n);
  assert.equal((await db.run(`SELECT sand_private.pay_round_manually(${roundId}, '${chosen.account}')`)).ok, false);
  assert.equal(await winningsRows(roundId), 1);
  assert.ok(!(await overview()).data.reviews.some((item) => item.round_id === roundId));
  assert.equal(await booksBroken(), 0);
  assert.equal(await ledgerConsistent(), 0);
});

test('a winning grain whose owner 017 only guessed (backfill_017) is not paid automatically: it waits for a person', { skip }, async () => {
  const guessed = await player();
  const before = await balance(guessed.account);
  const roundId = await finishedRound({ owner: guessed.account, source: 'backfill_017' });
  const payout = await settle(roundId);
  assert.equal(payout.status, 'needs_review');
  assert.equal(payout.account_id, null);
  assert.equal(payout.paid_at, null);
  // The note names the guess and the guessed profile, for the person who decides.
  assert.match(payout.note, /only a guess \(backfill_017\)/);
  assert.ok(payout.note.includes(guessed.account), payout.note);
  assert.equal(await winningsRows(roundId), 0);
  assert.equal(await balance(guessed.account), before);
  // Settling again still pays nobody.
  assert.equal((await settle(roundId)).status, 'needs_review');
  assert.equal(await winningsRows(roundId), 0);

  // It is in the owner's review list; paying by hand (after checking) credits once.
  const review = (await overview()).data.reviews.find((item) => item.round_id === roundId);
  assert.ok(review, 'listed for review');
  assert.equal(review.winnings_nanoton, '3600000000');
  const paid = JSON.parse(await db.exec(`SELECT sand_private.pay_round_manually(${roundId}, '${guessed.account}', 'guess checked')`));
  assert.equal(paid.status, 'paid');
  assert.equal(await balance(guessed.account) - before, 3600000000n);
  assert.equal(await winningsRows(roundId), 1);

  // The same profile winning with a grain recorded by its own throw is paid at once.
  const exact = await finishedRound({ owner: guessed.account, source: 'throw' });
  assert.equal((await settle(exact)).status, 'paid');
  assert.equal(await balance(guessed.account) - before, 7200000000n);
  assert.equal(await booksBroken(), 0);
  assert.equal(await ledgerConsistent(), 0);
});

test('an open round cannot be settled', { skip }, async () => {
  const open = await db.exec(`SELECT id FROM public.rounds WHERE status = 'open'`);
  const result = await db.run(`SELECT sand_private.settle_round(${open})`);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, '22023');
});

// ----------------------------------------------------------- withdrawals

test('only winnings can be withdrawn; top-ups never', { skip }, async () => {
  const p = await player();
  await credit(p.account, 'topup_ton', 2n * TON);
  await credit(p.account, 'topup_stars', 1n * TON);
  assert.equal(await withdrawable(p.account), 0n);
  const refused = await withdraw(p.user, 500000000);
  assert.equal(refused.error.code, 'PT402');
  assert.equal(refused.error.hint, 'NOT_WITHDRAWABLE');
  assert.equal(JSON.parse(refused.error.detail).withdrawable_nanoton, '0');

  await winRound(p.account);
  assert.equal(await balance(p.account), 6600000000n);
  assert.equal(await withdrawable(p.account), 3600000000n);
  const state = (await listMine(p.user)).data;
  assert.equal(state.withdrawable_nanoton, '3600000000');
  assert.match(state.wallet, /^0:[0-9a-f]{64}$/);

  // More than the winnings (although the balance has it): refused, nothing taken.
  const tooMuch = await withdraw(p.user, 4000000000);
  assert.equal(tooMuch.error.hint, 'NOT_WITHDRAWABLE');
  assert.equal(JSON.parse(tooMuch.error.detail).withdrawable_nanoton, '3600000000');
  // Below the minimum (0.1 TON by default, or the Worker's).
  assert.equal((await withdraw(p.user, 50000000)).error.hint, 'AMOUNT_TOO_SMALL');
  assert.equal((await withdraw(p.user, 300000000, randomUUID(), { min: 400000000 })).error.hint, 'AMOUNT_TOO_SMALL');
  assert.equal((await withdraw(p.user, 0)).error.hint, 'AMOUNT_TOO_SMALL');
  assert.equal(await balance(p.account), 6600000000n);

  // All of the winnings: the balance keeps exactly the top-ups.
  const ok = await withdraw(p.user, 3600000000);
  assert.equal(ok.error, undefined, JSON.stringify(ok.error));
  assert.equal(ok.data.withdrawal.status, 'requested');
  assert.equal(ok.data.withdrawable_nanoton, '0');
  assert.equal(ok.data.ton_balance, '3000000000');
  assert.equal(await balance(p.account), 3n * TON);
  assert.equal((await withdraw(p.user, 100000000)).error.hint, 'NOT_WITHDRAWABLE');
  assert.equal(await ledgerConsistent(), 0);
});

test('winnings already spent on grains are not withdrawable (never more than the balance)', { skip }, async () => {
  const p = await player();
  await winRound(p.account);
  assert.equal((await buy(p.user, 300)).error, undefined); // 2.4 TON of the 3.6
  assert.equal(await withdrawable(p.account), 1200000000n);
  assert.equal((await withdraw(p.user, 1300000000)).error.hint, 'NOT_WITHDRAWABLE');
  assert.equal((await withdraw(p.user, 1200000000)).error, undefined);
  assert.equal(await balance(p.account), 0n);
});

test('two requests at once that together exceed the winnings: one passes, one is refused; a repeat is not taken twice', { skip }, async () => {
  const p = await player();
  await winRound(p.account);
  const results = await Promise.all([
    withdraw(p.user, 3000000000, randomUUID(), { after: 'SELECT pg_sleep(0.3);' }),
    withdraw(p.user, 3000000000, randomUUID(), { after: 'SELECT pg_sleep(0.3);' }),
  ]);
  assert.equal(results.filter((result) => result.error === undefined).length, 1, JSON.stringify(results));
  assert.equal(results.find((result) => result.error).error.hint, 'NOT_WITHDRAWABLE');
  assert.equal(await balance(p.account), 600000000n);
  assert.equal(await withdrawable(p.account), 600000000n);

  // The same request sent twice at once: one withdrawal, charged once.
  const requestId = randomUUID();
  const same = await Promise.all([
    withdraw(p.user, 500000000, requestId, { after: 'SELECT pg_sleep(0.3);' }),
    withdraw(p.user, 500000000, requestId, { after: 'SELECT pg_sleep(0.3);' }),
  ]);
  assert.ok(same.every((result) => result.error === undefined), JSON.stringify(same));
  assert.deepEqual(same.map((result) => result.data.replayed).sort(), [false, true]);
  assert.equal(await balance(p.account), 100000000n);
  assert.equal(await db.exec(`SELECT count(*) FROM sand_private.withdrawals WHERE id = '${requestId}'`), '1');

  // Another profile cannot reuse that request id.
  const other = await player();
  await winRound(other.account);
  assert.equal((await withdraw(other.user, 1000000000, requestId)).error.hint, 'REQUEST_ID_REUSED');
  assert.equal(await ledgerConsistent(), 0);
});

test('a profile without a TON wallet is asked to link one; a guest cannot withdraw', { skip }, async () => {
  const p = await player({ telegram: true });
  await winRound(p.account);
  const result = await withdraw(p.user, 1000000000);
  assert.equal(result.error.hint, 'WALLET_REQUIRED');
  assert.equal((await listMine(p.user)).data.wallet, null);
  assert.equal(await balance(p.account), 3600000000n);

  const guest = await newUser();
  assert.equal((await withdraw(guest, 1000000000)).error.hint, 'SIGN_IN_REQUIRED');
  assert.equal((await listMine(guest)).error.hint, 'SIGN_IN_REQUIRED');
});

test('the owner rejects (the TON comes back, once) or marks sent (with an optional tx hash)', { skip }, async () => {
  const p = await player();
  await winRound(p.account);
  const first = randomUUID();
  assert.equal((await withdraw(p.user, 2000000000, first)).error, undefined);
  assert.equal(await balance(p.account), 1600000000n);

  // Reject twice at once: the money comes back once.
  const rejected = await Promise.all([reject(first, { after: 'SELECT pg_sleep(0.3);' }), reject(first, { after: 'SELECT pg_sleep(0.3);' })]);
  assert.ok(rejected.every((result) => result.error === undefined), JSON.stringify(rejected));
  assert.deepEqual(rejected.map((result) => result.data.changed).sort(), [false, true]);
  assert.equal(await balance(p.account), 3600000000n);
  assert.equal(await withdrawable(p.account), 3600000000n);
  assert.equal(await db.exec(`SELECT count(*) FROM sand_private.ton_ledger WHERE entry_type = 'withdrawal_return' AND reference = 'withdrawal:${first}'`), '1');
  assert.equal((await markSent(first)).error.hint, 'WITHDRAWAL_DECIDED');

  const second = randomUUID();
  assert.equal((await withdraw(p.user, 3600000000, second)).error, undefined);
  assert.equal((await markSent(second, 'bad hash with spaces')).error.hint, 'INVALID_TX_HASH');
  const sent = await markSent(second, 'Ab12+/=_-cd');
  assert.equal(sent.error, undefined, JSON.stringify(sent.error));
  assert.equal(sent.data.status, 'sent');
  assert.equal(sent.data.tx_hash, 'Ab12+/=_-cd');
  assert.equal((await markSent(second)).data.changed, false);
  assert.equal((await reject(second)).error.hint, 'WITHDRAWAL_DECIDED');
  assert.equal(await balance(p.account), 0n);
  assert.equal(await withdrawable(p.account), 0n);
  assert.equal((await markSent(randomUUID())).error.hint, 'WITHDRAWAL_NOT_FOUND');

  // The player sees both, newest first; the owner sees nickname, wallet and when it was linked.
  const mine = (await listMine(p.user)).data.items;
  assert.deepEqual(mine.map((item) => [item.id, item.status]), [[second, 'sent'], [first, 'rejected']]);
  const row = (await overview()).data.withdrawals.find((item) => item.id === second);
  assert.equal(row.amount_nanoton, '3600000000');
  assert.match(row.destination, /^0:[0-9a-f]{64}$/);
  assert.ok(row.nickname && row.wallet_linked_at);
  assert.equal(await ledgerConsistent(), 0);
  assert.equal(await booksBroken(), 0);
});

// ------------------------------------------------------------ permissions

test('owner tools: only the Worker (gateway secret, no player JWT); players and anon get nothing', { skip }, async () => {
  const p = await player();
  await winRound(p.account);
  const id = randomUUID();
  assert.equal((await withdraw(p.user, 1000000000, id)).error, undefined);

  // A signed-in player, even holding the gateway secret, has no right to call them.
  for (const call of [`public.admin_overview(${q(SECRET)})`, `public.admin_mark_withdrawal_sent(${q(id)}, NULL, ${q(SECRET)})`,
    `public.admin_reject_withdrawal(${q(id)}, ${q(SECRET)})`]) {
    const result = await db.as(p.user, call);
    assert.equal(result.error?.code, '42501', call);
  }
  // Without the secret (anyone with the public key): refused.
  for (const secret of ['wrong', null]) {
    for (const call of [`public.admin_overview(${q(secret)})`, `public.admin_mark_withdrawal_sent(${q(id)}, NULL, ${q(secret)})`,
      `public.admin_reject_withdrawal(${q(id)}, ${q(secret)})`]) {
      assert.equal((await db.as(null, call)).error?.code, '42501', call);
    }
  }
  // Player RPCs: not for anon, and never without the secret.
  assert.equal((await db.as(null, `public.get_withdrawals(${q(SECRET)})`)).error?.code, '42501');
  assert.equal((await db.as(null, `public.request_withdrawal(${q(randomUUID())}, 1000000000, ${q(SECRET)})`)).error?.code, '42501');
  assert.equal((await db.as(p.user, `public.get_withdrawals('wrong')`)).error?.code, '42501');
  assert.equal((await db.as(p.user, `public.request_withdrawal(${q(randomUUID())}, 1000000000, 'wrong')`)).error?.code, '42501');
  // The private tables and helpers stay closed.
  for (const user of [null, p.user]) {
    for (const sql of ['(SELECT count(*) FROM sand_private.withdrawals)', '(SELECT count(*) FROM sand_private.round_payouts)',
      'sand_private.settle_round(1)', 'sand_private.withdrawable(gen_random_uuid())']) {
      assert.equal((await db.as(user, sql)).error?.code, '42501', sql);
    }
  }
  assert.equal(await db.exec(`SELECT count(*) FROM pg_publication_tables WHERE tablename IN ('withdrawals', 'round_payouts')`), '0');
  // The status of that request is untouched.
  assert.equal(await db.exec(`SELECT status FROM sand_private.withdrawals WHERE id = '${id}'`), 'requested');
});

test('the round snapshot carries each round\'s commission percent', { skip }, async () => {
  const p = await player();
  const snapshot = await db.as(p.user, 'public.get_round_snapshot(NULL)');
  assert.equal(snapshot.data.active.commission_percent, 10);
  assert.equal(snapshot.data.round.commission_percent, 10);
});

// ------------------------------------------------------- 020: the price 0.008

test('020: the price becomes 0.008 TON; an open round with grains keeps its own, an empty one and every new one take 0.008', { skip }, async () => {
  // A database as it is in production before 020 (011–019 applied), with grains in the open round.
  const old = await startDatabase();
  try {
    await old.migrate([stubFile, ...migrationFiles(19)]);
    const user = randomUUID();
    await old.exec(`INSERT INTO auth.users (id) VALUES ('${user}')`);
    assert.equal((await old.as(user, `public.link_wallet(${q(`0:${'d0'.repeat(32)}`)}, false, ${q(SECRET)})`)).error, undefined);
    const account = await old.exec(`SELECT account_id FROM sand_private.account_sessions WHERE user_id = '${user}'`);
    await old.exec(`SELECT sand_private.ledger_credit('${account}', 'topup_ton', 1000000000, 'topup_ton:${randomUUID()}')`);
    assert.equal((await old.as(user, `public.buy_grains(${q(randomUUID())}, 10, ${q(SECRET)})`)).data.cost_nanoton, '100000000');
    const thrown = await old.as(user, `public.throw_grain(${q(randomUUID())}, ${q(SECRET)})`);
    assert.equal(thrown.error, undefined, JSON.stringify(thrown.error));
    const open = thrown.data.round_id;

    await old.migrate(migrationFiles().filter((file) => Number(file.match(/(\d{3})_[^/]*$/)[1]) >= 20));
    assert.equal(await old.exec('SELECT grain_price_nanoton FROM sand_private.settings'), '8000000');
    // The running round keeps 0.01 to its end (its pot already counts grains at 0.01).
    assert.equal(await old.exec(`SELECT grain_price_nanoton FROM public.rounds WHERE id = ${open}`), '10000000');
    // Buying is 0.008 a grain from now on.
    const bought = (await old.as(user, `public.buy_grains(${q(randomUUID())}, 10, ${q(SECRET)})`)).data;
    assert.equal(bought.cost_nanoton, '80000000');
    assert.equal(bought.grain_price_nanoton, '8000000');
    // The next round: 0.008, so its pot is 500 × 0.008 = 4 TON.
    assert.equal(await old.exec(`BEGIN; UPDATE public.rounds SET status = 'tipped', winner_grain = 1, ended_at = now() WHERE id = ${open};
      INSERT INTO public.rounds DEFAULT VALUES RETURNING grain_price_nanoton; ROLLBACK;`), '8000000');
  } finally {
    old.stop();
  }

  // An open round nobody has thrown into yet is moved to 0.008 as well.
  const fresh = await startDatabase();
  try {
    await fresh.migrate([stubFile, ...migrationFiles(19)]);
    const before = await fresh.exec(`SELECT id || ':' || grain_price_nanoton FROM public.rounds WHERE status = 'open'`);
    await fresh.migrate(migrationFiles().filter((file) => Number(file.match(/(\d{3})_[^/]*$/)[1]) >= 20));
    const after = await fresh.exec(`SELECT id || ':' || grain_price_nanoton FROM public.rounds WHERE status = 'open'`);
    assert.ok(before, 'an open round exists before 020');
    assert.equal(before.split(':')[1], '10000000');
    assert.equal(after, `${before.split(':')[0]}:8000000`);
    // Applying 020 again changes nothing more.
    await fresh.migrate(migrationFiles().filter((file) => Number(file.match(/(\d{3})_[^/]*$/)[1]) >= 20));
    assert.equal(await fresh.exec('SELECT grain_price_nanoton FROM sand_private.settings'), '8000000');
  } finally {
    fresh.stop();
  }
});
