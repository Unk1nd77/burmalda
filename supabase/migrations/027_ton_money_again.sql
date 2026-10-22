-- The game's money is TON again (owner, 22.10). Apply after 026, TOGETHER with
-- the Worker and site of the same release (docs/account-setup.md, «TON снова»):
-- the old Worker calls functions this migration replaces.
--
-- Why: two currencies in the treasury confused everyone (the first payout
-- «4.4 USDT» left the game wallet as 4.4 TON). Inside the game everything is
-- TON again: balances, grain price 0.008 TON, pot 4 TON (winner 3.6, game 10 %),
-- stars (1 star = 1 grain = 0.008 TON), minimum top-up 0.5 TON, minimum
-- withdrawal 0.1 TON, withdrawal fee 0.01 TON. Players may still pay in USDT
-- (TON network): a USDT top-up is credited to the TON balance at the last known
-- reliable TON/USD rate (026's machinery, kept), the rate recorded with it.
--
-- BEFORE APPLYING, in the same SQL editor tab (two settings, no defaults):
--   ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS ton_usd_switchback_rate numeric;
--   ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS switchback_paid_in_ton jsonb;
--   UPDATE sand_private.settings SET ton_usd_switchback_rate = <USD per 1 TON now, e.g. 1.34>,
--     switchback_paid_in_ton = '[]' WHERE id = 1;
-- The rate must be within 10 % of the last known TON/USD rate the Worker noted
-- (settings.ton_usd_rate, younger than 24 h): a typo (0.134 for 1.34) stops 027.
-- switchback_paid_in_ton: the pending USDT withdrawals the owner ALREADY paid in
-- TON by mistake (Tonkeeper fell back to TON), as
--   '[{"withdrawal": "<uuid>", "tx_hash": "<hash of that TON transfer>", "ton_nanoton": "<what left, nanoTON>"}]'
-- — they are marked sent, not rejected (otherwise the player is paid twice).
-- '[]' when there is none. Either setting missing: 027 stops, nothing applied.
-- Both are fixed after 027 (a guard).
--
-- 1. Every pending USDT withdrawal (status requested) not listed above is
--    rejected through the normal reject path: the full amount back to the
--    balance (then converted to TON with the rest).
-- 2. Every non-zero USDT balance goes to TON by appended ledger pairs (USDT row
--    'currency_switch' −all, TON rows in) at the switch-back rate, rounded down;
--    the withdrawable part (026's USDT rule) comes in as 'converted_winnings'
--    (withdrawable again), the rest as 'currency_switch'. No USDT balance is left;
--    the books balance per currency (checked, else the migration rolls back).
--    The ledger stays append-only.
--    Withdrawable from now on counts only TON rows written from 027 on
--    (settings.ton_epoch_at): the TON winnings of before 026 were already
--    converted to USDT and back, they must not count twice.
-- 3. Rounds: new rounds are TON at 0.008 (grain_price() is nanoTON again). The
--    OPEN round switches to TON now, like 026 did it: the same round, its grains
--    stay in the jar, its pot is counted in TON at 0.008 from now on (one unit
--    on the screen and on the balance; nobody is paid in a frozen USDT balance).
--    Grains on balances stay grains. Finished rounds keep their own currency.
-- 4. Settings in nanoTON: grain_price_nanoton (8 000 000), withdraw_fee_nanoton
--    (10 000 000, fixed: changed only by a migration), withdraw_min_nanoton
--    (100 000 000), topup_min_nanoton (500 000 000), star_price_nanoton
--    (8 000 000). The Worker shows the same numbers (wrangler.jsonc, checked by
--    npm run check:site); the database's are the ones that count.
-- 5. Round end (owner, 22.10): the winner is credited 90 % as before, and when a
--    TON wallet is linked to the winner's profile, a payout request (kind
--    'payout') for the whole prize is made at once — the same as a withdrawal
--    the player would ask for (fee 0.01 TON, amount_to_send = prize − fee).
--    No wallet linked: the prize stays on the balance; the player withdraws it
--    as before. «USDT of the round»: the payout takes EVERY credited USDT
--    top-up not yet given to another payout (ton_transfers.swap_withdrawal_id);
--    a payout rejected, or sent without its swap, gives them back. /admin
--    prepares a STON.fi swap of exactly that USDT into TON for the game wallet
--    with the payout. The scan marks the swap done when it sees it on chain
--    (query_id), and undoes the mark when STON.fi sends the USDT back.
--    /admin reserves every transfer it prepares (pay / swap / refund) in the
--    database BEFORE handing the message to the wallet: no second one while a
--    reservation is open; after 15 minutes (the messages are valid 5) the owner
--    may clear it by hand, having checked the chain.
-- 6. Guards (025/026): the new money functions are on money_call_ok's list; hand
--    edits stay refused; the wipe script still works.

BEGIN;

-- Nothing writes money while this runs (the old Worker's calls wait).
LOCK TABLE sand_private.accounts, sand_private.ton_ledger, sand_private.withdrawals IN EXCLUSIVE MODE;

-- ------------------------------------------------------------ the lead's settings

ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS ton_usd_switchback_rate numeric;
ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS switchback_paid_in_ton jsonb;
DO $$
DECLARE
  v_paid jsonb;
BEGIN
  IF (SELECT ton_usd_switchback_rate FROM sand_private.settings WHERE id = 1) IS NULL THEN
    RAISE EXCEPTION '027: set the USDT → TON switch-back rate first: ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS ton_usd_switchback_rate numeric; UPDATE sand_private.settings SET ton_usd_switchback_rate = <USD per TON> WHERE id = 1;'
      USING ERRCODE = '22023';
  END IF;
  -- A typo in the rate makes money (0.134 for 1.34 = 10× balances): it must be
  -- close to the last known TON/USD rate, and that one must be fresh.
  IF (SELECT pg_catalog.abs(s.ton_usd_switchback_rate / s.ton_usd_rate - 1) > 0.10 FROM sand_private.settings AS s WHERE s.id = 1) THEN
    RAISE EXCEPTION '027: the switch-back rate % is more than 10 %% away from the last known TON/USD rate % — a typo?',
      (SELECT ton_usd_switchback_rate FROM sand_private.settings WHERE id = 1), (SELECT ton_usd_rate FROM sand_private.settings WHERE id = 1)
      USING ERRCODE = '22023';
  END IF;
  IF (SELECT ton_usd_rate_at < pg_catalog.clock_timestamp() - interval '24 hours' FROM sand_private.settings WHERE id = 1) THEN
    RAISE EXCEPTION '027: the last known TON/USD rate is older than 24 h (%): run the Worker (its scan notes the rate every minute) before applying',
      (SELECT ton_usd_rate_at FROM sand_private.settings WHERE id = 1)
      USING ERRCODE = '22023';
  END IF;
  SELECT switchback_paid_in_ton INTO v_paid FROM sand_private.settings WHERE id = 1;
  IF v_paid IS NULL OR pg_catalog.jsonb_typeof(v_paid) <> 'array' THEN
    RAISE EXCEPTION '027: say which pending USDT withdrawals were already paid in TON: ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS switchback_paid_in_ton jsonb; UPDATE sand_private.settings SET switchback_paid_in_ton = ''[]'' WHERE id = 1;  (or [{"withdrawal": "<uuid>", "tx_hash": "<hash>", "ton_nanoton": "<nanoTON sent>"}])'
      USING ERRCODE = '22023';
  END IF;
  -- Every listed item must be a pending USDT withdrawal with a plausible hash.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.jsonb_array_elements(v_paid) AS e
    WHERE pg_catalog.jsonb_typeof(e) <> 'object'
       OR NOT (e ->> 'withdrawal' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
       OR NOT (COALESCE(e ->> 'tx_hash', '') ~ '^[A-Za-z0-9+/=_-]{1,128}$')
       OR NOT (COALESCE(e ->> 'ton_nanoton', '') ~ '^[1-9][0-9]{0,15}$')
       OR NOT EXISTS (SELECT 1 FROM sand_private.withdrawals AS w
                      WHERE w.id = (e ->> 'withdrawal')::uuid AND w.status = 'requested' AND w.currency = 'USDT')
  ) THEN
    RAISE EXCEPTION '027: switchback_paid_in_ton names something that is not a pending USDT withdrawal, or a bad tx_hash / ton_nanoton: %', v_paid
      USING ERRCODE = '22023';
  END IF;
END;
$$;
ALTER TABLE sand_private.settings ALTER COLUMN ton_usd_switchback_rate SET NOT NULL;
ALTER TABLE sand_private.settings ALTER COLUMN switchback_paid_in_ton SET NOT NULL;
ALTER TABLE sand_private.settings DROP CONSTRAINT IF EXISTS settings_ton_usd_switchback_rate_check;
ALTER TABLE sand_private.settings ADD CONSTRAINT settings_ton_usd_switchback_rate_check
  CHECK (ton_usd_switchback_rate BETWEEN 0.05 AND 100);

-- ------------------------------------------------------------ settings in nanoTON

ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS withdraw_fee_nanoton bigint NOT NULL DEFAULT 10000000
  CONSTRAINT settings_withdraw_fee_nanoton_check CHECK (withdraw_fee_nanoton BETWEEN 0 AND 1000000000);
ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS withdraw_min_nanoton bigint NOT NULL DEFAULT 100000000
  CONSTRAINT settings_withdraw_min_nanoton_check CHECK (withdraw_min_nanoton BETWEEN 1 AND 100000000000);
ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS topup_min_nanoton bigint NOT NULL DEFAULT 500000000
  CONSTRAINT settings_topup_min_nanoton_check CHECK (topup_min_nanoton BETWEEN 1 AND 100000000000);
-- At most 0.1 TON per star (a typo must not mint money).
ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS star_price_nanoton bigint NOT NULL DEFAULT 8000000
  CONSTRAINT settings_star_price_nanoton_check CHECK (star_price_nanoton BETWEEN 1 AND 100000000);
-- From when TON ledger rows count as withdrawable winnings (part 2).
ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS ton_epoch_at timestamptz;
UPDATE sand_private.settings
SET grain_price_nanoton = 8000000,
    ton_epoch_at = COALESCE(ton_epoch_at, pg_catalog.clock_timestamp()),
    updated_at = pg_catalog.clock_timestamp()
WHERE id = 1;
ALTER TABLE sand_private.settings ALTER COLUMN ton_epoch_at SET NOT NULL;

-- ------------------------------------------------------------ withdrawals and payouts

ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'withdrawal'
  CONSTRAINT withdrawals_kind_check CHECK (kind IN ('withdrawal', 'payout'));
ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS round_id bigint;
-- «USDT of the round» (micro-USDT) to swap into TON with this payout; 0 = none.
ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS usdt_micro bigint NOT NULL DEFAULT 0
  CONSTRAINT withdrawals_usdt_micro_check CHECK (usdt_micro >= 0);
-- The swap /admin prepared (query_id of the jetton transfer, STON.fi router raw),
-- when the owner confirmed it, and the chain's word (the scan).
ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS swap_query_id bigint;
ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS swap_router text
  CONSTRAINT withdrawals_swap_router_check CHECK (swap_router IS NULL OR swap_router ~ '^-?[0-9]+:[0-9a-f]{64}$');
-- The router's pTON wallet, which sends the TON of the swap to the game wallet.
ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS swap_pton text
  CONSTRAINT withdrawals_swap_pton_check CHECK (swap_pton IS NULL OR swap_pton ~ '^-?[0-9]+:[0-9a-f]{64}$');
ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS swap_sent_at timestamptz;
ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS swap_tx_hash text
  CONSTRAINT withdrawals_swap_tx_hash_check CHECK (swap_tx_hash IS NULL OR pg_catalog.char_length(swap_tx_hash) BETWEEN 1 AND 128);
ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS swapped_at timestamptz;
-- When /admin handed the TON transfer to the wallet (a reservation: no second one).
ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS pay_sent_at timestamptz;
-- A USDT request of 026's time the owner paid in TON by mistake: the TON that left (shown to the player).
ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS paid_ton_nanoton bigint;
CREATE UNIQUE INDEX IF NOT EXISTS withdrawals_payout_round_idx ON sand_private.withdrawals (round_id) WHERE kind = 'payout';
CREATE UNIQUE INDEX IF NOT EXISTS withdrawals_swap_query_idx ON sand_private.withdrawals (swap_query_id) WHERE swap_query_id IS NOT NULL;
-- query_id of a swap: 0x4255… («BU») in the high bytes, so it is ours at a glance.
CREATE SEQUENCE IF NOT EXISTS sand_private.swap_query_seq;
REVOKE ALL ON SEQUENCE sand_private.swap_query_seq FROM PUBLIC, anon, authenticated;

ALTER TABLE sand_private.round_payouts ADD COLUMN IF NOT EXISTS usdt_micro bigint;

-- ------------------------------------------------------------ incoming transfers

-- What the TON balance got (nanoTON): the TON itself, or USDT at the rate.
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS credited_nanoton bigint
  CONSTRAINT ton_transfers_credited_nanoton_check CHECK (credited_nanoton IS NULL OR credited_nanoton > 0);
-- USDT: the jetton transfer's query_id (a STON.fi refund carries the swap's).
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS query_id numeric(20, 0);
-- When /admin handed the refund to the wallet (a reservation: no second one).
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS refund_sent_at timestamptz;
-- A credited USDT top-up: the payout whose swap takes it (NULL = not given yet).
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS swap_withdrawal_id uuid;
CREATE INDEX IF NOT EXISTS ton_transfers_usdt_free_idx ON sand_private.ton_transfers (seen_at)
  WHERE currency = 'USDT' AND status = 'credited' AND swap_withdrawal_id IS NULL;

-- ------------------------------------------------------------ units

CREATE OR REPLACE FUNCTION sand_private.grain_price()
RETURNS bigint
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_price bigint;
BEGIN
  -- nanoTON again since 027
  SELECT grain_price_nanoton INTO v_price FROM sand_private.settings WHERE id = 1;
  IF v_price IS NULL THEN
    RAISE EXCEPTION 'Grain price is not set (sand_private.settings)' USING ERRCODE = '22023';
  END IF;
  RETURN v_price;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.grain_price() FROM PUBLIC, anon, authenticated;

-- micro-USDT -> nanoTON at the switch-back rate (USD per TON), rounded down.
CREATE OR REPLACE FUNCTION sand_private.switchback_to_nano(p_micro numeric)
RETURNS bigint
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.floor(p_micro * 1000 / s.ton_usd_switchback_rate)::bigint
  FROM sand_private.settings AS s WHERE s.id = 1;
$$;

REVOKE ALL ON FUNCTION sand_private.switchback_to_nano(numeric) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ ledger functions (TON by default)

DROP FUNCTION IF EXISTS sand_private.ledger_credit(uuid, text, bigint, text, text);
DROP FUNCTION IF EXISTS sand_private.ledger_debit(uuid, text, bigint, text, text);

CREATE FUNCTION sand_private.ledger_credit(
  p_account uuid, p_type text, p_amount bigint, p_reference text, p_currency text DEFAULT 'TON')
RETURNS bigint
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_balance bigint;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 OR p_type IN ('buy_grains', 'withdrawal', 'currency_switch')
     OR p_currency IS NULL OR p_currency NOT IN ('TON', 'USDT') THEN
    RAISE EXCEPTION 'Invalid credit' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM sand_private.accounts WHERE id = p_account FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown account' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (SELECT 1 FROM sand_private.ton_ledger WHERE entry_type = p_type AND reference = p_reference) THEN
    RETURN NULL;
  END IF;

  IF p_currency = 'USDT' THEN
    UPDATE sand_private.accounts
    SET usdt_balance = usdt_balance + p_amount, updated_at = pg_catalog.clock_timestamp()
    WHERE id = p_account
    RETURNING usdt_balance INTO v_balance;
  ELSE
    UPDATE sand_private.accounts
    SET ton_balance = ton_balance + p_amount, updated_at = pg_catalog.clock_timestamp()
    WHERE id = p_account
    RETURNING ton_balance INTO v_balance;
  END IF;

  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, reference, currency)
  VALUES (p_account, p_type, p_amount, v_balance, p_reference, p_currency);

  RETURN v_balance;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.ledger_credit(uuid, text, bigint, text, text) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION sand_private.ledger_debit(
  p_account uuid, p_type text, p_amount bigint, p_reference text, p_currency text DEFAULT 'TON')
