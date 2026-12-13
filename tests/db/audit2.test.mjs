// Night audit 2 (15.10) as regression tests, on a throwaway local Postgres
// (pg.mjs: Unix socket only, temporary directory, removed at the end).
// Each "H1 …", "M2 …", "L6 …" test was a failing FINDING of the audit and now
// checks the fix (migrations 017 and 018); "HOLDS …" tests check defences
// that already held. Skipped when no Postgres is installed.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SECRET, findPostgres, migrationFiles, startDatabase, stubFile } from './pg.mjs';

const skip = findPostgres() ? false : 'no local Postgres (set PG_BIN to its bin directory)';
const q = (value) => (value === null ? 'NULL' : `'${String(value).replace(/'/g, "''")}'`);
let db;
let walletN = 0;
const nextWallet = () => `0:${(++walletN).toString(16).padStart(64, 'a')}`;
const loginHash = () => randomUUID().replace(/-/g, '').repeat(2);

const newUser = async () => {
  const id = randomUUID();
  await db.exec(`INSERT INTO auth.users (id) VALUES ('${id}')`);
  return id;
};
const linkWallet = (user, wallet, link = false) => db.as(user, `public.link_wallet(${q(wallet)}, ${link}, ${q(SECRET)})`);
const profile = (user) => db.as(user, `public.get_profile(${q(SECRET)})`);
const googleProfile = (user) => db.as(user, `public.get_profile(${q(SECRET)}, true)`);
const telegram = (user, id, link = false, hash = loginHash(), label = `@user${id}`) => db.as(user,
  `public.sign_in_telegram(${q(id)}, ${q(label)}, ${link}, ${q(hash)}, ${q(SECRET)})`);
const buy = (user, requestId, grains) => db.as(user, `public.buy_grains(${q(requestId)}, ${grains}, ${q(SECRET)})`);
const topup = (user, amount, paymentId = randomUUID()) => db.as(user,
  `public.create_topup(${q(paymentId)}, 'ton', ${amount}, NULL, ${q(SECRET)})`).then((r) => ({ ...r, paymentId }));
// opts.min: the Worker's minimum, p_min_nanoton (named: since 026 the 4th parameter is the USDT one).
const confirm = (transfers, opts = {}) => db.as(null,
  `public.confirm_ton_transfers(${q(JSON.stringify(transfers))}::jsonb, NULL, ${q(SECRET)}${opts.min ? `, p_min_nanoton => ${opts.min}` : ''})`, opts);
const starsTopup = (user, stars, credit, paymentId = randomUUID()) => db.as(user,
  `public.create_topup(${q(paymentId)}, 'stars', ${stars}, ${credit}, ${q(SECRET)})`).then((r) => ({ ...r, paymentId }));
const starsCheck = (id, stars) => db.as(null, `public.check_stars_payment(${q(id)}, ${stars}, ${q(SECRET)})`);
const starsPaid = (paymentId, charge, stars, opts) => db.as(null,
  `public.confirm_stars_payment(${q(paymentId)}, ${q(charge)}, ${stars}, ${q(SECRET)})`, opts);
const balanceOf = async (user) => (await db.as(user, 'public.get_my_balances()')).data;
const throwGrain = (user, requestId = randomUUID()) => db.as(user, `public.throw_grain(${q(requestId)}, ${q(SECRET)})`);
const unlink = (user, provider) => db.as(user, `public.unlink_identity(${q(provider)}, ${q(SECRET)})`);
const signOutOthers = (user) => db.as(user, `public.sign_out_other_sessions(${q(SECRET)})`);
const accountOf = async (user) => db.exec(`SELECT COALESCE(account_id::text, '') FROM sand_private.account_sessions WHERE user_id = '${user}'`);
// Pretends this session signed in `minutes` ago (the link window is 10 minutes).
const age = (user, minutes) => db.exec(`UPDATE sand_private.account_sessions SET linked_at = now() - interval '${minutes} minutes' WHERE user_id = '${user}'`);
// The books balance per currency (026): each balance is the sum of the ledger rows of its currency.
const ledgerConsistent = async () => db.exec(`
  SELECT count(*) FROM (
    SELECT a.id FROM sand_private.accounts a LEFT JOIN sand_private.ton_ledger l ON l.account_id = a.id
    GROUP BY a.id, a.ton_balance, a.usdt_balance
    HAVING a.ton_balance <> COALESCE(sum(l.amount) FILTER (WHERE l.currency = 'TON'), 0)
        OR a.usdt_balance <> COALESCE(sum(l.amount) FILTER (WHERE l.currency = 'USDT'), 0)
  ) broken`);

