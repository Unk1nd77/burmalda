// Migrations 011+ against a throwaway local Postgres (see pg.mjs): balances,
// buying, top-ups and their abuse cases. Skipped when no Postgres is installed.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SECRET, TEST_TON_USD_RATE, findPostgres, migrationFiles, startDatabase, stubFile } from './pg.mjs';

const skip = findPostgres() ? false : 'no local Postgres (set PG_BIN to its bin directory)';
const WALLET_OLD = `0:${'1a'.repeat(32)}`;
const WALLET_A = `0:${'aa'.repeat(32)}`;
const WALLET_B = `0:${'bb'.repeat(32)}`;
const q = (value) => (value === null ? 'NULL' : `'${String(value).replace(/'/g, "''")}'`);

let db;
const users = {};

const newUser = async (name) => {
  users[name] = randomUUID();
  await db.exec(`INSERT INTO auth.users (id) VALUES ('${users[name]}')`);
  return users[name];
};
const linkWallet = (user, wallet, link = false) => db.as(user, `public.link_wallet(${q(wallet)}, ${link}, ${q(SECRET)})`);
const profile = (user) => db.as(user, `public.get_profile(${q(SECRET)})`);
// The page is back from Google (017, audit2 L2): only then may Google sign the session in.
const googleProfile = (user) => db.as(user, `public.get_profile(${q(SECRET)}, true)`);
// The price is the database's own (018: sand_private.settings), never a parameter.
const buy = (user, requestId, grains, opts) => db.as(user,
  `public.buy_grains(${q(requestId)}, ${grains === null ? 'NULL' : grains}, ${q(SECRET)})`, opts);
const topup = (user, amount, paymentId = randomUUID()) => db.as(user,
  `public.create_topup(${q(paymentId)}, 'ton', ${amount}, NULL, ${q(SECRET)})`).then((result) => ({ ...result, paymentId }));
// opts.min: the Worker's smallest top-up transfer credited (p_min_nanoton, named: since 026 the 4th
// parameter is the USDT minimum). Since 027 it can only raise the database's own (0.5 TON).
const confirm = (transfers, opts = {}) => db.as(null,
  `public.confirm_ton_transfers(${q(JSON.stringify(transfers))}::jsonb, ${opts.state ? `${q(JSON.stringify(opts.state))}::jsonb` : 'NULL'}, ${q(SECRET)}${opts.min ? `, p_min_nanoton => ${opts.min}` : ''})`, opts);
// What confirm_ton_transfers returns since 026/027 besides applied/failed, for a scan with no
// sender match, USDT, outgoing message or rate in it.
const scanNothingElse = { by_sender: 0, rate_refused: false, ton_usd_rate: null, foreign_jettons: 0, withdrawals_sent: 0, refunded: 0, swapped: 0, unsettled: [] };
const balanceOf = async (user) => (await db.as(user, 'public.get_my_balances()')).data;
// The books balance per currency (026): each balance is the sum of the ledger rows of its currency.
const ledgerConsistent = async () => db.exec(`
  SELECT count(*) FROM (
    SELECT a.id FROM sand_private.accounts a LEFT JOIN sand_private.ton_ledger l ON l.account_id = a.id
    GROUP BY a.id, a.ton_balance, a.usdt_balance
    HAVING a.ton_balance <> COALESCE(sum(l.amount) FILTER (WHERE l.currency = 'TON'), 0)
        OR a.usdt_balance <> COALESCE(sum(l.amount) FILTER (WHERE l.currency = 'USDT'), 0)
  ) broken`);

// Tops a session's profile up through the real path: a top-up payment, then the wallet scan confirming it.
// Since 027 the database's own minimum (settings.topup_min_nanoton, 0.5 TON) holds for both the
// payment and the credited transfer, whatever the Worker passes: fund at least that.
async function fund(user, nanoton) {
  const { paymentId, error } = await topup(user, nanoton);
  assert.equal(error, undefined);
  const { data } = await confirm([{ payment_id: paymentId, tx_hash: `tx-${paymentId}`, value: String(nanoton) }], { min: 1 });
  assert.equal(data.applied, 1);
  return paymentId;
}

