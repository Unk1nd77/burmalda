-- BEFORE LAUNCH ONLY. NOT a migration: run once by hand in the Supabase SQL editor.
--
-- Wipes all money and game data of the pre-launch (test) period and starts
-- again from round 1: rounds, grains and their owners, round payouts,
-- withdrawal requests, the whole money ledger (test coins, top-ups, purchases,
-- winnings, the TON → USDT switch of 026 and back of 027), every TON, USDT and grain balance,
-- throw cooldowns.
-- Kept: profiles, nicknames and sign-in methods (except the test bots of 024,
-- which are removed with everything they had); settings (price, commission);
-- the records of TON transfers and Stars payments already seen (so an old
-- transfer is never credited a second time).
--
-- Real TON, USDT or Stars topped up before launch are wiped too — check first:
--   SELECT currency, entry_type, count(*), sum(amount) FROM sand_private.ton_ledger GROUP BY 1, 2;
-- Payout and withdrawal requests (027) are wiped too: pay or reject the open
-- ones in /admin first. Withdrawable winnings are counted from 027's time
-- (settings.ton_epoch_at), not from a ledger id, so restarting the ledger's ids is fine.
-- And at the same release remove "TEST_COINS" and "BOT_THROWS_PER_MIN" from
-- wrangler.jsonc and deploy the Worker FIRST (so no bot throws during the wipe).
--
-- Needs migrations 025–027. Since 025 the money journal and the balances refuse any
-- hand edit. This wipe is the one sanctioned exception, and only inside its own
-- transaction: it switches the three guard triggers off, wipes, and switches them
-- back on before COMMIT. If anything fails, ROLLBACK undoes all of it (the
-- triggers stay on). Run it as the tables' owner (postgres in the SQL editor).

BEGIN;

ALTER TABLE sand_private.ton_ledger DISABLE TRIGGER ton_ledger_guard_truncate;
ALTER TABLE sand_private.accounts DISABLE TRIGGER accounts_ton_balance_guard;
ALTER TABLE sand_private.grain_balances DISABLE TRIGGER grain_balances_guard;

TRUNCATE public.rounds, public.grains, sand_private.grain_owners, sand_private.round_payouts RESTART IDENTITY;
TRUNCATE sand_private.withdrawals, sand_private.ton_ledger RESTART IDENTITY;
UPDATE sand_private.accounts SET ton_balance = 0, usdt_balance = 0, updated_at = now()
WHERE ton_balance <> 0 OR usdt_balance <> 0;
UPDATE sand_private.grain_balances SET balance = 0, updated_at = now() WHERE balance <> 0;

ALTER TABLE sand_private.ton_ledger ENABLE TRIGGER ton_ledger_guard_truncate;
ALTER TABLE sand_private.accounts ENABLE TRIGGER accounts_ton_balance_guard;
ALTER TABLE sand_private.grain_balances ENABLE TRIGGER grain_balances_guard;

DELETE FROM sand_private.throw_cooldowns;
-- Test sign-ins of the dev site (023): the sessions and the 'test:*' sign-in methods.
DELETE FROM sand_private.account_sessions s USING sand_private.account_identities i
WHERE i.subject LIKE 'test:%' AND s.account_id = i.account_id;
DELETE FROM sand_private.account_identities WHERE subject LIKE 'test:%';
-- Test bots of the dev site (024): their profiles go (grain balances and the bot
-- list go with them); their grains, ledger and payouts are already truncated above.
DO $$
BEGIN
  IF pg_catalog.to_regclass('sand_private.test_bots') IS NOT NULL THEN
    DELETE FROM sand_private.accounts WHERE id IN (SELECT account_id FROM sand_private.test_bots);
  END IF;
END;
$$;

-- Round 1, open, in TON at the current price (0.008) and commission.
INSERT INTO public.rounds DEFAULT VALUES;

COMMIT;