RETURNS bigint
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_balance bigint;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 OR p_type IS NULL OR p_type NOT IN ('withdrawal', 'withdrawal_fee')
     OR p_currency IS NULL OR p_currency NOT IN ('TON', 'USDT') THEN
    RAISE EXCEPTION 'Invalid debit' USING ERRCODE = '22023';
  END IF;

  SELECT CASE WHEN p_currency = 'USDT' THEN usdt_balance ELSE ton_balance END INTO v_balance
  FROM sand_private.accounts WHERE id = p_account FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown account' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (SELECT 1 FROM sand_private.ton_ledger WHERE entry_type = p_type AND reference = p_reference) THEN
    RETURN NULL;
  END IF;

  IF v_balance < p_amount THEN
    RAISE SQLSTATE 'PT402' USING MESSAGE = 'Not enough money', HINT = 'INSUFFICIENT_BALANCE';
  END IF;

  IF p_currency = 'USDT' THEN
    UPDATE sand_private.accounts
    SET usdt_balance = usdt_balance - p_amount, updated_at = pg_catalog.clock_timestamp()
    WHERE id = p_account
    RETURNING usdt_balance INTO v_balance;
  ELSE
    UPDATE sand_private.accounts
    SET ton_balance = ton_balance - p_amount, updated_at = pg_catalog.clock_timestamp()
    WHERE id = p_account
    RETURNING ton_balance INTO v_balance;
  END IF;

  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, reference, currency)
  VALUES (p_account, p_type, -p_amount, v_balance, p_reference, p_currency);

  RETURN v_balance;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.ledger_debit(uuid, text, bigint, text, text) FROM PUBLIC, anon, authenticated;

-- The whole USDT balance of a profile into TON at the switch-back rate (part 2).
-- Returns the nanoTON credited, 0 when there was no USDT, NULL when this
-- reference was converted before.
CREATE OR REPLACE FUNCTION sand_private.convert_usdt_to_ton(p_account uuid, p_reference text)
RETURNS bigint
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_usdt bigint;
  v_usdt_withdrawable bigint;
  v_total bigint;
  v_winnings bigint;
  v_ton bigint;
BEGIN
  IF p_reference IS NULL OR pg_catalog.char_length(p_reference) NOT BETWEEN 1 AND 190 THEN
    RAISE EXCEPTION 'Invalid reference' USING ERRCODE = '22023';
  END IF;
  SELECT usdt_balance, ton_balance INTO v_usdt, v_ton FROM sand_private.accounts WHERE id = p_account FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown account' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM sand_private.ton_ledger WHERE entry_type = 'currency_switch' AND reference = p_reference || ':USDT') THEN
    RETURN NULL;
  END IF;
  IF v_usdt = 0 THEN
    RETURN 0;
  END IF;

  -- What of it was withdrawable USDT winnings (026's rule, in USDT).
  v_usdt_withdrawable := GREATEST(0, LEAST(v_usdt,
    COALESCE((SELECT pg_catalog.sum(l.amount) FROM sand_private.ton_ledger AS l
              WHERE l.account_id = p_account AND l.currency = 'USDT' AND l.entry_type IN ('winnings', 'converted_winnings')), 0)
    - COALESCE((SELECT pg_catalog.sum(w.amount) FROM sand_private.withdrawals AS w
                WHERE w.account_id = p_account AND w.currency = 'USDT' AND w.status IN ('requested', 'sent')), 0)))::bigint;
  v_total := sand_private.switchback_to_nano(v_usdt);
  v_winnings := LEAST(sand_private.switchback_to_nano(v_usdt_withdrawable), v_total);

  UPDATE sand_private.accounts
  SET usdt_balance = 0, updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_account;
  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, reference, currency)
  VALUES (p_account, 'currency_switch', -v_usdt, 0, p_reference || ':USDT', 'USDT');

  IF v_winnings > 0 THEN
    v_ton := v_ton + v_winnings;
    UPDATE sand_private.accounts SET ton_balance = v_ton WHERE id = p_account;
    INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, reference, currency)
    VALUES (p_account, 'converted_winnings', v_winnings, v_ton, p_reference, 'TON');
  END IF;
  IF v_total - v_winnings > 0 THEN
    v_ton := v_ton + (v_total - v_winnings);
    UPDATE sand_private.accounts SET ton_balance = v_ton WHERE id = p_account;
    INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, reference, currency)
    VALUES (p_account, 'currency_switch', v_total - v_winnings, v_ton, p_reference || ':TON', 'TON');
  END IF;
  RETURN v_total;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.convert_usdt_to_ton(uuid, text) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ guards (025/026, extended)