before(async () => {
  if (skip) return;
  db = await startDatabase();
  await db.migrate([stubFile, ...migrationFiles(10)]);
  // A player from the 010 era: a wallet-linked session with 7 grains.
  users.old = randomUUID();
  await db.exec(`INSERT INTO auth.users (id) VALUES ('${users.old}');
    INSERT INTO sand_private.player_wallets (user_id, wallet) VALUES ('${users.old}', '${WALLET_OLD}');
    INSERT INTO sand_private.grain_balances (wallet, balance) VALUES ('${WALLET_OLD}', 7);`);
  await db.migrate(migrationFiles().filter((file) => Number(file.match(/(\d{3})_[^/]*$/)[1]) >= 11));
});

after(() => db?.stop());

test('a wallet player from 010 keeps the session, the wallet and the grains', { skip }, async () => {
  const { data } = await profile(users.old);
  assert.equal(data.signed_in, true);
  assert.equal(data.grain_balance, 7);
  assert.equal(data.ton_balance, '0');
  assert.deepEqual(data.identities, [{ provider: 'ton', label: null }]);
  assert.match(data.nickname, /^Игрок-[0-9A-F]{4}$/);
});

test('every new RPC refuses a wrong gateway secret and private tables stay closed', { skip }, async () => {
  const user = await newUser('gate');
  for (const call of [
    "public.get_profile('wrong')",
    "public.sign_out_profile('wrong')",
    `public.link_wallet('${WALLET_A}', false, 'wrong')`,
    `public.buy_grains('${randomUUID()}', 10, 'wrong')`,
    `public.create_topup('${randomUUID()}', 'ton', 500000000, NULL, 'wrong')`,
    'public.buy_grains(gen_random_uuid(), 10, NULL)',
  ]) {
    const { error } = await db.as(user, call);
    assert.equal(error?.code, '42501', call);
  }
  for (const call of ["public.confirm_ton_transfers('[]', NULL, 'wrong')", "public.get_ton_scan_state('wrong')"]) {
    assert.equal((await db.as(null, call)).error?.code, '42501', call);
  }

  for (const table of ['accounts', 'account_identities', 'account_sessions', 'ton_ledger', 'grain_balances', 'payments', 'ton_transfers', 'ton_scan_state']) {
    for (const role of [user, null]) {
      const result = await db.as(role, `(SELECT count(*) FROM sand_private.${table})`);
      assert.ok(result.error, `${table} readable by ${role ? 'authenticated' : 'anon'}`);
    }
  }
  // A guest cannot call the Worker-only RPCs directly even with no secret check reached.
  assert.equal((await db.as(null, `public.get_profile(${q(SECRET)})`)).error?.code, '42501');
});

test('a guest has no profile and can neither buy nor top up', { skip }, async () => {
  const guest = await newUser('guest');
  assert.deepEqual((await profile(guest)).data, { signed_in: false });
  assert.deepEqual(await balanceOf(guest), { signed_in: false, ton_balance: '0', grain_balance: 0 });
  assert.equal((await buy(guest, randomUUID(), 10)).error?.hint, 'SIGN_IN_REQUIRED');
  assert.equal((await topup(guest, 500000000)).error?.hint, 'SIGN_IN_REQUIRED');
  const thrown = await db.as(guest, `public.throw_grain(${q(randomUUID())}, ${q(SECRET)})`);
  assert.equal(thrown.error?.code, 'PT402');
});

test('signing in with a wallet makes one profile; another session with that wallet returns to it', { skip }, async () => {
  const first = await newUser('walletA1');
  const second = await newUser('walletA2');
  const created = await linkWallet(first, WALLET_A);
  assert.equal(created.data.created, true);
  assert.equal(created.data.returning, false);
  const again = await linkWallet(second, WALLET_A);
  assert.equal(again.data.created, false);
  assert.equal(again.data.returning, true);
  assert.equal(again.data.nickname, created.data.nickname);
  // Repeating the sign-in in the same session is not a "return".
  assert.equal((await linkWallet(second, WALLET_A)).data.returning, false);
  // Linking a wallet that belongs to another profile is refused.
  const other = await newUser('walletB');
  await linkWallet(other, WALLET_B);
  assert.equal((await linkWallet(other, WALLET_A, true)).error?.hint, 'IDENTITY_TAKEN');
  assert.equal((await linkWallet(other, `0:${'cc'.repeat(32)}`, true)).error?.hint, 'PROVIDER_ALREADY_LINKED');
  assert.equal((await linkWallet(other, 'not-a-wallet')).error?.hint, 'INVALID_IDENTITY');
});