// Since 027 a top-up transfer is credited only from the database's minimum (settings.topup_min_nanoton,
// 0.5 TON) up, whatever the Worker passes: every fund() below is at least that.
async function fund(user, nanoton) {
  const { paymentId, error } = await topup(user, 500000000);
  assert.equal(error, undefined);
  const { data } = await confirm([{ payment_id: paymentId, tx_hash: `tx-${randomUUID()}`, value: String(nanoton) }], { min: 1 });
  assert.equal(data.applied, 1);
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

// ---------------------------------------------------------------- money

test('H1: a thrown grain keeps the profile that paid for it — after another sign-in and after logout', { skip }, async () => {
  const session = await newUser();
  await linkWallet(session, nextWallet());
  const payer = await accountOf(session);
  await fund(session, 500000000n);
  assert.equal((await buy(session, randomUUID(), 10)).error, undefined);
  const thrown = await throwGrain(session);
  assert.equal(thrown.error, undefined, JSON.stringify(thrown.error));
  const owner = () => db.exec(`SELECT COALESCE((SELECT o.account_id::text || '/' || o.source FROM sand_private.grain_owners o
    JOIN public.grains g ON g.id = o.grain_id WHERE g.round_id = ${thrown.data.round_id} AND g.number = ${thrown.data.grain_number}), 'NOBODY')`);
  assert.equal(await owner(), `${payer}/throw`);

  // Same session signs in to another profile, then leaves it.
  await linkWallet(session, nextWallet());
  assert.notEqual(await accountOf(session), payer);
  assert.equal(await owner(), `${payer}/throw`);
  await db.as(session, `public.sign_out_profile(${q(SECRET)})`);
  assert.equal(await owner(), `${payer}/throw`);

  // A replayed throw records nothing twice; every grain thrown has exactly one owner.
  const requestId = randomUUID();
  await linkWallet(session, nextWallet());
  await fund(session, 500000000n);
  assert.equal((await buy(session, randomUUID(), 2)).error, undefined);
  const first = await throwGrain(session, requestId);
  const again = await throwGrain(session, requestId);
  assert.equal(again.data.replayed, true);
  assert.equal(again.data.grain_number, first.data.grain_number);
  assert.equal(await db.exec(`SELECT count(*) FROM public.grains g LEFT JOIN sand_private.grain_owners o ON o.grain_id = g.id WHERE o.grain_id IS NULL`), '0');
});

test('H1: the owners table is private — not in Realtime, not readable by anon/authenticated', { skip }, async () => {
  assert.equal(await db.exec("SELECT count(*) FROM pg_publication_tables WHERE tablename = 'grain_owners'"), '0');
  for (const role of ['anon', 'authenticated']) {
    assert.equal(await db.exec(`SELECT has_table_privilege('${role}', 'sand_private.grain_owners', 'SELECT')`), 'f');
  }
  const user = await newUser();
  assert.ok((await db.as(user, '(SELECT count(*) FROM sand_private.grain_owners)')).error);
  assert.ok((await db.as(null, '(SELECT count(*) FROM sand_private.grain_owners)')).error);
});

test('M1: a Stars invoice is good for an hour — an older one is refused at pre-checkout; one already paid is still credited', { skip }, async () => {
  const user = await newUser();
  await linkWallet(user, nextWallet());
  const { paymentId, error } = await starsTopup(user, 125, 1000000000); // 0.008 TON a star (027)
  assert.equal(error, undefined);
  assert.deepEqual((await starsCheck(paymentId, 125)).data, { ok: true });
  await db.exec(`UPDATE sand_private.payments SET created_at = now() - interval '61 minutes' WHERE id = '${paymentId}'`);
  assert.deepEqual((await starsCheck(paymentId, 125)).data, { ok: false });
  await db.exec(`UPDATE sand_private.payments SET created_at = now() - interval '30 days' WHERE id = '${paymentId}'`);
  assert.deepEqual((await starsCheck(paymentId, 125)).data, { ok: false });
  // Telegram already took the stars (it asked before the hour ran out): they are credited.
  assert.deepEqual((await starsPaid(paymentId, `charge-${paymentId}`, 125)).data, { found: true, applied: true });
  assert.equal((await balanceOf(user)).ton_balance, '1000000000');
});

test('L1: a transfer below the 0.5 TON minimum waits for a person instead of being credited', { skip }, async () => {
  const user = await newUser();
  await linkWallet(user, nextWallet());
  const { paymentId } = await topup(user, 500000000);
  const result = await confirm([{ payment_id: paymentId, tx_hash: `dust-${paymentId}`, value: '1', lt: '1' }]);
  assert.equal(result.data.applied, 0);
  assert.equal((await balanceOf(user)).ton_balance, '0');
  assert.equal(await db.exec(`SELECT status FROM sand_private.ton_transfers WHERE tx_hash = 'dust-${paymentId}'`), 'ignored');
  // Since 027 the database's minimum (settings.topup_min_nanoton, 0.5 TON) is the floor: a Worker
  // passing a lower one does not lower it, a higher one raises it; exactly the minimum is credited.
  const { paymentId: second } = await topup(user, 500000000);
  assert.equal((await confirm([{ payment_id: second, tx_hash: `low-${second}`, value: '200000000' }], { min: 200000000 })).data.applied, 0);
  assert.equal(await db.exec(`SELECT status || ' ' || note FROM sand_private.ton_transfers WHERE tx_hash = 'low-${second}'`), 'ignored below minimum 500000000 nanoTON (200000000)');
  assert.equal((await confirm([{ payment_id: second, tx_hash: `high-${second}`, value: '500000000' }], { min: 600000000 })).data.applied, 0);
  assert.equal((await balanceOf(user)).ton_balance, '0');
  assert.equal((await confirm([{ payment_id: second, tx_hash: `min-${second}`, value: '500000000' }], { min: 1 })).data.applied, 1);
  assert.equal((await balanceOf(user)).ton_balance, '500000000');
});

test('M2: one grain price, in the database — buying charges it, the pot counts it, new rounds take a changed one', { skip }, async () => {
  const user = await newUser();
  await linkWallet(user, nextWallet());
  await fund(user, 500000000n);
  const bought = await buy(user, randomUUID(), 10);
  // 0.008 TON (020, again in 027); 026 renamed the «_nanoton» fields and added the currency.
  assert.equal(bought.data.grain_price, '8000000');
  assert.equal(bought.data.currency, 'TON');
  const thrown = await throwGrain(user);
  assert.equal(thrown.data.currency, 'TON');
  const paidPerGrain = BigInt(bought.data.cost) / 10n;
  const potPerGrain = BigInt(thrown.data.pot) / BigInt(thrown.data.grain_number);
  assert.equal(potPerGrain, paidPerGrain);

  // A Worker cannot pass a price any more (the old 4-argument call is gone).
  assert.ok((await db.as(user, `public.buy_grains(${q(randomUUID())}, 10, 1000000, ${q(SECRET)})`)).error);
  assert.equal(await db.exec('SELECT grain_price_nanoton FROM sand_private.settings'), '8000000');

  // The owner changes the price: the running round keeps its own, the next one takes the new.
  const open = await db.exec("SELECT id FROM public.rounds WHERE status = 'open'");
  await db.exec('UPDATE sand_private.settings SET grain_price_nanoton = 20000000');
  try {
    assert.equal((await buy(user, randomUUID(), 1)).data.cost, '20000000');
    assert.equal(await db.exec(`SELECT grain_price FROM public.rounds WHERE id = ${open}`), '8000000');
    assert.equal(await db.exec(`BEGIN; UPDATE public.rounds SET status = 'tipped', winner_grain = 1, grain_count = GREATEST(grain_count, 1), ended_at = now() WHERE id = ${open};
      INSERT INTO public.rounds DEFAULT VALUES RETURNING currency || ' ' || grain_price; ROLLBACK;`), 'TON 20000000');
  } finally {
    await db.exec('UPDATE sand_private.settings SET grain_price_nanoton = 8000000');
  }
  assert.equal((await db.run('UPDATE sand_private.settings SET grain_price_nanoton = 0;')).ok, false);
});

test('L4: the database refuses a Stars rate above 0.1 TON per star', { skip }, async () => {
  const user = await newUser();
  await linkWallet(user, nextWallet());
  // Since 027 the rate is the database's (settings.star_price_nanoton, 0.008 TON): the Worker's credit
  // must equal stars × that, so neither a typo (4 TON a star = 500 TON) nor the old 0.1 cap passes.
  assert.equal((await starsTopup(user, 125, 500000000000)).error?.hint, 'INVALID_AMOUNT');
  assert.equal((await starsTopup(user, 125, 12500000000)).error?.hint, 'INVALID_AMOUNT');
  assert.equal((await starsTopup(user, 125, 1000000001)).error?.hint, 'INVALID_AMOUNT');
  assert.equal((await starsTopup(user, 125, 1000000000)).error, undefined);
  // And the setting itself cannot go above 0.1 TON per star.
  assert.equal((await db.run('UPDATE sand_private.settings SET star_price_nanoton = 100000001;')).ok, false);
  assert.equal(await db.exec('SELECT star_price_nanoton FROM sand_private.settings'), '8000000');
});

test('L7: a session hopping between profiles gets at most 20 unpaid top-ups an hour in all', { skip }, async () => {
  const session = await newUser();
  let refused = null;
  for (let n = 0; n < 4 && !refused; n++) {
    await linkWallet(session, nextWallet()); // a fresh, free profile each time
    for (let k = 0; k < 7 && !refused; k++) {
      const result = await topup(session, 500000000);
      if (result.error) refused = { n, k, hint: result.error.hint };
    }
  }
  assert.equal(refused?.hint, 'TOO_MANY_PAYMENTS');
  assert.equal(await db.exec(`SELECT count(*) FROM sand_private.payments WHERE user_id = '${session}' AND status = 'created'`), '20');
  // An hour later the old unpaid ones no longer count.
  await db.exec(`UPDATE sand_private.payments SET created_at = now() - interval '61 minutes' WHERE user_id = '${session}'`);
  assert.equal((await topup(session, 500000000)).error, undefined);
});

test('L6: an old unpaid "grains" payment without a profile is parked for a person, not reported as credited', { skip }, async () => {
  const session = await newUser();
  const paymentId = randomUUID();
  await db.exec(`INSERT INTO sand_private.payments (id, user_id, provider, currency, amount, grains, kind)
    VALUES ('${paymentId}', '${session}', 'ton', 'TON', 250000000, 10, 'grains')`);
  const result = await confirm([{ payment_id: paymentId, tx_hash: `old-${paymentId}`, value: '250000000', lt: '9' }]);
  assert.equal(result.data.applied, 0);
  assert.equal(await db.exec(`SELECT status FROM sand_private.ton_transfers WHERE tx_hash = 'old-${paymentId}'`), 'ignored');
  assert.equal(await db.exec(`SELECT status FROM sand_private.payments WHERE id = '${paymentId}'`), 'created');
});

test('HOLDS: request id reused by another profile is refused, nothing charged', { skip }, async () => {
  const a = await newUser();
  const b = await newUser();
  await linkWallet(a, nextWallet());
  await linkWallet(b, nextWallet());
  await fund(a, 500000000n);
  await fund(b, 500000000n);
  const rid = randomUUID();
  assert.equal((await buy(a, rid, 10)).error, undefined);
  assert.equal((await buy(b, rid, 10)).error?.hint, 'REQUEST_ID_REUSED');
  assert.equal((await balanceOf(b)).ton_balance, '500000000');
  assert.equal((await balanceOf(b)).grain_balance, 0);
});

test('HOLDS: two different Stars charges for one payment at the same moment credit once', { skip }, async () => {
  const user = await newUser();
  await linkWallet(user, nextWallet());
  const { paymentId, error } = await starsTopup(user, 250, 2000000000);
  assert.equal(error, undefined);
  const results = await Promise.all([
    starsPaid(paymentId, 'charge-A', 250, { after: 'SELECT pg_sleep(0.3);' }),
    starsPaid(paymentId, 'charge-B', 250, { after: 'SELECT pg_sleep(0.3);' }),
  ]);
  assert.deepEqual(results.map((r) => r.data.applied).sort(), [false, true]);
  assert.equal((await balanceOf(user)).ton_balance, '2000000000');
});

test('HOLDS: one TON transaction hash naming two payments (two scans racing) is credited once', { skip }, async () => {
  const a = await newUser();
  const b = await newUser();
  await linkWallet(a, nextWallet());
  await linkWallet(b, nextWallet());
  const pa = (await topup(a, 500000000)).paymentId;
  const pb = (await topup(b, 500000000)).paymentId;
  await Promise.all([
    confirm([{ payment_id: pa, tx_hash: 'same-hash', value: '500000000', lt: '5' }], { after: 'SELECT pg_sleep(0.3);' }),
    confirm([{ payment_id: pb, tx_hash: 'same-hash', value: '500000000', lt: '5' }], { after: 'SELECT pg_sleep(0.3);' }),
  ]);
  const total = BigInt((await balanceOf(a)).ton_balance) + BigInt((await balanceOf(b)).ton_balance);
  assert.equal(total, 500000000n);
});

test('HOLDS: a huge transfer cannot overflow a balance; the second one is parked as failed', { skip }, async () => {
  const user = await newUser();
  await linkWallet(user, nextWallet());
  const { paymentId } = await topup(user, 500000000);
  const result = await confirm([
    { payment_id: paymentId, tx_hash: 'huge-1', value: '9000000000000000000', lt: '1' },
    { payment_id: paymentId, tx_hash: 'huge-2', value: '9000000000000000000', lt: '2' },
  ]);
  // The rest of the 026/027 scan report: nothing else happened in this batch.
  assert.deepEqual(result.data, { applied: 1, failed: 1, by_sender: 0, rate_refused: false, ton_usd_rate: null,
    foreign_jettons: 0, withdrawals_sent: 0, refunded: 0, swapped: 0, unsettled: [] });
  assert.equal((await balanceOf(user)).ton_balance, '9000000000000000000');
  assert.equal(await ledgerConsistent(), '0');
  for (const bad of ['-1', '0', '1.5']) {
    const p = (await topup(user, 500000000)).paymentId;
    await confirm([{ payment_id: p, tx_hash: `bad-${bad}`, value: bad, lt: '3' }]);
  }
  assert.equal((await balanceOf(user)).ton_balance, '9000000000000000000');
});

test('HOLDS: crediting a ledger entry directly or spending below zero is impossible for players', { skip }, async () => {
  const user = await newUser();
  await linkWallet(user, nextWallet());
  for (const call of [
    `sand_private.ledger_credit('${randomUUID()}', 'adjustment', 1, 'x')`,
    `public.confirm_ton_transfers('[]', NULL, ${q(SECRET)})`,
    `public.confirm_stars_payment('${randomUUID()}', 'c', 1, ${q(SECRET)})`,
    `public.check_stars_payment('${randomUUID()}', 1, ${q(SECRET)})`,
    `public.get_ton_scan_state(${q(SECRET)})`,
    'sand_private.grain_price()',
  ]) {
    assert.ok((await db.as(user, call)).error, `authenticated could run ${call}`);
  }
  assert.equal((await buy(user, randomUUID(), -10)).error?.hint, 'INVALID_GRAINS');
});

// ---------------------------------------------------------------- identity

test('HOLDS: linking a wallet / Telegram that already has its own profile is refused (no merge, no takeover)', { skip }, async () => {
  const victim = await newUser();
  const victimWallet = nextWallet();
  await linkWallet(victim, victimWallet);
  await fund(victim, 500000000n);
  await telegram(victim, '424242', true);
  const attacker = await newUser();
  await linkWallet(attacker, nextWallet());
  assert.equal((await linkWallet(attacker, victimWallet, true)).error?.hint, 'IDENTITY_TAKEN');
  assert.equal((await telegram(attacker, '424242', true)).error?.hint, 'IDENTITY_TAKEN');
  assert.equal((await balanceOf(attacker)).ton_balance, '0');
});

test('L2: «Выйти из профиля» ends a Google session on the server — only the page coming back from Google signs it in', { skip }, async () => {
  const g = await newUser();
  await db.exec(`INSERT INTO auth.identities (user_id, provider, provider_id, identity_data) VALUES ('${g}', 'google', 'g-logout', '{}')`);
  assert.equal((await googleProfile(g)).data.signed_in, true);
  await db.as(g, `public.sign_out_profile(${q(SECRET)})`);
  assert.equal((await profile(g)).data.signed_in, false);
  // Nor does a purchase or a throw sign it back in through the back door.
  assert.equal((await buy(g, randomUUID(), 1)).error?.hint, 'SIGN_IN_REQUIRED');
  assert.equal((await balanceOf(g)).signed_in, false);
  assert.equal((await profile(g)).data.signed_in, false);
});

test('H2: a stranger who got in with a phished wallet cannot add his own key later, and the owner can throw him out', { skip }, async () => {
  const victim = await newUser();
  const victimWallet = nextWallet();
  await linkWallet(victim, victimWallet);
  await fund(victim, 1000000000n);
  const victimAccount = await accountOf(victim);
  await age(victim, 60);

  // The owner's own session, an hour after signing in, cannot link a new method either.
  assert.equal((await telegram(victim, '700000001', true)).error?.hint, 'REAUTH_REQUIRED');
  const fresh = (await profile(victim)).data;
  assert.equal(fresh.via, 'ton');
  assert.equal(fresh.link_window_ms, 0);

  // The stranger's session presents a ton_proof the victim's wallet signed on a fake page.
  const attacker = await newUser();
  assert.equal((await linkWallet(attacker, victimWallet)).data.returning, true);
  assert.ok((await profile(attacker)).data.link_window_ms > 9 * 60 * 1000);
  // 11 minutes later his session can no longer attach a key of his own — neither by "link"
  // nor by a sign-in with a method the profile does not have yet.
  await age(attacker, 11);
  assert.equal((await telegram(attacker, '777000777', true)).error?.hint, 'REAUTH_REQUIRED');
  assert.equal((await telegram(attacker, '777000777')).error?.hint, 'REAUTH_REQUIRED');
  assert.equal(await db.exec("SELECT count(*) FROM sand_private.account_identities WHERE provider = 'telegram' AND subject = '777000777'"), '0');
  // Within the first 10 minutes he could (that is how strong a wallet sign-in is): the owner's tools below.
  await age(attacker, 1);
  assert.equal((await telegram(attacker, '777000777', true)).error, undefined);

  // The stranger cannot remove the owner's wallet: not the method he came in with, nor an older one.
  assert.equal((await unlink(attacker, 'ton')).error?.hint, 'OWN_SIGN_IN_METHOD');
  const viaTelegram = await newUser();
  await telegram(viaTelegram, '777000777');
  assert.equal(await accountOf(viaTelegram), victimAccount);
  assert.equal((await unlink(viaTelegram, 'ton')).error?.hint, 'OLDER_SIGN_IN_METHOD');

  // The owner signs in again with his wallet: removes the stranger's Telegram (which also throws out
  // the sessions that came in with it) and signs out every other session.
  await linkWallet(victim, victimWallet);
  const unlinked = await unlink(victim, 'telegram');
  assert.equal(unlinked.error, undefined, JSON.stringify(unlinked.error));
  assert.deepEqual(unlinked.data.identities.map((identity) => identity.provider), ['ton']);
  assert.equal(unlinked.data.signed_out, 1);
  assert.equal(await accountOf(viaTelegram), '');
  const out = await signOutOthers(victim);
  assert.equal(out.data.signed_out, 1);
  assert.equal(await accountOf(attacker), '');
  assert.equal(await accountOf(victim), victimAccount);
  assert.equal(await db.exec(`SELECT count(*) FROM sand_private.account_sessions WHERE account_id = '${victimAccount}'`), '1');

  // The last method always stays; an unknown one is reported.
  assert.equal((await unlink(victim, 'ton')).error?.hint, 'LAST_SIGN_IN_METHOD');
  assert.equal((await unlink(victim, 'google')).error?.hint, 'NOT_LINKED');
  assert.equal((await unlink(await newUser(), 'ton')).error?.hint, 'SIGN_IN_REQUIRED');
  for (const call of [`public.unlink_identity('ton', 'wrong')`, `public.sign_out_other_sessions('wrong')`]) {
    assert.equal((await db.as(victim, call)).error?.code, '42501', call);
  }
});

test('H2: unlinking keeps at least one method; a method linked after mine can go, from a fresh or an old session', { skip }, async () => {
  const phone = await newUser();
  await telegram(phone, '700000100');
  assert.equal((await unlink(phone, 'telegram')).error?.hint, 'LAST_SIGN_IN_METHOD');
  assert.equal((await linkWallet(phone, nextWallet(), true)).error, undefined);
  await age(phone, 120);
  const result = await unlink(phone, 'ton');
  assert.equal(result.error, undefined);
  assert.deepEqual(result.data.identities.map((identity) => identity.provider), ['telegram']);
});

test('H2: linking Google after the 10 minutes is refused with a reason; inside them it is registered', { skip }, async () => {
  const w = await newUser();
  await linkWallet(w, nextWallet());
  await db.exec(`INSERT INTO auth.identities (user_id, provider, provider_id, identity_data) VALUES ('${w}', 'google', 'g-late', '{"email": "late@example.com"}')`);
  await age(w, 11);
  const late = await googleProfile(w);
  assert.equal(late.data.link_error, 'REAUTH_REQUIRED');
  assert.deepEqual(late.data.identities.map((identity) => identity.provider), ['ton']);
  await age(w, 1);
  const inTime = await googleProfile(w);
  assert.equal(inTime.data.link_error, undefined);
  assert.deepEqual(inTime.data.identities, [{ provider: 'google', label: 'l***@example.com' }, { provider: 'ton', label: null }]);
});

test('L9: Telegram login data signs in once', { skip }, async () => {
  const hash = loginHash();
  const first = await newUser();
  assert.equal((await telegram(first, '700000200', false, hash)).error, undefined);
  const replay = await newUser();
  assert.equal((await telegram(replay, '700000200', false, hash)).error?.hint, 'TELEGRAM_LOGIN_REUSED');
  assert.equal(await accountOf(replay), '');
  assert.equal((await telegram(replay, '700000200', false, 'not-a-hash')).error?.hint, 'INVALID_TELEGRAM_LOGIN');
  // Old hashes are forgotten after an hour (the Worker refuses data older than 10 minutes anyway).
  await db.exec(`UPDATE sand_private.telegram_login_hashes SET used_at = now() - interval '2 hours' WHERE hash = '${hash}'`);
  await telegram(await newUser(), '700000201');
  assert.equal(await db.exec(`SELECT count(*) FROM sand_private.telegram_login_hashes WHERE hash = '${hash}'`), '0');
  assert.ok((await db.as(first, '(SELECT count(*) FROM sand_private.telegram_login_hashes)')).error);
});

// ---------------------------------------------------------------- nickname

test('M3: the database refuses invisible, direction-changing and control characters in a nickname', { skip }, async () => {
  const user = await newUser();
  await linkWallet(user, nextWallet());
  const cases = ['Вася‮укпуп', 'В​а​с​я', 'Вася Пупкин', 'Вася\u0085Пупкин', 'ㅤㅤ', 'aﾠb',
    'ᅟᅠx', 'x­y', 'a⁦b', 'a﻿b', 'a؜b', 'a‎b'];
  const accepted = [];
  for (const nick of cases) {
    if (!(await db.as(user, `public.set_nickname(${q(nick)}, ${q(SECRET)})`)).error) accepted.push(JSON.stringify(nick));
  }
  assert.deepEqual(accepted, []);
  assert.equal((await db.as(user, `public.set_nickname('Вася Пупкин', ${q(SECRET)})`)).data.nickname, 'Вася Пупкин');
});

test('M3 + M4: a Google or Telegram name never becomes a nickname — the feed shows «Игрок-XXXX»', { skip }, async () => {
  const names = ['Вася‮укпуп', 'Иван Петров', 'ㅤㅤ'];
  const users = [];
  for (const [n, fullName] of names.entries()) {
    const g = await newUser();
    await db.exec(`INSERT INTO auth.identities (user_id, provider, provider_id, identity_data)
      VALUES ('${g}', 'google', 'g-name-${n}', ${q(JSON.stringify({ full_name: fullName, email: 'ivan.petrov.1990@gmail.com' }))}::jsonb)`);
    const signedIn = await googleProfile(g);
    assert.match(signedIn.data.nickname, /^Игрок-[0-9A-F]{4}$/);
    assert.deepEqual(signedIn.data.identities, [{ provider: 'google', label: 'i***@gmail.com' }]);
    users.push(g);
  }
  const tg = await newUser();
  // worker/telegram.js passes no nickname any more; the label (@username) is shown only to the owner.
  const fromTelegram = await telegram(tg, '5550001', false, loginHash(), '@ivan_petrov_1990');
  assert.match(fromTelegram.data.nickname, /^Игрок-[0-9A-F]{4}$/);
  users.push(tg);
  for (const user of users) {
    await fund(user, 500000000n);
    assert.equal((await buy(user, randomUUID(), 1)).error, undefined);
    assert.equal((await throwGrain(user)).error, undefined);
  }
  const viewer = await newUser();
  const feed = (await db.as(viewer, 'public.get_round_snapshot(NULL, 50)')).data.grains.map((grain) => grain.nickname);
  assert.equal(feed.some((nick) => /Иван|ivan|‮|ㅤ/.test(nick)), false, JSON.stringify(feed));
});

test('M4 + L8: 017 renames profiles whose nickname came from Google or Telegram and masks stored e-mails', { skip }, async () => {
  // A database as it was before 017: replay 011–016 in a fresh cluster, add such profiles, then apply 017+.
  const old = await startDatabase();
  try {
    await old.migrate([stubFile, ...migrationFiles(16)]);
    const g = randomUUID();
    const t = randomUUID();
    const chosen = randomUUID();
    await old.exec(`INSERT INTO auth.users (id) VALUES ('${g}'), ('${t}'), ('${chosen}');
      INSERT INTO auth.identities (user_id, provider, provider_id, identity_data)
        VALUES ('${g}', 'google', 'g-old', '{"email": "ivan.petrov@gmail.com", "full_name": "Иван Петров"}');`);
    const call = (user, sql) => old.as(user, sql);
    await call(g, `public.get_profile(${q(SECRET)})`);
    await call(t, `public.sign_in_telegram('5550002', '@ivan_p', 'ivan_p', false, ${q(SECRET)})`);
    await call(chosen, `public.sign_in_telegram('5550003', '@petya', 'petya', false, ${q(SECRET)})`);
    await call(chosen, `public.set_nickname('Тёмный Лорд', ${q(SECRET)})`);
    await old.migrate(migrationFiles().filter((file) => Number(file.match(/(\d{3})_[^/]*$/)[1]) >= 17));
    const rows = await old.exec(`SELECT string_agg(i.provider || '=' || a.nickname || '|' || COALESCE(i.label, ''), ';' ORDER BY i.provider, i.subject)
      FROM sand_private.accounts a JOIN sand_private.account_identities i ON i.account_id = a.id`);
    const [google, telegramOld, telegramChosen] = rows.split(';');
    assert.match(google, /^google=Игрок-[0-9A-F]{4}\|i\*\*\*@gmail\.com$/);
    assert.match(telegramOld, /^telegram=Игрок-[0-9A-F]{4}\|@ivan_p$/);
    assert.equal(telegramChosen, 'telegram=Тёмный Лорд|@petya');
  } finally {
    old.stop();
  }
});

// ---------------------------------------------------------------- privacy

test('HOLDS: what anon / authenticated can execute or read (no other player data)', { skip }, async () => {
  const callable = await db.exec(`
    SELECT string_agg(n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
      || CASE WHEN has_function_privilege('anon', p.oid, 'EXECUTE') THEN ' anon' ELSE '' END
      || CASE WHEN has_function_privilege('authenticated', p.oid, 'EXECUTE') THEN ' auth' ELSE '' END, E'\\n' ORDER BY 1)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public', 'sand_private')
      AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))`);
  const withoutSecret = callable.split('\n').filter((line) => !/p_gateway_secret/.test(line));
  assert.ok(withoutSecret.every((line) => /^public\.(get_my_balances|get_my_grain_balance|list_public_grains|get_round_snapshot|throw_grain)\((?!p_request_id uuid, )/.test(line)), withoutSecret.join('\n'));
  assert.equal(callable.split('\n').some((line) => line.startsWith('sand_private.')), false);

  const sensitive = [];
  for (const role of ['anon', 'authenticated']) {
    for (const [table, column] of [['grains', 'user_id'], ['grains', 'request_id']]) {
      if (await db.exec(`SELECT has_column_privilege('${role}', 'public.${table}', '${column}', 'SELECT')`) === 't') sensitive.push(`${role}:${table}.${column}`);
    }
    if (await db.exec(`SELECT has_schema_privilege('${role}', 'sand_private', 'USAGE')`) === 't') sensitive.push(`${role}:USAGE sand_private`);
  }
  assert.deepEqual(sensitive, []);
  assert.equal((await db.as(await newUser(), `public.throw_grain('${randomUUID()}'::uuid)`)).error?.code, '42501');
  const stranger = await newUser();
  assert.deepEqual(await balanceOf(stranger), { signed_in: false, ton_balance: '0', grain_balance: 0 });
});