CREATE OR REPLACE FUNCTION sand_private.money_call_ok(p_context text, p_writers text[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  WITH frames AS (
    SELECT pg_catalog.substring(line, '^\S+ function "?([^ ("]+)') AS name
    FROM pg_catalog.regexp_split_to_table(COALESCE(p_context, ''), E'\n') AS line
    WHERE line ~ '^\S+ function '
  )
  SELECT COALESCE(pg_catalog.bool_and(name = ANY (ARRAY[
           'sand_private.ton_ledger_guard', 'sand_private.ton_balance_guard', 'sand_private.grain_balance_guard',
           'sand_private.ledger_credit', 'sand_private.ledger_debit', 'sand_private.credit_grains',
           'sand_private.settle_round', 'sand_private.pay_round_manually',
           'sand_private.convert_ton_to_usdt', 'sand_private.convert_usdt_to_ton', 'sand_private.apply_incoming',
           'sand_private.reject_withdrawal', 'sand_private.create_payout_request',
           'sand_private.settings_guard', 'sand_private.note_ton_usd_rate', 'public.update_ton_usd_rate',
           'public.buy_grains', 'public.throw_grain', 'public.bot_throw',
           'public.confirm_ton_transfers', 'public.confirm_stars_payment', 'public.confirm_payment',
           'public.grant_test_coins', 'public.request_withdrawal', 'public.admin_reject_withdrawal'
         ])), false)
     AND COALESCE(pg_catalog.bool_or(name = ANY (p_writers)), false)
  FROM frames;
$$;

REVOKE ALL ON FUNCTION sand_private.money_call_ok(text, text[]) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION sand_private.ton_ledger_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_context text;
BEGIN
  IF TG_OP = 'INSERT' AND TG_TABLE_NAME = 'ton_ledger' THEN
    GET DIAGNOSTICS v_context = PG_CONTEXT;
    IF sand_private.money_call_ok(v_context, ARRAY[
         'sand_private.ledger_credit', 'sand_private.ledger_debit', 'sand_private.convert_ton_to_usdt',
         'sand_private.convert_usdt_to_ton', 'public.buy_grains', 'public.bot_throw']) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'ton_ledger: entries are written only by the game''s ledger functions'
      USING ERRCODE = '42501';
  END IF;
  RAISE EXCEPTION '%.%: % is not allowed, the money journal is final', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION sand_private.ton_ledger_guard() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION sand_private.ton_balance_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_context text;
BEGIN
  IF (TG_OP = 'INSERT' AND (NEW.ton_balance <> 0 OR NEW.usdt_balance <> 0))
     OR (TG_OP = 'UPDATE' AND (NEW.ton_balance IS DISTINCT FROM OLD.ton_balance
                               OR NEW.usdt_balance IS DISTINCT FROM OLD.usdt_balance
                               OR NEW.id IS DISTINCT FROM OLD.id))
     OR (TG_OP = 'DELETE' AND (OLD.ton_balance <> 0 OR OLD.usdt_balance <> 0)) THEN
    GET DIAGNOSTICS v_context = PG_CONTEXT;
    IF NOT sand_private.money_call_ok(v_context, ARRAY[
         'sand_private.ledger_credit', 'sand_private.ledger_debit', 'sand_private.convert_ton_to_usdt',
         'sand_private.convert_usdt_to_ton', 'public.buy_grains', 'public.bot_throw']) THEN
      RAISE EXCEPTION 'accounts balances change only through the ledger (sand_private.ledger_credit / ledger_debit)'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.ton_balance_guard() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ withdrawable, profile

CREATE OR REPLACE FUNCTION sand_private.withdrawable(p_account uuid)
RETURNS bigint
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  -- nanoTON. Counted from 027 on (settings.ton_epoch_at): TON winnings and
  -- converted winnings, plus TON that came back from a withdrawal requested
  -- before 027, minus TON withdrawals requested since 027 (requested or sent).
  SELECT GREATEST(0, LEAST(
    a.ton_balance,
    COALESCE((SELECT pg_catalog.sum(l.amount) FROM sand_private.ton_ledger AS l
              WHERE l.account_id = a.id AND l.currency = 'TON' AND l.created_at >= s.ton_epoch_at
                AND (l.entry_type IN ('winnings', 'converted_winnings')
                     OR (l.entry_type = 'withdrawal_return' AND EXISTS (
                           SELECT 1 FROM sand_private.withdrawals AS o
                           WHERE 'withdrawal:' || o.id::text = l.reference AND o.created_at < s.ton_epoch_at)))), 0)
    - COALESCE((SELECT pg_catalog.sum(w.amount) FROM sand_private.withdrawals AS w
                WHERE w.account_id = a.id AND w.currency = 'TON' AND w.created_at >= s.ton_epoch_at
                  AND w.status IN ('requested', 'sent')), 0)
  ))::bigint
  FROM sand_private.accounts AS a
  CROSS JOIN sand_private.settings AS s
  WHERE a.id = p_account AND s.id = 1;
$$;

REVOKE ALL ON FUNCTION sand_private.withdrawable(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION sand_private.withdrawal_json(p_withdrawal sand_private.withdrawals)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'id', p_withdrawal.id,
    -- 'withdrawal' (the player asked) or 'payout' (made at the round's end)
    'kind', p_withdrawal.kind,
    'round_id', p_withdrawal.round_id,
    'currency', p_withdrawal.currency,
    -- in the currency's unit: nanoTON (micro-USDT for a request made in 026's time)
    'amount', p_withdrawal.amount::text,
    'amount_to_send', p_withdrawal.amount_to_send::text,
    'fee', p_withdrawal.fee::text,
    'destination', p_withdrawal.destination,
    'status', p_withdrawal.status,
    'tx_hash', p_withdrawal.tx_hash,
    -- a 026 USDT request paid in TON by mistake: the TON that left
    'paid_ton', p_withdrawal.paid_ton_nanoton::text,
    'created_at', p_withdrawal.created_at,
    'decided_at', p_withdrawal.decided_at
  );
$$;

REVOKE ALL ON FUNCTION sand_private.withdrawal_json(sand_private.withdrawals) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION sand_private.withdrawals_state(p_account uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'withdrawable_nanoton', sand_private.withdrawable(p_account)::text,
    'fee_nanoton', (SELECT s.withdraw_fee_nanoton::text FROM sand_private.settings AS s WHERE s.id = 1),
    'min_nanoton', (SELECT GREATEST(s.withdraw_min_nanoton, s.withdraw_fee_nanoton + 1)::text FROM sand_private.settings AS s WHERE s.id = 1),
    'ton_balance', (SELECT a.ton_balance::text FROM sand_private.accounts AS a WHERE a.id = p_account),
    'wallet', (SELECT i.subject FROM sand_private.account_identities AS i
               WHERE i.account_id = p_account AND i.provider = 'ton'),
    'items', COALESCE((
      SELECT pg_catalog.jsonb_agg(sand_private.withdrawal_json(w) ORDER BY w.created_at DESC)
      FROM sand_private.withdrawals AS w
      WHERE w.id IN (SELECT n.id FROM sand_private.withdrawals AS n
                     WHERE n.account_id = p_account ORDER BY n.created_at DESC LIMIT 20)
    ), '[]'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION sand_private.withdrawals_state(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION sand_private.profile_json(p_account uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN a.id IS NULL THEN pg_catalog.jsonb_build_object('signed_in', false)
  ELSE pg_catalog.jsonb_build_object(
    'signed_in', true,
    'nickname', a.nickname,
    -- nanoTON as text (bigint).
    'ton_balance', a.ton_balance::text,
    'grain_balance', COALESCE((SELECT g.balance FROM sand_private.grain_balances AS g WHERE g.account_id = a.id), 0),
    'identities', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('provider', i.provider, 'label', i.label) ORDER BY i.provider)
      FROM sand_private.account_identities AS i
      WHERE i.account_id = a.id
    ), '[]'::jsonb)
  ) END
  FROM (SELECT p_account AS wanted) AS w
  LEFT JOIN sand_private.accounts AS a ON a.id = w.wanted;
$$;

REVOKE ALL ON FUNCTION sand_private.profile_json(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_my_balances()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE WHEN s.account_id IS NULL THEN
    pg_catalog.jsonb_build_object('signed_in', false, 'ton_balance', '0', 'grain_balance', 0)
  ELSE pg_catalog.jsonb_build_object(
    'signed_in', true,
    'ton_balance', (SELECT a.ton_balance::text FROM sand_private.accounts AS a WHERE a.id = s.account_id),
    'grain_balance', COALESCE((SELECT g.balance FROM sand_private.grain_balances AS g WHERE g.account_id = s.account_id), 0)
  ) END
  FROM (SELECT auth.uid() AS user_id) AS me
  LEFT JOIN sand_private.account_sessions AS s ON s.user_id = me.user_id;
$$;

-- ------------------------------------------------------------ buying and throwing

CREATE OR REPLACE FUNCTION public.buy_grains(p_request_id uuid, p_grains integer, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid;
  v_balance bigint;
  v_price bigint;
  v_cost bigint;
  v_entry sand_private.ton_ledger%ROWTYPE;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  v_account := sand_private.require_account(auth.uid());

  IF p_request_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Valid request_id required', HINT = 'INVALID_REQUEST_ID';
  END IF;
  IF p_grains IS NULL OR p_grains < 1 OR p_grains > 1000 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'grains must be from 1 to 1000', HINT = 'INVALID_GRAINS';
  END IF;

  SELECT ton_balance INTO v_balance FROM sand_private.accounts WHERE id = v_account FOR UPDATE;

  SELECT * INTO v_entry
  FROM sand_private.ton_ledger
  WHERE entry_type = 'buy_grains' AND reference = p_request_id::text;

  IF FOUND THEN
    IF v_entry.account_id <> v_account THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'request_id already used', HINT = 'REQUEST_ID_REUSED';
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'replayed', true,
      'grains', v_entry.grains,
      'currency', v_entry.currency,
      'cost', (-v_entry.amount)::text,
      'ton_balance', v_balance::text,
      'grain_balance', COALESCE((SELECT balance FROM sand_private.grain_balances WHERE account_id = v_account), 0)
    );
  END IF;

  v_price := sand_private.grain_price();
  v_cost := p_grains::bigint * v_price;
  IF v_balance < v_cost THEN
    RAISE SQLSTATE 'PT402' USING
      MESSAGE = 'Not enough money',
      HINT = 'INSUFFICIENT_BALANCE',
      DETAIL = pg_catalog.jsonb_build_object('ton_balance', v_balance::text, 'cost_nanoton', v_cost::text)::text;
  END IF;

  UPDATE sand_private.accounts
  SET ton_balance = ton_balance - v_cost,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = v_account
    AND ton_balance >= v_cost
  RETURNING ton_balance INTO v_balance;

  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT402' USING MESSAGE = 'Not enough money', HINT = 'INSUFFICIENT_BALANCE';
  END IF;

  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, grains, reference, currency)
  VALUES (v_account, 'buy_grains', -v_cost, v_balance, p_grains, p_request_id::text, 'TON');

  PERFORM sand_private.credit_grains(v_account, p_grains);

  RETURN pg_catalog.jsonb_build_object(
    'replayed', false,
    'grains', p_grains,
    'currency', 'TON',
    'cost', v_cost::text,
    'grain_price', v_price::text,
    'ton_balance', v_balance::text,
    'grain_balance', (SELECT balance FROM sand_private.grain_balances WHERE account_id = v_account)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.bot_throw(p_nickname text, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid;
  v_ended timestamptz;
  v_price bigint;
  v_balance bigint;
  v_request uuid := pg_catalog.gen_random_uuid();
  v_result jsonb;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  IF p_nickname IS NULL OR p_nickname NOT IN ('lexa_ton', 'marina.k', 'Тёмный_Лорд', 'kris', 'дед_инсайд', 'sasha_k', 'vovan228') THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Unknown bot', HINT = 'INVALID_NICKNAME';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(73819, 1);

  IF NOT EXISTS (SELECT 1 FROM public.rounds WHERE status = 'open') THEN
    RETURN pg_catalog.jsonb_build_object('thrown', false, 'reason', 'no_open_round');
  END IF;
  SELECT ended_at INTO v_ended FROM public.rounds WHERE status = 'tipped' ORDER BY id DESC LIMIT 1;
  IF v_ended IS NOT NULL AND v_ended > pg_catalog.clock_timestamp() - interval '20 seconds' THEN
    RETURN pg_catalog.jsonb_build_object('thrown', false, 'reason', 'tipping');
  END IF;

  SELECT account_id INTO v_account FROM sand_private.test_bots WHERE nickname = p_nickname;
  IF NOT FOUND THEN
    v_account := pg_catalog.gen_random_uuid();
    INSERT INTO sand_private.accounts (id, nickname) VALUES (v_account, p_nickname);
    INSERT INTO sand_private.test_bots (nickname, account_id) VALUES (p_nickname, v_account);
  ELSE
    UPDATE sand_private.accounts
    SET nickname = p_nickname,
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = v_account
      AND nickname IS DISTINCT FROM p_nickname;
  END IF;

  -- Test TON for one grain, only when the balance (e.g. winnings) is short.
  v_price := sand_private.grain_price();
  SELECT ton_balance INTO v_balance FROM sand_private.accounts WHERE id = v_account FOR UPDATE;
  IF v_balance < v_price THEN
    PERFORM sand_private.ledger_credit(v_account, 'test_credit', v_price, 'bot:' || v_request::text, 'TON');
  END IF;

  UPDATE sand_private.accounts
  SET ton_balance = ton_balance - v_price,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = v_account
    AND ton_balance >= v_price
  RETURNING ton_balance INTO v_balance;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT402' USING MESSAGE = 'Not enough money', HINT = 'INSUFFICIENT_BALANCE';
  END IF;
  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, grains, reference, currency)
  VALUES (v_account, 'buy_grains', -v_price, v_balance, 1, v_request::text, 'TON');
  PERFORM sand_private.credit_grains(v_account, 1);

  UPDATE sand_private.grain_balances
  SET balance = balance - 1,
      updated_at = pg_catalog.clock_timestamp()
  WHERE account_id = v_account
    AND balance > 0;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT402' USING MESSAGE = 'No grains left';
  END IF;

  v_result := sand_private.place_grain(v_account, v_request, v_account, false);

  INSERT INTO sand_private.grain_owners (grain_id, account_id)
  SELECT g.id, v_account
  FROM public.grains AS g
  WHERE g.round_id = (v_result ->> 'round_id')::bigint
    AND g.number = (v_result ->> 'grain_number')::integer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Thrown grain not found' USING ERRCODE = 'P0002';
  END IF;

  IF (v_result ->> 'round_closed')::boolean IS TRUE THEN
    PERFORM sand_private.settle_round((v_result ->> 'round_id')::bigint);
  END IF;

  RETURN v_result || pg_catalog.jsonb_build_object('thrown', true, 'nickname', p_nickname);
END;
$$;

-- ------------------------------------------------------------ payouts (part 5)

-- The credited USDT top-ups a payout no longer takes (rejected, or sent with
-- no swap on the way): free for the next payout. Not while a swap of it may
-- still land (reserved and not cleared).
CREATE OR REPLACE FUNCTION sand_private.release_usdt(p_withdrawal_id uuid)
RETURNS void
LANGUAGE sql
SET search_path = ''
AS $$
  UPDATE sand_private.ton_transfers AS t
  SET swap_withdrawal_id = NULL
  FROM sand_private.withdrawals AS w
  WHERE w.id = p_withdrawal_id AND t.swap_withdrawal_id = w.id
    AND w.swap_tx_hash IS NULL AND w.swap_sent_at IS NULL;
$$;

REVOKE ALL ON FUNCTION sand_private.release_usdt(uuid) FROM PUBLIC, anon, authenticated;

-- The winner's payout request (TON, to the profile's linked wallet), made with
-- the credit. No linked wallet (or a test sign-in's): NULL, the prize stays on
-- the balance. The full prize leaves the balance like a withdrawal: 'withdrawal'
-- (prize − fee) and 'withdrawal_fee' (the game's network fee).
CREATE OR REPLACE FUNCTION sand_private.create_payout_request(p_round_id bigint, p_account uuid, p_prize bigint)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_wallet text;
  v_linked_at timestamptz;
  v_fee bigint := (SELECT withdraw_fee_nanoton FROM sand_private.settings WHERE id = 1);
  v_id uuid := pg_catalog.gen_random_uuid();
BEGIN
  IF p_prize IS NULL OR p_prize <= v_fee THEN
    RETURN NULL;
  END IF;
  SELECT subject, linked_at INTO v_wallet, v_linked_at
  FROM sand_private.account_identities
  WHERE account_id = p_account AND provider = 'ton' AND subject ~ '^-?[0-9]+:[0-9a-f]{64}$';
  IF v_wallet IS NULL OR EXISTS (SELECT 1 FROM sand_private.withdrawals WHERE round_id = p_round_id AND kind = 'payout') THEN
    RETURN NULL;
  END IF;
  INSERT INTO sand_private.withdrawals (id, account_id, amount, fee, amount_to_send, currency, destination, wallet_linked_at,
    kind, round_id, usdt_micro)
  VALUES (v_id, p_account, p_prize, v_fee, p_prize - v_fee, 'TON', v_wallet, v_linked_at,
    'payout', p_round_id, 0);
  -- «USDT of the round»: every credited USDT top-up no payout has taken yet.
  UPDATE sand_private.ton_transfers SET swap_withdrawal_id = v_id
  WHERE currency = 'USDT' AND status = 'credited' AND swap_withdrawal_id IS NULL;
  UPDATE sand_private.withdrawals
  SET usdt_micro = (SELECT COALESCE(pg_catalog.sum(value), 0)::bigint FROM sand_private.ton_transfers WHERE swap_withdrawal_id = v_id)
  WHERE id = v_id;
  PERFORM sand_private.ledger_debit(p_account, 'withdrawal', p_prize - v_fee, 'withdrawal:' || v_id::text, 'TON');
  IF v_fee > 0 THEN
    PERFORM sand_private.ledger_debit(p_account, 'withdrawal_fee', v_fee, 'withdrawal:' || v_id::text, 'TON');
  END IF;
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.create_payout_request(bigint, uuid, bigint) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION sand_private.settle_round(p_round_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_round public.rounds%ROWTYPE;
  v_payout sand_private.round_payouts%ROWTYPE;
  v_grain_id bigint;
  v_owner uuid;
  v_source text;
  v_pot bigint;
  v_commission bigint;
  v_winnings bigint;
  v_prize_ton bigint;
  v_credited bigint;
  v_note text;
  v_request uuid;
BEGIN
  SELECT * INTO v_round FROM public.rounds WHERE id = p_round_id FOR UPDATE;
  IF NOT FOUND OR v_round.status <> 'tipped' OR v_round.winner_grain IS NULL THEN
    RAISE EXCEPTION 'Round % is not finished', p_round_id USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_payout FROM sand_private.round_payouts WHERE round_id = p_round_id;
  IF FOUND THEN
    RETURN pg_catalog.to_jsonb(v_payout) || pg_catalog.jsonb_build_object('replayed', true);
  END IF;

  v_pot := v_round.grain_count::bigint * v_round.grain_price;
  v_commission := v_pot * v_round.commission_percent / 100;
  v_winnings := v_pot - v_commission;
  -- A USDT round (026's time) finished now: paid in TON at the switch-back rate.
  v_prize_ton := CASE WHEN v_round.currency = 'USDT' THEN sand_private.switchback_to_nano(v_winnings) ELSE v_winnings END;

  SELECT g.id, o.account_id, o.source INTO v_grain_id, v_owner, v_source
  FROM public.grains AS g
  LEFT JOIN sand_private.grain_owners AS o ON o.grain_id = g.id
  WHERE g.round_id = p_round_id AND g.number = v_round.winner_grain;

  IF v_owner IS NULL THEN
    v_note := CASE WHEN v_grain_id IS NULL THEN 'winning grain not found' ELSE 'winning grain has no owner' END;
  ELSIF v_source IS DISTINCT FROM 'throw' THEN
    v_note := 'winning grain owner is only a guess (' || COALESCE(v_source, 'unknown') || '): profile '
      || v_owner::text || '; check, then sand_private.pay_round_manually';
  ELSE
    BEGIN
      v_credited := sand_private.ledger_credit(v_owner, 'winnings', v_prize_ton, 'round:' || p_round_id::text, 'TON');
      IF v_credited IS NULL THEN
        v_note := 'winnings for this round are already in the ledger';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_note := pg_catalog.left('payout failed: ' || SQLSTATE || ' ' || SQLERRM, 500);
    END;
  END IF;

  INSERT INTO sand_private.round_payouts (
    round_id, winner_grain, grain_id, account_id, pot, commission_percent,
    winnings, commission, status, note, paid_at, currency, usdt_micro
  )
  VALUES (
    p_round_id, v_round.winner_grain, v_grain_id,
    CASE WHEN v_note IS NULL THEN v_owner END,
    v_pot, v_round.commission_percent, v_winnings, v_commission,
    CASE WHEN v_note IS NULL THEN 'paid' ELSE 'needs_review' END,
    v_note,
    CASE WHEN v_note IS NULL THEN pg_catalog.clock_timestamp() END,
    v_round.currency,
    0
  )
  RETURNING * INTO v_payout;

  -- The payout request to the winner's wallet (part 5). Never fails the throw:
  -- without it the prize simply stays on the balance.
  IF v_note IS NULL THEN
    BEGIN
      v_request := sand_private.create_payout_request(p_round_id, v_owner, v_prize_ton);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'round %: payout request not made (%: %); the prize stays on the balance', p_round_id, SQLSTATE, SQLERRM;
      v_request := NULL;
    END;
    IF v_request IS NOT NULL THEN
      UPDATE sand_private.round_payouts SET usdt_micro = (SELECT usdt_micro FROM sand_private.withdrawals WHERE id = v_request)
      WHERE round_id = p_round_id RETURNING * INTO v_payout;
    END IF;
  END IF;

  RETURN pg_catalog.to_jsonb(v_payout) || pg_catalog.jsonb_build_object('replayed', false, 'payout_request', v_request);
END;
$$;

REVOKE ALL ON FUNCTION sand_private.settle_round(bigint) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION sand_private.pay_round_manually(p_round_id bigint, p_account uuid, p_note text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_payout sand_private.round_payouts%ROWTYPE;
  v_prize bigint;
  v_request uuid;
BEGIN
  SELECT * INTO v_payout FROM sand_private.round_payouts WHERE round_id = p_round_id FOR UPDATE;
  IF NOT FOUND OR v_payout.status <> 'needs_review' THEN
    RAISE EXCEPTION 'Round % has no payout waiting for review', p_round_id USING ERRCODE = '22023';
  END IF;
  -- Old rounds in USDT: TON at the switch-back rate. TON rounds: as they are.
  v_prize := CASE WHEN v_payout.currency = 'USDT' THEN sand_private.switchback_to_nano(v_payout.winnings) ELSE v_payout.winnings END;
  IF sand_private.ledger_credit(p_account, 'winnings', v_prize, 'round:' || p_round_id::text, 'TON') IS NULL THEN
    RAISE EXCEPTION 'Winnings of round % are already in the ledger', p_round_id USING ERRCODE = '22023';
  END IF;
  UPDATE sand_private.round_payouts
  SET status = 'paid',
      account_id = p_account,
      paid_at = pg_catalog.clock_timestamp(),
      note = pg_catalog.left(COALESCE(p_note, 'paid by hand') || ' (was: ' || COALESCE(note, '') || ')', 500)
  WHERE round_id = p_round_id
  RETURNING * INTO v_payout;
  BEGIN
    v_request := sand_private.create_payout_request(p_round_id, p_account, v_prize);
  EXCEPTION WHEN OTHERS THEN
    v_request := NULL;
  END;
  RETURN pg_catalog.to_jsonb(v_payout) || pg_catalog.jsonb_build_object('payout_request', v_request);
END;
$$;

REVOKE ALL ON FUNCTION sand_private.pay_round_manually(bigint, uuid, text) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ top-ups

DROP FUNCTION IF EXISTS public.create_topup(uuid, text, numeric, bigint, text);

-- p_provider 'ton': p_amount nanoTON (≥ settings.topup_min_nanoton); 'usdt':
-- p_amount micro-USDT (credited as TON at the rate when it arrives; the Worker
-- checks it is worth the minimum now); 'stars': p_amount stars, p_credit_nanoton
-- must be exactly stars × settings.star_price_nanoton.
CREATE FUNCTION public.create_topup(
  p_payment_id uuid, p_provider text, p_amount numeric, p_credit_nanoton bigint, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_account uuid;
  v_settings sand_private.settings%ROWTYPE;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  v_account := sand_private.require_account(v_user);
  SELECT * INTO v_settings FROM sand_private.settings WHERE id = 1;

  IF p_payment_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Missing payment ID', HINT = 'INVALID_PAYMENT_ID';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM sand_private.payments
      WHERE (account_id = v_account OR user_id = v_user) AND status = 'created'
        AND created_at > pg_catalog.clock_timestamp() - interval '1 hour') >= 20 THEN
    RAISE SQLSTATE 'PT429' USING MESSAGE = 'Too many unpaid top-ups', HINT = 'TOO_MANY_PAYMENTS';
  END IF;

  IF p_provider = 'ton' THEN
    IF p_amount IS NULL OR p_amount < v_settings.topup_min_nanoton OR p_amount > 10000000000000 OR p_amount <> pg_catalog.trunc(p_amount) THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid amount', HINT = 'INVALID_AMOUNT';
    END IF;
    INSERT INTO sand_private.payments (id, user_id, account_id, kind, provider, currency, amount)
    VALUES (p_payment_id, v_user, v_account, 'topup', 'ton', 'TON', p_amount);
  ELSIF p_provider = 'usdt' THEN
    IF p_amount IS NULL OR p_amount < 1 OR p_amount > 100000000000 OR p_amount <> pg_catalog.trunc(p_amount) THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid amount', HINT = 'INVALID_AMOUNT';
    END IF;
    INSERT INTO sand_private.payments (id, user_id, account_id, kind, provider, currency, amount)
    VALUES (p_payment_id, v_user, v_account, 'topup', 'usdt', 'USDT', p_amount);
  ELSIF p_provider = 'stars' THEN
    IF p_amount IS NULL OR p_amount < 1 OR p_amount > 100000 OR p_amount <> pg_catalog.trunc(p_amount)
       OR p_credit_nanoton IS NULL OR p_credit_nanoton <> p_amount * v_settings.star_price_nanoton THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid amount', HINT = 'INVALID_AMOUNT';
    END IF;
    INSERT INTO sand_private.payments (id, user_id, account_id, kind, provider, currency, amount, credit_nanoton)
    VALUES (p_payment_id, v_user, v_account, 'topup', 'stars', 'XTR', p_amount, p_credit_nanoton);
  ELSE
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Unknown provider', HINT = 'INVALID_PROVIDER';
  END IF;

  RETURN pg_catalog.jsonb_build_object('payment_id', p_payment_id, 'status', 'created');
END;
$$;

REVOKE ALL ON FUNCTION public.create_topup(uuid, text, numeric, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_topup(uuid, text, numeric, bigint, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.confirm_stars_payment(p_payment_id uuid, p_charge_id text, p_stars integer, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payment sand_private.payments%ROWTYPE;
  v_credit bigint;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  IF p_charge_id IS NULL OR pg_catalog.char_length(p_charge_id) NOT BETWEEN 1 AND 128 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid charge id', HINT = 'INVALID_CHARGE';
  END IF;

  SELECT * INTO v_payment
  FROM sand_private.payments
  WHERE id = p_payment_id AND provider = 'stars'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('found', false, 'applied', false);
  END IF;

  IF v_payment.status = 'paid' OR EXISTS (
    SELECT 1 FROM sand_private.payments WHERE provider = 'stars' AND provider_ref = p_charge_id
  ) THEN
    RETURN pg_catalog.jsonb_build_object('found', true, 'applied', false,
      'replayed', v_payment.provider_ref IS NOT DISTINCT FROM p_charge_id);
  END IF;

  IF p_stars IS NULL OR v_payment.amount <> p_stars THEN
    RETURN pg_catalog.jsonb_build_object('found', true, 'applied', false, 'mismatch', true);
  END IF;

  -- TON as promised (before 026 and since 027); an invoice of 026's time promised
  -- USDT: paid in TON at the switch-back rate.
  v_credit := COALESCE(v_payment.credit_nanoton, sand_private.switchback_to_nano(v_payment.credit_micro));
  IF v_credit IS NULL OR v_credit <= 0 THEN
    RETURN pg_catalog.jsonb_build_object('found', true, 'applied', false, 'mismatch', true);
  END IF;

  UPDATE sand_private.payments
  SET status = 'paid',
      provider_ref = p_charge_id,
      received = p_stars,
      ton_credited = v_credit,
      paid_at = pg_catalog.clock_timestamp()
  WHERE id = v_payment.id;

  PERFORM sand_private.ledger_credit(v_payment.account_id, 'topup_stars', v_credit, 'stars:' || p_charge_id, 'TON');

  RETURN pg_catalog.jsonb_build_object('found', true, 'applied', true);
END;
$$;

DROP FUNCTION IF EXISTS public.grant_test_coins(uuid, bigint, text);

CREATE FUNCTION public.grant_test_coins(p_request_id uuid, p_amount_nanoton bigint, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid;
  v_balance bigint;
  v_owner uuid;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  v_account := sand_private.require_account(auth.uid());

  IF p_request_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Valid request_id required', HINT = 'INVALID_REQUEST_ID';
  END IF;
  IF p_amount_nanoton IS NULL OR p_amount_nanoton <= 0 OR p_amount_nanoton > 10000000000 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Test top-up: from 0 to 10 TON', HINT = 'INVALID_AMOUNT';
  END IF;

  v_balance := sand_private.ledger_credit(v_account, 'test_credit', p_amount_nanoton, 'test:' || p_request_id::text, 'TON');
  IF v_balance IS NULL THEN
    SELECT account_id INTO v_owner FROM sand_private.ton_ledger
    WHERE entry_type = 'test_credit' AND reference = 'test:' || p_request_id::text;
    IF v_owner IS DISTINCT FROM v_account THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'request_id already used', HINT = 'REQUEST_ID_REUSED';
    END IF;
    SELECT ton_balance INTO v_balance FROM sand_private.accounts WHERE id = v_account;
    RETURN pg_catalog.jsonb_build_object('replayed', true, 'credited_nanoton', p_amount_nanoton::text, 'ton_balance', v_balance::text);
  END IF;

  RETURN pg_catalog.jsonb_build_object('replayed', false, 'credited_nanoton', p_amount_nanoton::text, 'ton_balance', v_balance::text);
END;
$$;

REVOKE ALL ON FUNCTION public.grant_test_coins(uuid, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.grant_test_coins(uuid, bigint, text) TO authenticated;

-- ------------------------------------------------------------ withdrawals

DROP FUNCTION IF EXISTS public.request_withdrawal(uuid, bigint, text, bigint);

CREATE FUNCTION public.request_withdrawal(p_request_id uuid, p_amount_nanoton bigint, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid;
  v_existing sand_private.withdrawals%ROWTYPE;
  v_wallet text;
  v_linked_at timestamptz;
  v_withdrawable bigint;
  v_fee bigint := (SELECT withdraw_fee_nanoton FROM sand_private.settings WHERE id = 1);
  -- The player always gets something: the minimum is above the fee.
  v_min bigint := (SELECT GREATEST(withdraw_min_nanoton, withdraw_fee_nanoton + 1) FROM sand_private.settings WHERE id = 1);
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  v_account := sand_private.require_account(auth.uid());

  IF p_request_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Valid request_id required', HINT = 'INVALID_REQUEST_ID';
  END IF;

  PERFORM 1 FROM sand_private.accounts WHERE id = v_account FOR UPDATE;

  SELECT * INTO v_existing FROM sand_private.withdrawals WHERE id = p_request_id;
  IF FOUND THEN
    IF v_existing.account_id <> v_account THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'request_id already used', HINT = 'REQUEST_ID_REUSED';
    END IF;
    RETURN sand_private.withdrawals_state(v_account)
      || pg_catalog.jsonb_build_object('replayed', true, 'withdrawal', sand_private.withdrawal_json(v_existing));
  END IF;

  IF p_amount_nanoton IS NULL OR p_amount_nanoton < v_min OR p_amount_nanoton > 10000000000000 THEN
    RAISE SQLSTATE 'PT400' USING
      MESSAGE = 'Amount below the minimum',
      HINT = 'AMOUNT_TOO_SMALL',
      DETAIL = pg_catalog.jsonb_build_object('min_nanoton', v_min::text)::text;
  END IF;

  SELECT subject, linked_at INTO v_wallet, v_linked_at
  FROM sand_private.account_identities
  WHERE account_id = v_account AND provider = 'ton';
  IF v_wallet IS NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Link a TON wallet first', HINT = 'WALLET_REQUIRED';
  END IF;

  v_withdrawable := sand_private.withdrawable(v_account);
  IF p_amount_nanoton > v_withdrawable THEN
    RAISE SQLSTATE 'PT402' USING
      MESSAGE = 'Only winnings can be withdrawn',
      HINT = 'NOT_WITHDRAWABLE',
      DETAIL = pg_catalog.jsonb_build_object('withdrawable_nanoton', v_withdrawable::text)::text;
  END IF;

  INSERT INTO sand_private.withdrawals (id, account_id, amount, fee, amount_to_send, currency, destination, wallet_linked_at)
  VALUES (p_request_id, v_account, p_amount_nanoton, v_fee, p_amount_nanoton - v_fee, 'TON', v_wallet, v_linked_at)
  RETURNING * INTO v_existing;

  PERFORM sand_private.ledger_debit(v_account, 'withdrawal', p_amount_nanoton - v_fee, 'withdrawal:' || p_request_id::text, 'TON');
  IF v_fee > 0 THEN
    PERFORM sand_private.ledger_debit(v_account, 'withdrawal_fee', v_fee, 'withdrawal:' || p_request_id::text, 'TON');
  END IF;

  RETURN sand_private.withdrawals_state(v_account)
    || pg_catalog.jsonb_build_object('replayed', false, 'withdrawal', sand_private.withdrawal_json(v_existing));
END;
$$;

REVOKE ALL ON FUNCTION public.request_withdrawal(uuid, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_withdrawal(uuid, bigint, text) TO authenticated;

-- The reject path (owner's button, and 027 itself): the full amount back to the
-- balance in the request's currency; USDT then goes on as TON.
CREATE OR REPLACE FUNCTION sand_private.reject_withdrawal(p_withdrawal_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_withdrawal sand_private.withdrawals%ROWTYPE;
BEGIN
  SELECT * INTO v_withdrawal FROM sand_private.withdrawals WHERE id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'No such withdrawal', HINT = 'WITHDRAWAL_NOT_FOUND';
  END IF;
  IF v_withdrawal.status = 'rejected' THEN
    RETURN sand_private.withdrawal_json(v_withdrawal) || pg_catalog.jsonb_build_object('changed', false);
  END IF;
  IF v_withdrawal.status <> 'requested' THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This withdrawal is already decided', HINT = 'WITHDRAWAL_DECIDED';
  END IF;

  UPDATE sand_private.withdrawals
  SET status = 'rejected', decided_at = pg_catalog.clock_timestamp()
  WHERE id = p_withdrawal_id
  RETURNING * INTO v_withdrawal;
  PERFORM sand_private.ledger_credit(v_withdrawal.account_id, 'withdrawal_return', v_withdrawal.amount,
    'withdrawal:' || p_withdrawal_id::text, v_withdrawal.currency);
  IF v_withdrawal.currency = 'USDT' THEN
    PERFORM sand_private.convert_usdt_to_ton(v_withdrawal.account_id, 'switch-027:withdrawal:' || p_withdrawal_id::text);
  END IF;
  PERFORM sand_private.release_usdt(p_withdrawal_id);
  RETURN sand_private.withdrawal_json(v_withdrawal) || pg_catalog.jsonb_build_object('changed', true);
END;
$$;

REVOKE ALL ON FUNCTION sand_private.reject_withdrawal(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.admin_reject_withdrawal(p_withdrawal_id uuid, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  RETURN sand_private.reject_withdrawal(p_withdrawal_id);
END;
$$;

-- ------------------------------------------------------------ the scan

-- One incoming transfer, already stored: credit it to the TON balance, or say
-- why not — at once. TON 1:1; USDT at the last known reliable TON/USD rate
-- (settings.ton_usd_rate, 026), recorded with the transfer. Both must be worth
-- the minimum top-up (settings.topup_min_nanoton, or p_min_nanoton if higher).
-- USDT sent back by a STON.fi router after a failed swap of ours is not a top-up:
-- it undoes the swap mark of its payout (part 5).
CREATE OR REPLACE FUNCTION sand_private.apply_incoming(
  p_tx_hash text, p_min_micro bigint, p_min_nanoton bigint DEFAULT 100000000)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_row sand_private.ton_transfers%ROWTYPE;
  v_payment sand_private.payments%ROWTYPE;
  v_found boolean := false;
  v_account uuid;
  v_credit bigint;
  v_grains integer;
  v_status text;
  v_note text;
  v_rate numeric;
  v_rate_at timestamptz;
  v_swap uuid;
  v_min bigint := GREATEST(COALESCE(p_min_nanoton, 0), (SELECT topup_min_nanoton FROM sand_private.settings WHERE id = 1), 1);
BEGIN
  SELECT * INTO v_row FROM sand_private.ton_transfers WHERE tx_hash = p_tx_hash FOR UPDATE;
  IF NOT FOUND OR v_row.status <> 'seen' THEN
    RETURN v_row.status;
  END IF;

  -- The TON of one of our swaps (from the router's pTON wallet, should it come
  -- as a plain transfer): the game's own money, never a top-up nor a refund.
  IF v_row.currency = 'TON' AND v_row.sender IS NOT NULL AND EXISTS (
       SELECT 1 FROM sand_private.withdrawals AS w WHERE v_row.sender IN (w.swap_pton, w.swap_router)) THEN
    UPDATE sand_private.ton_transfers
    SET status = 'ignored', note = 'swap output (STON.fi), the game''s own TON', account_id = NULL
    WHERE tx_hash = v_row.tx_hash;
    RETURN 'ignored';
  END IF;

  -- USDT coming back from a STON.fi router we swapped with, or carrying one of
  -- our swap query_ids (0x4255… «BU»): a refund of our own swap — never a
  -- top-up, never offered to send «back» to the router. The swap of its
  -- payout is offered again.
  IF v_row.currency = 'USDT' AND (
       (v_row.sender IS NOT NULL AND EXISTS (SELECT 1 FROM sand_private.withdrawals AS w WHERE w.swap_router = v_row.sender))
       OR v_row.query_id BETWEEN 4779565517631340544 AND 4779565517631340544 + 4294967295) THEN
    SELECT w.id INTO v_swap FROM sand_private.withdrawals AS w
    WHERE w.swap_query_id = v_row.query_id
       OR (w.swap_router = v_row.sender AND w.swap_query_id IS NOT NULL)
    ORDER BY (w.swap_query_id = v_row.query_id) DESC NULLS LAST, w.swap_sent_at DESC NULLS LAST
    LIMIT 1;
    IF v_swap IS NOT NULL THEN
      UPDATE sand_private.withdrawals
      SET swap_tx_hash = NULL, swapped_at = NULL, swap_sent_at = NULL
      WHERE id = v_swap;
    END IF;
    UPDATE sand_private.ton_transfers
    SET status = 'ignored', account_id = NULL,
        note = 'swap refund (STON.fi)' || COALESCE(' of payout ' || v_swap::text, ', no payout matched — the USDT is back on the game wallet')
    WHERE tx_hash = v_row.tx_hash;
    RETURN 'ignored';
  END IF;

  IF v_row.payment_id IS NOT NULL THEN
    SELECT * INTO v_payment FROM sand_private.payments
    WHERE id = v_row.payment_id AND provider IN ('ton', 'usdt')
    FOR UPDATE;
    v_found := FOUND;
  END IF;

  IF v_row.value <= 0 OR v_row.value > 9000000000000000000 OR v_row.value <> pg_catalog.trunc(v_row.value) THEN
    v_status := 'ignored';
    v_note := 'invalid value';
  ELSIF v_found AND v_payment.kind = 'grains' THEN
    -- Old direct purchases (009/010), TON only: grains in proportion to what arrived.
    IF v_row.currency <> 'TON' OR v_payment.account_id IS NULL THEN
      v_status := 'ignored';
      v_note := CASE WHEN v_payment.account_id IS NULL THEN 'grains payment without a profile'
                     ELSE 'grains payment paid in USDT' END;
    ELSIF v_payment.status = 'created' THEN
      v_grains := LEAST(pg_catalog.floor(v_row.value * v_payment.grains / v_payment.amount), 1000000)::integer;
      UPDATE sand_private.payments
      SET status = 'paid', provider_ref = v_row.tx_hash, received = v_row.value,
          grains_credited = v_grains, paid_at = pg_catalog.clock_timestamp()
      WHERE id = v_payment.id;
      PERFORM sand_private.credit_grains(v_payment.account_id, v_grains);
      v_status := 'credited';
      v_account := v_payment.account_id;
    ELSE
      v_status := 'ignored';
      v_note := 'second transfer for an old grains payment';
    END IF;
  ELSE
    IF v_found THEN
      v_account := v_payment.account_id;
    ELSIF v_row.sender IS NOT NULL THEN
      SELECT account_id INTO v_account
      FROM sand_private.account_identities
      WHERE provider = 'ton' AND subject = v_row.sender;
    END IF;

    IF v_account IS NULL THEN
      v_status := 'unmatched';
    ELSE
      IF v_row.currency = 'USDT' THEN
        SELECT ton_usd_rate, ton_usd_rate_at INTO v_rate, v_rate_at FROM sand_private.settings WHERE id = 1;
        v_credit := pg_catalog.floor(v_row.value * 1000 / v_rate)::bigint;
      ELSE
        v_credit := v_row.value::bigint;
      END IF;

      IF v_credit < v_min THEN
        v_status := 'ignored';
        v_note := 'below minimum ' || v_min::text || ' nanoTON (' || COALESCE(v_credit, 0)::text || ')';
        v_account := NULL;
      ELSE
        PERFORM sand_private.ledger_credit(v_account,
          CASE WHEN v_row.currency = 'USDT' THEN 'topup_usdt' ELSE 'topup_ton' END,
          v_credit, 'tx:' || v_row.tx_hash, 'TON');
        IF v_found THEN
          UPDATE sand_private.payments
          SET status = 'paid',
              provider_ref = COALESCE(provider_ref, v_row.tx_hash),
              received = COALESCE(received, 0) + v_row.value,
              ton_credited = COALESCE(ton_credited, 0) + v_credit,
              paid_at = COALESCE(paid_at, pg_catalog.clock_timestamp())
          WHERE id = v_payment.id;
        ELSE
          v_note := 'by sender wallet';
        END IF;
        v_status := 'credited';
        UPDATE sand_private.ton_transfers
        SET usd_rate = v_rate, usd_rate_at = v_rate_at, credited_nanoton = v_credit
        WHERE tx_hash = v_row.tx_hash;
      END IF;
    END IF;
  END IF;

  UPDATE sand_private.ton_transfers
  SET status = v_status, note = v_note, account_id = v_account
  WHERE tx_hash = v_row.tx_hash;
  RETURN v_status;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.apply_incoming(text, bigint, bigint) FROM PUBLIC, anon, authenticated;

-- Worker (cron), without a player JWT. As 026, plus:
--   incoming USDT items may carry "query_id" (the jetton transfer's);
--   outgoing items of kind 's' (currency USDT): a swap jetton transfer of the
--   game wallet, {"kind": "s", "ref": query_id, "destination": the router (raw),
--   "value": micro-USDT, "tx_hash", "jetton_wallet"} — marks its payout's USDT swapped.
CREATE OR REPLACE FUNCTION public.confirm_ton_transfers(
  p_transfers jsonb,
  p_scan_state jsonb,
  p_gateway_secret text,
  p_min_micro bigint DEFAULT 1000000,
  p_outgoing jsonb DEFAULT NULL,
  p_ton_rate jsonb DEFAULT NULL,
  p_usdt_wallet jsonb DEFAULT NULL,
  p_min_nanoton bigint DEFAULT 100000000
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_transfer record;
  v_out record;
  v_withdrawal sand_private.withdrawals%ROWTYPE;
  v_refund sand_private.ton_transfers%ROWTYPE;
  v_jetton text;
  v_hashes text[] := ARRAY[]::text[];
  v_status text;
  v_note text;
  v_applied integer := 0;
  v_by_sender integer := 0;
  v_failed integer := 0;
  v_foreign integer := 0;
  v_sent integer := 0;
  v_refunded integer := 0;
  v_swapped integer := 0;
  v_unsettled jsonb := '[]'::jsonb;
  v_hash text;
  v_rate_note jsonb;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  IF p_usdt_wallet IS NOT NULL
     AND p_usdt_wallet ->> 'owner' ~ '^-?[0-9]+:[0-9a-f]{64}$'
     AND p_usdt_wallet ->> 'wallet' ~ '^-?[0-9]+:[0-9a-f]{64}$' THEN
    UPDATE sand_private.settings
    SET usdt_wallet_owner = p_usdt_wallet ->> 'owner', usdt_jetton_wallet = p_usdt_wallet ->> 'wallet',
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = 1
      AND (usdt_wallet_owner IS DISTINCT FROM p_usdt_wallet ->> 'owner'
           OR usdt_jetton_wallet IS DISTINCT FROM p_usdt_wallet ->> 'wallet');
  END IF;
  SELECT usdt_jetton_wallet INTO v_jetton FROM sand_private.settings WHERE id = 1;

  IF pg_catalog.jsonb_typeof(p_ton_rate) = 'object' AND p_ton_rate ->> 'rate' ~ '^[0-9]{1,3}(\.[0-9]{1,12})?$' THEN
    v_rate_note := sand_private.note_ton_usd_rate((p_ton_rate ->> 'rate')::numeric, p_ton_rate -> 'sources');
  END IF;

  FOR v_transfer IN
    SELECT CASE WHEN t.currency = 'USDT' THEN 'USDT' ELSE 'TON' END AS currency,
           t.payment_id, t.tx_hash, t.value, t.lt, t.utime, t.jetton_wallet,
           CASE WHEN t.sender ~ '^-?[0-9]+:[0-9a-f]{64}$' THEN t.sender END AS sender,
           NULLIF(pg_catalog.left(t.comment, 120), '') AS comment,
           CASE WHEN t.query_id ~ '^[0-9]{1,20}$' THEN t.query_id::numeric END AS query_id
    FROM pg_catalog.jsonb_to_recordset(CASE WHEN pg_catalog.jsonb_typeof(p_transfers) = 'array' THEN p_transfers ELSE '[]'::jsonb END)
      AS t(currency text, payment_id uuid, tx_hash text, value numeric, lt numeric, utime bigint,
           jetton_wallet text, sender text, comment text, query_id text)
    WHERE t.tx_hash IS NOT NULL AND t.value IS NOT NULL
      AND pg_catalog.char_length(t.tx_hash) BETWEEN 1 AND 128
    ORDER BY t.lt ASC NULLS LAST, t.tx_hash
  LOOP
    IF v_transfer.currency = 'USDT' AND (v_jetton IS NULL OR v_transfer.jetton_wallet IS DISTINCT FROM v_jetton) THEN
      v_foreign := v_foreign + 1;
      CONTINUE;
    END IF;
    INSERT INTO sand_private.ton_transfers (tx_hash, lt, payment_id, value, status, sender, comment, currency, tx_at, query_id)
    VALUES (v_transfer.tx_hash, v_transfer.lt, v_transfer.payment_id, pg_catalog.trunc(v_transfer.value), 'seen',
            v_transfer.sender, v_transfer.comment, v_transfer.currency,
            CASE WHEN v_transfer.utime BETWEEN 1 AND 99999999999 THEN pg_catalog.to_timestamp(v_transfer.utime) END,
            CASE WHEN v_transfer.currency = 'USDT' THEN v_transfer.query_id END)
    ON CONFLICT (tx_hash) DO NOTHING;
    CONTINUE WHEN NOT FOUND;
    v_hashes := v_hashes || v_transfer.tx_hash;
  END LOOP;

  FOR v_hash IN
    SELECT t.tx_hash FROM sand_private.ton_transfers AS t
    WHERE t.status = 'seen' AND t.tx_hash = ANY (v_hashes)
    ORDER BY t.lt ASC NULLS LAST, t.tx_hash
  LOOP
    BEGIN
      v_status := sand_private.apply_incoming(v_hash, p_min_micro, p_min_nanoton);
      IF v_status = 'credited' THEN
        v_applied := v_applied + 1;
        IF (SELECT note FROM sand_private.ton_transfers WHERE tx_hash = v_hash) LIKE 'by sender wallet%' THEN
          v_by_sender := v_by_sender + 1;
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      UPDATE sand_private.ton_transfers
      SET status = 'failed', note = pg_catalog.left(SQLSTATE || ': ' || SQLERRM, 500)
      WHERE tx_hash = v_hash;
      v_failed := v_failed + 1;
    END;
  END LOOP;

  FOR v_out IN
    SELECT CASE WHEN o.currency = 'USDT' THEN 'USDT' ELSE 'TON' END AS currency,
           o.kind, o.ref, o.tx_hash, o.destination, o.value, o.jetton_wallet
    FROM pg_catalog.jsonb_to_recordset(CASE WHEN pg_catalog.jsonb_typeof(p_outgoing) = 'array' THEN p_outgoing ELSE '[]'::jsonb END)
      AS o(currency text, kind text, ref text, tx_hash text, destination text, value numeric, lt numeric, jetton_wallet text)
    WHERE o.tx_hash IS NOT NULL AND pg_catalog.char_length(o.tx_hash) BETWEEN 1 AND 128
    ORDER BY o.lt ASC NULLS LAST, o.tx_hash
  LOOP
    BEGIN
      v_note := NULL;
      IF v_out.currency = 'USDT' AND (v_jetton IS NULL OR v_out.jetton_wallet IS DISTINCT FROM v_jetton) THEN
        v_note := 'not from the game USDT jetton wallet';
      ELSIF v_out.kind = 's' AND v_out.currency = 'USDT' AND v_out.ref ~ '^[0-9]{1,19}$' THEN
        SELECT * INTO v_withdrawal FROM sand_private.withdrawals
        WHERE swap_query_id = v_out.ref::numeric FOR UPDATE;
        IF NOT FOUND THEN
          v_note := 'swap of no payout';
        ELSIF v_withdrawal.swap_tx_hash = v_out.tx_hash THEN
          NULL; -- seen before
        ELSIF v_withdrawal.swap_tx_hash IS NOT NULL THEN
          v_note := 'payout USDT swapped twice?';
        ELSIF v_out.destination IS DISTINCT FROM v_withdrawal.swap_router THEN
          v_note := 'swap sent to another router';
        ELSIF v_out.value IS NULL OR v_out.value < v_withdrawal.usdt_micro THEN
          v_note := 'swapped less than the round''s USDT';
        ELSE
          UPDATE sand_private.withdrawals
          SET swap_tx_hash = v_out.tx_hash, swapped_at = pg_catalog.clock_timestamp()
          WHERE id = v_withdrawal.id;
          v_swapped := v_swapped + 1;
        END IF;
      ELSIF v_out.kind = 'w' AND v_out.ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT * INTO v_withdrawal FROM sand_private.withdrawals WHERE id = v_out.ref::uuid FOR UPDATE;
        IF NOT FOUND THEN
          v_note := 'no such withdrawal';
        ELSIF v_withdrawal.status = 'sent' AND v_withdrawal.tx_hash = v_out.tx_hash THEN
          NULL;
        ELSIF v_withdrawal.status <> 'requested' THEN
          v_note := 'withdrawal is already ' || v_withdrawal.status || ' — paid twice?';
        ELSIF v_out.currency <> v_withdrawal.currency THEN
          v_note := 'sent in ' || v_out.currency || ', requested in ' || v_withdrawal.currency;
        ELSIF v_out.destination IS DISTINCT FROM v_withdrawal.destination THEN
          v_note := 'sent to another wallet';
        ELSIF v_out.value IS NULL OR v_out.value < v_withdrawal.amount_to_send THEN
          v_note := 'sent less than requested';
        ELSE
          UPDATE sand_private.withdrawals
          SET status = 'sent', tx_hash = v_out.tx_hash, decided_at = pg_catalog.clock_timestamp()
          WHERE id = v_withdrawal.id;
          PERFORM sand_private.release_usdt(v_withdrawal.id);
          v_sent := v_sent + 1;
        END IF;
      ELSIF v_out.kind = 'r' AND v_out.ref ~ '^[0-9]{1,18}$' THEN
        SELECT * INTO v_refund FROM sand_private.ton_transfers WHERE id = v_out.ref::bigint FOR UPDATE;
        IF NOT FOUND THEN
          v_note := 'no such transfer';
        ELSIF v_refund.status = 'refunded' AND v_refund.refund_tx_hash = v_out.tx_hash THEN
          NULL;
        ELSIF v_refund.status NOT IN ('unmatched', 'ignored', 'failed') THEN
          v_note := 'transfer is ' || v_refund.status || ' — refunded twice or after a credit?';
        ELSIF v_out.currency <> v_refund.currency THEN
          v_note := 'refund in ' || v_out.currency || ' of a ' || v_refund.currency || ' transfer';
        ELSIF v_out.destination IS DISTINCT FROM v_refund.sender THEN
          v_note := 'refund sent to another wallet';
        ELSIF v_out.value IS NULL OR v_out.value < v_refund.value THEN
          v_note := 'refund smaller than the transfer';
        ELSE
          UPDATE sand_private.ton_transfers
          SET status = 'refunded', refund_tx_hash = v_out.tx_hash, refunded_at = pg_catalog.clock_timestamp()
          WHERE tx_hash = v_refund.tx_hash;
          v_refunded := v_refunded + 1;
        END IF;
      ELSE
        v_note := 'unknown comment';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_note := pg_catalog.left('error ' || SQLSTATE || ': ' || SQLERRM, 300);
    END;
    IF v_note IS NOT NULL THEN
      v_unsettled := v_unsettled || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'currency', v_out.currency, 'kind', v_out.kind, 'ref', pg_catalog.left(v_out.ref, 64),
        'tx_hash', v_out.tx_hash, 'note', v_note));
    END IF;
  END LOOP;

  IF p_scan_state IS NOT NULL AND pg_catalog.jsonb_typeof(p_scan_state) = 'object' THEN
    INSERT INTO sand_private.ton_scan_state (id, state) VALUES (1, p_scan_state)
    ON CONFLICT (id) DO UPDATE
      SET state = EXCLUDED.state,
          updated_at = pg_catalog.clock_timestamp();
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'applied', v_applied, 'by_sender', v_by_sender, 'failed', v_failed,
    'rate_refused', COALESCE((v_rate_note ->> 'refused')::boolean, false), 'ton_usd_rate', v_rate_note ->> 'rate',
    'foreign_jettons', v_foreign, 'withdrawals_sent', v_sent, 'refunded', v_refunded, 'swapped', v_swapped,
    'unsettled', v_unsettled);
END;
$$;

-- Worker only (/api/config, top-ups): the money settings, in nanoTON.
CREATE OR REPLACE FUNCTION public.get_money_settings(p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  RETURN (SELECT pg_catalog.jsonb_build_object(
            'currency', 'TON',
            'grain_price_nanoton', s.grain_price_nanoton::text,
            'withdraw_fee_nanoton', s.withdraw_fee_nanoton::text,
            'withdraw_min_nanoton', GREATEST(s.withdraw_min_nanoton, s.withdraw_fee_nanoton + 1)::text,
            'topup_min_nanoton', s.topup_min_nanoton::text,
            'star_price_nanoton', s.star_price_nanoton::text,
            'ton_usd_rate', s.ton_usd_rate::text,
            'ton_usd_rate_at', s.ton_usd_rate_at)
          FROM sand_private.settings AS s WHERE s.id = 1);
END;
$$;

-- ------------------------------------------------------------ owner tools

CREATE OR REPLACE FUNCTION public.admin_overview(p_gateway_secret text, p_limit integer DEFAULT 100)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c_dust_ton CONSTANT numeric := 10000000;
  c_dust_usdt CONSTANT numeric := 10000;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  RETURN pg_catalog.jsonb_build_object(
    'withdrawals', COALESCE((
      SELECT pg_catalog.jsonb_agg(sand_private.withdrawal_json(w) || pg_catalog.jsonb_build_object(
          'nickname', a.nickname,
          'account_id', w.account_id,
          'wallet_linked_at', w.wallet_linked_at,
          'usdt_micro', w.usdt_micro::text,
          'swap_sent_at', w.swap_sent_at,
          'swap_tx_hash', w.swap_tx_hash,
          'swapped_at', w.swapped_at,
          'pay_sent_at', w.pay_sent_at
        ) ORDER BY w.created_at DESC)
      FROM sand_private.withdrawals AS w
      JOIN sand_private.accounts AS a ON a.id = w.account_id
      WHERE w.id IN (SELECT n.id FROM sand_private.withdrawals AS n
                     ORDER BY (n.status = 'requested') DESC, n.created_at DESC LIMIT v_limit)
    ), '[]'::jsonb),
    'reviews', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'round_id', p.round_id,
          'winner_grain', p.winner_grain,
          'nickname', g.nickname,
          'currency', p.currency,
          'pot', p.pot::text,
          'winnings', p.winnings::text,
          'commission', p.commission::text,
          'note', p.note,
          'created_at', p.created_at
        ) ORDER BY p.round_id DESC)
      FROM sand_private.round_payouts AS p
      LEFT JOIN public.grains AS g ON g.id = p.grain_id
      WHERE p.status = 'needs_review'
    ), '[]'::jsonb),
    'unidentified', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'id', t.id::text,
          'tx_hash', t.tx_hash,
          'sender', t.sender,
          'currency', t.currency,
          'value', t.value::text,
          'comment', t.comment,
          'status', t.status,
          'note', t.note,
          'seen_at', t.seen_at,
          'refund_sent_at', t.refund_sent_at
        ) ORDER BY t.seen_at DESC, t.id DESC)
      FROM (SELECT * FROM sand_private.ton_transfers AS u
            WHERE u.status IN ('unmatched', 'ignored', 'failed')
              AND COALESCE(u.note, '') NOT LIKE 'swap %'
              AND u.value >= CASE WHEN u.currency = 'USDT' THEN c_dust_usdt ELSE c_dust_ton END
            ORDER BY u.seen_at DESC, u.id DESC LIMIT v_limit) AS t
    ), '[]'::jsonb),
    'dust', (SELECT pg_catalog.count(*) FROM sand_private.ton_transfers AS d
             WHERE d.status IN ('unmatched', 'ignored', 'failed')
               AND COALESCE(d.note, '') NOT LIKE 'swap %'
               AND d.value < CASE WHEN d.currency = 'USDT' THEN c_dust_usdt ELSE c_dust_ton END),
    -- What the game owes players, in nanoTON: balances + payouts/withdrawals not sent yet.
    'cash', pg_catalog.jsonb_build_object(
      'balances_nanoton', (SELECT COALESCE(pg_catalog.sum(ton_balance), 0)::text FROM sand_private.accounts),
      'pending_nanoton', (SELECT COALESCE(pg_catalog.sum(amount_to_send), 0)::text FROM sand_private.withdrawals
                          WHERE status = 'requested' AND currency = 'TON'),
      'pending_usdt_micro', (SELECT COALESCE(pg_catalog.sum(amount_to_send), 0)::text FROM sand_private.withdrawals
                             WHERE status = 'requested' AND currency = 'USDT'),
      'usdt_balances_micro', (SELECT COALESCE(pg_catalog.sum(usdt_balance), 0)::text FROM sand_private.accounts),
      -- USDT of rounds whose payouts still wait for the swap.
      'usdt_to_swap_micro', (SELECT COALESCE(pg_catalog.sum(usdt_micro), 0)::text FROM sand_private.withdrawals
                             WHERE status = 'requested' AND swap_tx_hash IS NULL)
    ),
    'usdt_jetton_wallet', (SELECT s.usdt_jetton_wallet FROM sand_private.settings AS s WHERE s.id = 1),
    'ton_usd_rate', (SELECT pg_catalog.jsonb_build_object('rate', s.ton_usd_rate::text, 'at', s.ton_usd_rate_at,
                       'sources', s.ton_usd_rate_sources) FROM sand_private.settings AS s WHERE s.id = 1)
  );
END;
$$;

-- /admin reserves a transfer BEFORE it hands the message to the wallet (H2):
-- the reservation is the time stamp; a second one is refused while it is open
-- (whatever its age) and the chain has not settled it. The owner clears a
-- reservation older than 15 minutes by hand (admin_clear_reservation), having
-- checked on tonviewer that nothing left (the messages are valid 5 minutes).

-- A swap of the payout's USDT (and, with p_with_pay, its TON transfer in the
-- same wallet request). The query_id is issued once and kept, so a refund of
-- any attempt is recognised.
CREATE OR REPLACE FUNCTION public.admin_prepare_swap(p_withdrawal_id uuid, p_router text, p_gateway_secret text,
  p_pton text DEFAULT NULL, p_with_pay boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_w sand_private.withdrawals%ROWTYPE;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  SELECT * INTO v_w FROM sand_private.withdrawals WHERE id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'No such withdrawal', HINT = 'WITHDRAWAL_NOT_FOUND';
  END IF;
  IF v_w.status <> 'requested' OR v_w.currency <> 'TON' OR v_w.usdt_micro <= 0 OR v_w.swap_tx_hash IS NOT NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Nothing to swap for this request', HINT = 'NOTHING_TO_SWAP';
  END IF;
  IF v_w.swap_sent_at IS NOT NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'A swap of this request is already reserved', HINT = 'SWAP_PENDING';
  END IF;
  IF p_with_pay AND v_w.pay_sent_at IS NOT NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'The payout is already reserved', HINT = 'PAY_PENDING';
  END IF;
  IF p_router IS NULL OR p_router !~ '^-?[0-9]+:[0-9a-f]{64}$' OR (p_pton IS NOT NULL AND p_pton !~ '^-?[0-9]+:[0-9a-f]{64}$') THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid router', HINT = 'INVALID_ROUTER';
  END IF;
  UPDATE sand_private.withdrawals
  SET swap_router = p_router, swap_pton = COALESCE(p_pton, swap_pton),
      swap_query_id = COALESCE(swap_query_id, 4779565517631340544 + pg_catalog.nextval('sand_private.swap_query_seq')),
      swap_sent_at = pg_catalog.clock_timestamp(),
      pay_sent_at = CASE WHEN p_with_pay THEN pg_catalog.clock_timestamp() ELSE pay_sent_at END
  WHERE id = v_w.id
  RETURNING * INTO v_w;
  RETURN pg_catalog.jsonb_build_object('query_id', v_w.swap_query_id::text, 'usdt_micro', v_w.usdt_micro::text,
    'amount_to_send', v_w.amount_to_send::text, 'destination', v_w.destination);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_prepare_swap(uuid, text, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_prepare_swap(uuid, text, text, text, boolean) TO anon;

-- The TON transfer of a payout / withdrawal: what to send and where (the
-- database's numbers, not the page's).
CREATE OR REPLACE FUNCTION public.admin_prepare_pay(p_withdrawal_id uuid, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_w sand_private.withdrawals%ROWTYPE;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  SELECT * INTO v_w FROM sand_private.withdrawals WHERE id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'No such withdrawal', HINT = 'WITHDRAWAL_NOT_FOUND';
  END IF;
  IF v_w.status <> 'requested' OR v_w.currency <> 'TON' THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This withdrawal is already decided', HINT = 'WITHDRAWAL_DECIDED';
  END IF;
  IF v_w.pay_sent_at IS NOT NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'The payout is already reserved', HINT = 'PAY_PENDING';
  END IF;
  UPDATE sand_private.withdrawals SET pay_sent_at = pg_catalog.clock_timestamp() WHERE id = v_w.id;
  RETURN pg_catalog.jsonb_build_object('amount_to_send', v_w.amount_to_send::text, 'destination', v_w.destination);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_prepare_pay(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_prepare_pay(uuid, text) TO anon;

-- The refund of an unidentified transfer (never of a swap refund).
CREATE OR REPLACE FUNCTION public.admin_prepare_refund(p_transfer_id bigint, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t sand_private.ton_transfers%ROWTYPE;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  SELECT * INTO v_t FROM sand_private.ton_transfers WHERE id = p_transfer_id FOR UPDATE;
  IF NOT FOUND OR v_t.status NOT IN ('unmatched', 'ignored', 'failed') OR COALESCE(v_t.note, '') LIKE 'swap %' OR v_t.sender IS NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Nothing to refund', HINT = 'NOTHING_TO_REFUND';
  END IF;
  IF v_t.refund_sent_at IS NOT NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'The refund is already reserved', HINT = 'REFUND_PENDING';
  END IF;
  UPDATE sand_private.ton_transfers SET refund_sent_at = pg_catalog.clock_timestamp() WHERE id = v_t.id;
  RETURN pg_catalog.jsonb_build_object('currency', v_t.currency, 'value', v_t.value::text, 'sender', v_t.sender);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_prepare_refund(bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_prepare_refund(bigint, text) TO anon;

-- «Я проверил в tonviewer — перевода нет»: a reservation older than 15 minutes
-- that the chain has not settled is cleared ('pay' | 'swap' | 'refund').
CREATE OR REPLACE FUNCTION public.admin_clear_reservation(p_what text, p_withdrawal_id uuid, p_transfer_id bigint, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cut timestamptz := pg_catalog.clock_timestamp() - interval '15 minutes';
  v_at timestamptz;
  v_w sand_private.withdrawals%ROWTYPE;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  IF p_what = 'refund' THEN
    SELECT refund_sent_at INTO v_at FROM sand_private.ton_transfers
    WHERE id = p_transfer_id AND status IN ('unmatched', 'ignored', 'failed') FOR UPDATE;
  ELSIF p_what IN ('pay', 'swap') THEN
    SELECT * INTO v_w FROM sand_private.withdrawals WHERE id = p_withdrawal_id FOR UPDATE;
    v_at := CASE WHEN p_what = 'pay' AND v_w.status = 'requested' THEN v_w.pay_sent_at
                 WHEN p_what = 'swap' AND v_w.swap_tx_hash IS NULL THEN v_w.swap_sent_at END;
  ELSE
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Unknown action', HINT = 'INVALID_ACTION';
  END IF;
  IF v_at IS NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Nothing reserved', HINT = 'NOTHING_RESERVED';
  END IF;
  IF v_at > v_cut THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Wait 15 minutes after the reservation', HINT = 'RESERVATION_TOO_FRESH';
  END IF;
  IF p_what = 'refund' THEN
    UPDATE sand_private.ton_transfers SET refund_sent_at = NULL WHERE id = p_transfer_id;
  ELSIF p_what = 'pay' THEN
    UPDATE sand_private.withdrawals SET pay_sent_at = NULL WHERE id = p_withdrawal_id;
  ELSE
    UPDATE sand_private.withdrawals SET swap_sent_at = NULL WHERE id = p_withdrawal_id;
    -- A payout already closed without its swap: its USDT is free for the next one.
    IF v_w.status <> 'requested' THEN
      PERFORM sand_private.release_usdt(p_withdrawal_id);
    END IF;
  END IF;
  RETURN pg_catalog.jsonb_build_object('cleared', true);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_clear_reservation(text, uuid, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_clear_reservation(text, uuid, bigint, text) TO anon;

-- ------------------------------------------------------------ rounds

ALTER TABLE public.rounds ALTER COLUMN currency SET DEFAULT 'TON';

-- ------------------------------------------------------------ the switch itself

-- 1. Pending USDT withdrawals: those the owner already paid in TON are marked
--    sent (the TON transfer the lead named), every other one is rejected.
UPDATE sand_private.withdrawals AS w
SET status = 'sent', tx_hash = e ->> 'tx_hash', paid_ton_nanoton = (e ->> 'ton_nanoton')::bigint,
    decided_at = pg_catalog.clock_timestamp()
FROM sand_private.settings AS s, pg_catalog.jsonb_array_elements(s.switchback_paid_in_ton) AS e
WHERE s.id = 1 AND w.id = (e ->> 'withdrawal')::uuid AND w.status = 'requested' AND w.currency = 'USDT';

SELECT sand_private.reject_withdrawal(w.id)
FROM sand_private.withdrawals AS w
WHERE w.status = 'requested' AND w.currency = 'USDT'
ORDER BY w.created_at;

-- 2. Every non-zero USDT balance into TON (plain SELECT: only the game's
--    conversion function is on the stack).
SELECT sand_private.convert_usdt_to_ton(a.id, 'switch-027:' || a.id::text)
FROM sand_private.accounts AS a
WHERE a.usdt_balance > 0
ORDER BY a.id;

-- 3. The open round goes on in TON at 0.008.
UPDATE public.rounds
SET currency = 'TON', grain_price = sand_private.grain_price()
WHERE status = 'open' AND currency = 'USDT';

-- 4. Guards for the settings (after the UPDATEs above).
CREATE OR REPLACE FUNCTION sand_private.settings_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_context text;
BEGIN
  IF NEW.withdraw_fee_micro IS DISTINCT FROM OLD.withdraw_fee_micro
     OR NEW.withdraw_fee_nanoton IS DISTINCT FROM OLD.withdraw_fee_nanoton THEN
    RAISE EXCEPTION 'settings.withdraw_fee_* changes only by a migration' USING ERRCODE = '42501';
  END IF;
  IF NEW.ton_usd_switch_rate IS DISTINCT FROM OLD.ton_usd_switch_rate THEN
    RAISE EXCEPTION 'settings.ton_usd_switch_rate is fixed since 026' USING ERRCODE = '42501';
  END IF;
  IF NEW.ton_usd_switchback_rate IS DISTINCT FROM OLD.ton_usd_switchback_rate
     OR NEW.switchback_paid_in_ton IS DISTINCT FROM OLD.switchback_paid_in_ton
     OR NEW.ton_epoch_at IS DISTINCT FROM OLD.ton_epoch_at THEN
    RAISE EXCEPTION 'settings.ton_usd_switchback_rate / switchback_paid_in_ton / ton_epoch_at are fixed since 027' USING ERRCODE = '42501';
  END IF;
  IF NEW.ton_usd_rate IS DISTINCT FROM OLD.ton_usd_rate
     OR NEW.ton_usd_rate_at IS DISTINCT FROM OLD.ton_usd_rate_at
     OR NEW.ton_usd_rate_sources IS DISTINCT FROM OLD.ton_usd_rate_sources THEN
    GET DIAGNOSTICS v_context = PG_CONTEXT;
    IF NOT sand_private.money_call_ok(v_context, ARRAY['sand_private.note_ton_usd_rate']) THEN
      RAISE EXCEPTION 'settings.ton_usd_rate changes only through the Worker (sand_private.note_ton_usd_rate)'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.settings_guard() FROM PUBLIC, anon, authenticated;

-- Stop here if the books do not balance per currency, or USDT is left anywhere.
DO $$
DECLARE
  v_broken integer;
BEGIN
  SELECT pg_catalog.count(*) INTO v_broken FROM (
    SELECT a.id
    FROM sand_private.accounts AS a
    LEFT JOIN sand_private.ton_ledger AS l ON l.account_id = a.id
    GROUP BY a.id, a.ton_balance, a.usdt_balance
    HAVING a.ton_balance <> COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.currency = 'TON'), 0)
        OR a.usdt_balance <> COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.currency = 'USDT'), 0)
  ) AS b;
  IF v_broken > 0 THEN
    RAISE EXCEPTION '027: % profiles whose balance is not the sum of their ledger', v_broken;
  END IF;
  IF EXISTS (SELECT 1 FROM sand_private.accounts WHERE usdt_balance <> 0) THEN
    RAISE EXCEPTION '027: a USDT balance is left after the switch';
  END IF;
  IF EXISTS (SELECT 1 FROM sand_private.withdrawals WHERE status = 'requested' AND currency = 'USDT') THEN
    RAISE EXCEPTION '027: a pending USDT withdrawal is left';
  END IF;
  IF EXISTS (SELECT 1 FROM public.rounds WHERE status = 'open' AND currency <> 'TON') THEN
    RAISE EXCEPTION '027: the open round is not TON';
  END IF;
  RAISE NOTICE '027: USDT → TON at % USD/TON: % profiles, % nanoTON credited; % USDT requests marked sent (paid in TON), % rejected; open round now TON',
    (SELECT ton_usd_switchback_rate FROM sand_private.settings WHERE id = 1),
    (SELECT pg_catalog.count(DISTINCT account_id) FROM sand_private.ton_ledger WHERE entry_type = 'currency_switch' AND currency = 'USDT' AND reference LIKE 'switch-027:%'),
    (SELECT COALESCE(pg_catalog.sum(amount), 0) FROM sand_private.ton_ledger
     WHERE entry_type IN ('currency_switch', 'converted_winnings') AND currency = 'TON' AND reference LIKE 'switch-027:%'),
    (SELECT pg_catalog.jsonb_array_length(switchback_paid_in_ton) FROM sand_private.settings WHERE id = 1),
    (SELECT pg_catalog.count(*) FROM sand_private.withdrawals WHERE currency = 'USDT' AND status = 'rejected'
       AND decided_at >= (SELECT ton_epoch_at FROM sand_private.settings WHERE id = 1));
END;
$$;

COMMIT;

-- Verification after applying:
-- 1. SELECT ton_usd_switchback_rate, grain_price_nanoton, withdraw_fee_nanoton, withdraw_min_nanoton,
--           topup_min_nanoton, star_price_nanoton FROM sand_private.settings;   -- the rate, 8000000, 10000000, 100000000, 500000000, 8000000
-- 2. Books per currency (no rows):
--    SELECT a.id FROM sand_private.accounts a LEFT JOIN sand_private.ton_ledger l ON l.account_id = a.id
--    GROUP BY a.id, a.ton_balance, a.usdt_balance
--    HAVING a.ton_balance <> COALESCE(sum(l.amount) FILTER (WHERE l.currency = 'TON'), 0)
--        OR a.usdt_balance <> COALESCE(sum(l.amount) FILTER (WHERE l.currency = 'USDT'), 0);
-- 3. SELECT id, status, currency, grain_price, grain_count FROM public.rounds ORDER BY id DESC LIMIT 2;  -- open: TON, 8000000
-- 4. SELECT id, status, currency, amount FROM sand_private.withdrawals WHERE currency = 'USDT' ORDER BY created_at DESC;  -- none requested
-- 5. A hand edit is still refused (42501):
--    UPDATE sand_private.accounts SET ton_balance = ton_balance + 1 WHERE id = '<profile>';