test('a TON top-up credits what arrived, once per transaction', { skip }, async () => {
  const user = await newUser('topup');
  await linkWallet(user, `0:${'d1'.repeat(32)}`);
  const { paymentId } = await topup(user, 500000000);
  const transfer = { payment_id: paymentId, tx_hash: 'tx-topup-1', value: '700000000' };
  assert.equal((await confirm([transfer])).data.applied, 1);
  assert.equal((await balanceOf(user)).ton_balance, '700000000');

  // The same batch again, and the same transaction claimed for another payment: nothing more.
  assert.equal((await confirm([transfer])).data.applied, 0);
  const { paymentId: secondPayment } = await topup(user, 500000000);
  assert.equal((await confirm([{ ...transfer, payment_id: secondPayment }])).data.applied, 0);
  // Junk values are ignored, not credited.
  assert.equal((await confirm([
    { payment_id: secondPayment, tx_hash: 'tx-neg', value: '-5' },
    { payment_id: secondPayment, tx_hash: 'tx-frac', value: '1.5' },
    { payment_id: secondPayment, tx_hash: 'tx-huge', value: '99999999999999999999' },
  ])).data.applied, 0);
  assert.equal((await balanceOf(user)).ton_balance, '700000000');
  assert.equal(await ledgerConsistent(), '0');
});

test('two scans confirming the same transfer at once credit it once', { skip }, async () => {
  const user = await newUser('racescan');
  await linkWallet(user, `0:${'d2'.repeat(32)}`);
  const { paymentId } = await topup(user, 500000000);
  const transfers = [{ payment_id: paymentId, tx_hash: 'tx-race', value: '500000000' }];
  const results = await Promise.all([
    confirm(transfers, { after: 'SELECT pg_sleep(0.3);' }),
    confirm(transfers, { after: 'SELECT pg_sleep(0.3);' }),
  ]);
  assert.deepEqual(results.map((result) => result.data.applied).sort(), [0, 1]);
  assert.equal((await balanceOf(user)).ton_balance, '500000000');
});

test('top-up amounts are validated', { skip }, async () => {
  const user = await newUser('topupvalid');
  await linkWallet(user, `0:${'d3'.repeat(32)}`);
  // 499999999: below the database's minimum top-up (027: settings.topup_min_nanoton, 0.5 TON).
  for (const amount of ['0', '-1', '0.5', '499999999', '10000000000001', 'NULL']) {
    assert.equal((await topup(user, amount)).error?.hint, 'INVALID_AMOUNT', amount);
  }
  assert.equal((await db.as(user, `public.create_topup(gen_random_uuid(), 'paypal', 1, NULL, ${q(SECRET)})`)).error?.hint, 'INVALID_PROVIDER');
  assert.equal((await db.as(user, `public.create_topup(NULL, 'ton', 1, NULL, ${q(SECRET)})`)).error?.hint, 'INVALID_PAYMENT_ID');
});

test('buying grains spends the balance once per request id', { skip }, async () => {
  const user = await newUser('buyer');
  await linkWallet(user, `0:${'e1'.repeat(32)}`);
  await fund(user, 1000000000n);
  const requestId = randomUUID();

  const first = await buy(user, requestId, 10);
  // 0.008 TON a grain (020).
  // 026/027: the cost and the price carry their currency instead of a «_nanoton» suffix.
  assert.deepEqual(first.data, { replayed: false, grains: 10, currency: 'TON', cost: '80000000', grain_price: '8000000', ton_balance: '920000000', grain_balance: 10 });
  // The same request again — even claiming another size — is the first purchase, not a new one.
  const repeat = await buy(user, requestId, 100);
  assert.deepEqual(repeat.data, { replayed: true, grains: 10, currency: 'TON', cost: '80000000', ton_balance: '920000000', grain_balance: 10 });

  const bigger = await buy(user, randomUUID(), 50);
  assert.equal(bigger.data.ton_balance, '520000000');
  assert.equal(bigger.data.grain_balance, 60);

  // Another profile reusing a request id gets nothing from it.
  const stranger = await newUser('stranger');
  await linkWallet(stranger, `0:${'e2'.repeat(32)}`);
  await fund(stranger, 500000000n);
  assert.equal((await buy(stranger, requestId, 10)).error?.hint, 'REQUEST_ID_REUSED');
  assert.equal((await balanceOf(stranger)).ton_balance, '500000000');
  assert.equal(await ledgerConsistent(), '0');
});

test('not enough TON: 402 with the numbers, nothing charged, nothing credited', { skip }, async () => {
  const user = await newUser('poor');
  await linkWallet(user, `0:${'e3'.repeat(32)}`);
  await fund(user, 504000000n); // 0.504 TON = 63 grains at 0.008 (a top-up is at least 0.5 TON since 027)
  const { error } = await buy(user, randomUUID(), 64);
  assert.equal(error.code, 'PT402');
  assert.equal(error.hint, 'INSUFFICIENT_BALANCE'); // INSUFFICIENT_TON before 026
  assert.deepEqual(JSON.parse(error.detail), { ton_balance: '504000000', cost_nanoton: '512000000' });
  assert.deepEqual(await balanceOf(user), { signed_in: true, ton_balance: '504000000', grain_balance: 0 });
  // Exactly the balance is fine and leaves zero.
  assert.equal((await buy(user, randomUUID(), 63)).data.ton_balance, '0');
});

test('bad sizes, prices and request ids are refused', { skip }, async () => {
  const user = await newUser('badbuy');
  await linkWallet(user, `0:${'e4'.repeat(32)}`);
  await fund(user, 1000000000n);
  for (const grains of [0, -5, 1001, null]) {
    assert.equal((await buy(user, randomUUID(), grains)).error?.hint, 'INVALID_GRAINS', String(grains));
  }
  // The old call with a price (before 018) no longer exists: a Worker cannot name its own price.
  assert.ok((await db.as(user, `public.buy_grains(${q(randomUUID())}, 10, 1, ${q(SECRET)})`)).error);
  assert.equal((await buy(user, null, 10)).error?.hint, 'INVALID_REQUEST_ID');
  // A negative "purchase" cannot add money: the sizes above never reach the balance.
  assert.equal((await balanceOf(user)).ton_balance, '1000000000');
});

test('two buys at once that together exceed the balance: one succeeds, one is refused', { skip }, async () => {
  const user = await newUser('racer');
  await linkWallet(user, `0:${'f1'.repeat(32)}`);
  await fund(user, 600000000n); // enough for 75 grains; two buys of 40 need 80
  const results = await Promise.all([
    buy(user, randomUUID(), 40, { after: 'SELECT pg_sleep(0.3);' }),
    buy(user, randomUUID(), 40, { after: 'SELECT pg_sleep(0.3);' }),
  ]);
  const ok = results.filter((result) => result.data);
  const refused = results.filter((result) => result.error);
  assert.equal(ok.length, 1);
  assert.equal(refused[0].error.hint, 'INSUFFICIENT_BALANCE');
  assert.deepEqual(await balanceOf(user), { signed_in: true, ton_balance: '280000000', grain_balance: 40 });
});

test('the same buy sent twice at once is charged once', { skip }, async () => {
  const user = await newUser('doubleclick');
  await linkWallet(user, `0:${'f2'.repeat(32)}`);
  await fund(user, 1000000000n);
  const requestId = randomUUID();
  const results = await Promise.all([
    buy(user, requestId, 10, { after: 'SELECT pg_sleep(0.3);' }),
    buy(user, requestId, 10, { after: 'SELECT pg_sleep(0.3);' }),
  ]);
  assert.deepEqual(results.map((result) => result.data?.replayed).sort(), [false, true]);
  assert.deepEqual(await balanceOf(user), { signed_in: true, ton_balance: '920000000', grain_balance: 10 });
});

test('throws spend the profile grains from any of its sessions; leaving keeps everything', { skip }, async () => {
  const phone = await newUser('phone');
  const laptop = await newUser('laptop');
  const wallet = `0:${'f3'.repeat(32)}`;
  await linkWallet(phone, wallet);
  await fund(phone, 500000000n);
  assert.equal((await buy(phone, randomUUID(), 2)).error, undefined);
  await linkWallet(laptop, wallet);

  const thrown = await db.as(laptop, `public.throw_grain(${q(randomUUID())}, ${q(SECRET)})`);
  assert.equal(thrown.data.grain_balance, 1);
  assert.equal((await balanceOf(phone)).grain_balance, 1);

  assert.deepEqual((await db.as(phone, `public.sign_out_profile(${q(SECRET)})`)).data, { signed_in: false });
  assert.deepEqual((await profile(phone)).data, { signed_in: false });
  assert.equal((await balanceOf(laptop)).grain_balance, 1);
  const back = await linkWallet(phone, wallet);
  assert.equal(back.data.returning, true);
  assert.equal(back.data.grain_balance, 1);
});

test('the ledger is append-only and always adds up to the balances', { skip }, async () => {
  assert.equal(await ledgerConsistent(), '0');
  const update = await db.run('UPDATE sand_private.ton_ledger SET amount = 1;');
  assert.equal(update.ok, false);
  const remove = await db.run('DELETE FROM sand_private.ton_ledger;');
  assert.equal(remove.ok, false);
  const negative = await db.run("UPDATE sand_private.accounts SET ton_balance = -1;");
  assert.equal(negative.ok, false);
});

test('dust with someone\'s payment id no longer swallows the real transfer; each transfer counts once', { skip }, async () => {
  const user = await newUser('dusted');
  await linkWallet(user, `0:${'a7'.repeat(32)}`);
  const { paymentId } = await topup(user, 500000000);
  // newest first, as toncenter lists them: the batch is applied oldest first anyway
  const result = await confirm([
    { payment_id: paymentId, tx_hash: 'tx-real', value: '500000000', lt: '20' },
    { payment_id: paymentId, tx_hash: 'tx-dust', value: '1', lt: '10' },
    { payment_id: paymentId, tx_hash: 'tx-second', value: '600000000', lt: '30' },
  ]);
  // The dust is below the 0.5 TON minimum: parked for a person (audit2 L1); both real transfers count.
  assert.equal(result.data.applied, 2);
  assert.equal((await balanceOf(user)).ton_balance, '1100000000');
  assert.equal(await db.exec("SELECT string_agg(reference, ',' ORDER BY id) FROM sand_private.ton_ledger WHERE reference IN ('tx:tx-real', 'tx:tx-dust', 'tx:tx-second')"), 'tx:tx-real,tx:tx-second');
  assert.equal(await db.exec("SELECT status || ' ' || note FROM sand_private.ton_transfers WHERE tx_hash = 'tx-dust'"), 'ignored below minimum 500000000 nanoTON (1)');
  assert.equal(await db.exec(`SELECT status FROM sand_private.payments WHERE id = '${paymentId}'`), 'paid');
});

test('a transfer naming no payment is recorded as unmatched; a bad one is failed without blocking the batch', { skip }, async () => {
  const user = await newUser('mixed');
  await linkWallet(user, `0:${'a8'.repeat(32)}`);
  const { paymentId } = await topup(user, 500000000);
  // The account row is made unreadable for one transfer by pointing a payment at a missing account.
  const broken = randomUUID();
  await db.exec(`INSERT INTO sand_private.payments (id, account_id, kind, provider, currency, amount)
    SELECT '${broken}', account_id, 'topup', 'ton', 'TON', 1 FROM sand_private.payments WHERE id = '${paymentId}';
    ALTER TABLE sand_private.payments DISABLE TRIGGER ALL;
    UPDATE sand_private.payments SET account_id = '${randomUUID()}' WHERE id = '${broken}';
    ALTER TABLE sand_private.payments ENABLE TRIGGER ALL;`);
  const result = await confirm([
    { payment_id: broken, tx_hash: 'tx-broken', value: '500000000', lt: '1' },
    { payment_id: randomUUID(), tx_hash: 'tx-nobody', value: '7', lt: '2' },
    { payment_id: paymentId, tx_hash: 'tx-good', value: '500000000', lt: '3' },
  ]);
  assert.deepEqual(result.data, { ...scanNothingElse, applied: 1, failed: 1 });
  assert.equal((await balanceOf(user)).ton_balance, '500000000');
  assert.equal(await db.exec("SELECT string_agg(tx_hash || '=' || status, ',' ORDER BY tx_hash) FROM sand_private.ton_transfers WHERE tx_hash IN ('tx-broken', 'tx-nobody', 'tx-good')"),
    'tx-broken=failed,tx-good=credited,tx-nobody=unmatched');
  // A failed transfer is not retried by a rescan: it waits for a person.
  assert.equal((await confirm([{ payment_id: broken, tx_hash: 'tx-broken', value: '500000000', lt: '1' }])).data.applied, 0);
});

test('the scan position is saved with the credits and read back', { skip }, async () => {
  // Since 026 the scan state also carries the game's USDT jetton wallet and the last TON/USD rate
  // (from settings, not from the saved state); the saved position is everything else.
  const scanState = async () => {
    const { usdt_wallet, usdt_wallet_owner, ton_usd_rate, ton_usd_rate_at, ...saved } = (await db.as(null, `public.get_ton_scan_state(${q(SECRET)})`)).data;
    assert.equal(ton_usd_rate, String(TEST_TON_USD_RATE));
    assert.ok(ton_usd_rate_at);
    assert.equal(usdt_wallet, null);
    assert.equal(usdt_wallet_owner, null);
    return saved;
  };
  assert.deepEqual(await scanState(), {});
  const state = { done_lt: '123', gaps: [{ from_lt: '90', from_hash: 'h', until_lt: '50' }] };
  assert.deepEqual((await confirm([], { state })).data, { ...scanNothingElse, applied: 0, failed: 0 });
  assert.deepEqual(await scanState(), state);
  // A failed call saves nothing.
  const failed = await db.as(null, `public.confirm_ton_transfers('[]', '{"done_lt":"999"}'::jsonb, 'wrong')`);
  assert.ok(failed.error);
  assert.equal((await scanState()).done_lt, '123');
});

test('nickname: stored for the profile, checked again by the database, shown on the next grains', { skip }, async () => {
  const user = await newUser('nick');
  const created = await linkWallet(user, `0:${'b1'.repeat(32)}`);
  assert.match(created.data.nickname, /^Игрок-[0-9A-F]{4}$/);
  const setNick = (nickname) => db.as(user, `public.set_nickname(${q(nickname)}, ${q(SECRET)})`);

  for (const bad of ['<script>', 'a"b', "a'b", 'a&b', 'x', 'a'.repeat(21), ' lead', 'trail ', 'tab\there', 'back\\slash', null]) {
    assert.equal((await setNick(bad)).error?.hint, 'INVALID_NICKNAME', String(bad));
  }
  assert.equal((await db.as(await newUser('nonick'), `public.set_nickname('Вася', ${q(SECRET)})`)).error?.hint, 'SIGN_IN_REQUIRED');
  assert.equal((await db.as(user, "public.set_nickname('Вася', 'wrong')")).error?.code, '42501');

  assert.equal((await setNick('Тёмный_Лорд')).data.nickname, 'Тёмный_Лорд');
  await fund(user, 500000000n);
  assert.equal((await buy(user, randomUUID(), 1)).error, undefined);
  const thrown = await db.as(user, `public.throw_grain(${q(randomUUID())}, ${q(SECRET)})`);
  assert.equal(await db.exec(`SELECT nickname FROM public.grains WHERE round_id = ${thrown.data.round_id} AND number = ${thrown.data.grain_number}`), 'Тёмный_Лорд');
  // The pot comes from the round's own grain price, in the round's currency (026 renamed
  // grain_price_nanoton → grain_price; 027 made the open round TON at 0.008 again).
  assert.equal(await db.exec(`SELECT currency || ' ' || grain_price FROM public.rounds WHERE id = ${thrown.data.round_id}`), 'TON 8000000');
  assert.equal(thrown.data.currency, 'TON');
  assert.equal(thrown.data.pot, String(BigInt(thrown.data.grain_number) * 8000000n));
});

// Each Login Widget hash signs in once (017, audit2 L9): a fresh one per call.
const loginHash = () => randomUUID().replace(/-/g, '').repeat(2);
const telegram = (user, id, link = false, hash = loginHash()) => db.as(user,
  `public.sign_in_telegram(${q(id)}, ${q(`@user${id}`)}, ${link}, ${q(hash)}, ${q(SECRET)})`);

test('Telegram: one profile per Telegram account, returns from other sessions, links to a wallet profile', { skip }, async () => {
  const a = await newUser('tgA');
  const b = await newUser('tgB');
  const first = await telegram(a, '111');
  assert.equal(first.data.created, true);
  // Never the Telegram name (audit2 M4): a generated one until the player picks his own.
  assert.match(first.data.nickname, /^Игрок-[0-9A-F]{4}$/);
  assert.deepEqual(first.data.identities, [{ provider: 'telegram', label: '@user111' }]);
  const again = await telegram(b, '111');
  assert.equal(again.data.returning, true);
  assert.equal(again.data.nickname, first.data.nickname);

  // A wallet profile links Telegram: both ways lead to the same balance.
  const w = await newUser('tgWallet');
  await linkWallet(w, `0:${'c1'.repeat(32)}`);
  await fund(w, 530000000n);
  const linked = await telegram(w, '222', true);
  assert.deepEqual(linked.data.identities.map((identity) => identity.provider), ['telegram', 'ton']);
  const phone = await newUser('tgPhone');
  assert.equal((await telegram(phone, '222')).data.ton_balance, '530000000');

  // Linking a Telegram account that has its own profile is refused.
  assert.equal((await telegram(w, '111', true)).error?.hint, 'IDENTITY_TAKEN');
  for (const bad of ['0', '-5', '12a', '', '1'.repeat(21)]) {
    assert.equal((await telegram(a, bad)).error?.hint, 'INVALID_IDENTITY', bad);
  }
  // A guest cannot "link".
  assert.equal((await telegram(await newUser('tgGuest'), '333', true)).error?.hint, 'SIGN_IN_REQUIRED');
});

test('Google: a Supabase-verified Google session gets its profile; linkIdentity registers Google on a wallet profile', { skip }, async () => {
  // First device: the browser signed in with Google (Supabase made a permanent user with a google identity).
  const g = await newUser('google');
  await db.exec(`INSERT INTO auth.identities (user_id, provider, provider_id, identity_data)
    VALUES ('${g}', 'google', 'google-sub-1', '{"email": "vasya@example.com", "full_name": "Вася Пупкин"}')`);
  // Without the page saying "back from Google" the session is not signed in (audit2 L2).
  assert.deepEqual((await profile(g)).data, { signed_in: false });
  const first = await googleProfile(g);
  assert.equal(first.data.signed_in_now, true);
  assert.equal(first.data.created, true);
  // Neither the Google name (M4) nor the full e-mail (L8).
  assert.match(first.data.nickname, /^Игрок-[0-9A-F]{4}$/);
  assert.deepEqual(first.data.identities, [{ provider: 'google', label: 'v***@example.com' }]);
  assert.equal(first.data.via, 'google');
  assert.equal((await profile(g)).data.signed_in_now, undefined); // only the first time

  // Signed out on this device, then back in with Google: the same profile, greeted as a return.
  await db.as(g, `public.sign_out_profile(${q(SECRET)})`);
  assert.equal((await profile(g)).data.signed_in, false);
  const back = await googleProfile(g);
  assert.equal(back.data.returning, true);
  // The session stays signed in.
  assert.equal((await balanceOf(g)).signed_in, true);

  // A wallet profile links Google (Supabase linkIdentity adds it to the same auth user).
  const w = await newUser('googleLink');
  await linkWallet(w, `0:${'c2'.repeat(32)}`);
  await db.exec(`INSERT INTO auth.identities (user_id, provider, provider_id) VALUES ('${w}', 'google', 'google-sub-2')`);
  const linked = await googleProfile(w);
  assert.deepEqual(linked.data.identities.map((identity) => identity.provider), ['google', 'ton']);
  assert.equal(linked.data.signed_in_now, undefined);
});

const starsTopup = (user, stars, credit, paymentId = randomUUID()) => db.as(user,
  `public.create_topup(${q(paymentId)}, 'stars', ${stars}, ${credit}, ${q(SECRET)})`).then((result) => ({ ...result, paymentId }));
const starsPaid = (paymentId, charge, stars, opts) => db.as(null,
  `public.confirm_stars_payment(${q(paymentId)}, ${q(charge)}, ${stars}, ${q(SECRET)})`, opts);

test('Stars: credited once per payment and per charge, only at the invoiced amount', { skip }, async () => {
  const user = await newUser('stars');
  await linkWallet(user, `0:${'d9'.repeat(32)}`);
  // 1 star = 1 grain = 0.008 TON (027: settings.star_price_nanoton); the credit must be exactly that.
  const { paymentId, error } = await starsTopup(user, 125, 1000000000);
  assert.equal(error, undefined);
  for (const [stars, credit] of [[0, 1], [125, 'NULL'], [100001, 1], [125, 0], [1.5, 1], [125, 500000000], [125, 1000000001]]) {
    assert.equal((await starsTopup(user, stars, credit)).error?.hint, 'INVALID_AMOUNT', `${stars}/${credit}`);
  }

  const check = (id, stars) => db.as(null, `public.check_stars_payment(${q(id)}, ${stars}, ${q(SECRET)})`);
  assert.deepEqual((await check(paymentId, 125)).data, { ok: true });
  assert.deepEqual((await check(paymentId, 1)).data, { ok: false });
  assert.deepEqual((await check(randomUUID(), 125)).data, { ok: false });

  assert.deepEqual((await starsPaid(paymentId, 'charge-1', 1)).data, { found: true, applied: false, mismatch: true });
  assert.deepEqual((await starsPaid(paymentId, 'charge-1', 125)).data, { found: true, applied: true });
  assert.deepEqual((await starsPaid(paymentId, 'charge-1', 125)).data, { found: true, applied: false, replayed: true });
  assert.deepEqual((await starsPaid(paymentId, 'charge-2', 125)).data, { found: true, applied: false, replayed: false });
  assert.deepEqual((await starsPaid(randomUUID(), 'charge-3', 125)).data, { found: false, applied: false });
  assert.deepEqual((await check(paymentId, 125)).data, { ok: false }); // paid: no second checkout
  assert.equal((await balanceOf(user)).ton_balance, '1000000000');

  // A charge id already used for another payment credits nothing new.
  const { paymentId: other } = await starsTopup(user, 125, 1000000000);
  assert.deepEqual((await starsPaid(other, 'charge-1', 125)).data, { found: true, applied: false, replayed: false });
  assert.equal((await balanceOf(user)).ton_balance, '1000000000');
  assert.equal(await ledgerConsistent(), '0');
  assert.equal((await db.as(null, `public.confirm_stars_payment(${q(other)}, 'c', 125, 'wrong')`)).error?.code, '42501');
});

test('Stars: the same update delivered twice at once credits once', { skip }, async () => {
  const user = await newUser('starsRace');
  await linkWallet(user, `0:${'da'.repeat(32)}`);
  const { paymentId, error } = await starsTopup(user, 250, 2000000000);
  assert.equal(error, undefined);
  const results = await Promise.all([
    starsPaid(paymentId, 'charge-race', 250, { after: 'SELECT pg_sleep(0.3);' }),
    starsPaid(paymentId, 'charge-race', 250, { after: 'SELECT pg_sleep(0.3);' }),
  ]);
  assert.deepEqual(results.map((result) => result.data.applied).sort(), [false, true]);
  assert.equal((await balanceOf(user)).ton_balance, '2000000000');
});
