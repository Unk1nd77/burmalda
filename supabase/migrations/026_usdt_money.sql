-- The game's money is USDT on the TON network (owner, 21.10). Apply after 025,
-- TOGETHER with the Worker and site of the same release (docs/account-setup.md,
-- «USDT»): the old Worker calls functions this migration replaces.
--
-- RATE: every TON balance is converted into USDT at ONE rate, read from
-- sand_private.settings.ton_usd_switch_rate (USD per 1 TON). Set it right
-- before applying, in the same SQL editor tab:
--   ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS ton_usd_switch_rate numeric;
--   UPDATE sand_private.settings SET ton_usd_switch_rate = 1.36 WHERE id = 1;   -- today's TON/USD
-- Not set: the migration stops (no default). Outside 0.05–100: it stops too.
-- After 026 the rate cannot be changed (a guard), so later conversions (a
-- rejected old TON withdrawal, an old payout, an old Stars invoice) use it too.
--
-- 1. Units. USDT is kept in micro-USDT (6 decimals, the jetton's own unit) as
--    bigint. accounts.usdt_balance is the balance now; accounts.ton_balance is
--    frozen (0 after this migration). Every ledger row has a currency ('TON' for
--    the rows before 026); a balance equals the sum of the ledger rows of its
--    currency, so the books balance per currency. The ledger stays append-only.
-- 2. Conversion (sand_private.convert_ton_to_usdt): a non-zero TON balance
--    leaves by one TON row 'currency_switch' (−all) and comes in as USDT rows at
--    the fixed rate, rounded down: the part that was withdrawable winnings as
--    'converted_winnings' (still withdrawable), the rest as 'currency_switch'.
--    The same happens later to TON that comes back: a rejected old TON
--    withdrawal, an old TON round paid by hand.
-- 3. Rounds: every round has a currency; grain_price (renamed from
--    grain_price_nanoton) is in its unit. The OPEN round switches to USDT now,
--    at the new grain price: the grains already in the jar stay, the pot is
--    counted in USDT from now on (least surprising: one unit on the screen, one
--    unit on the balance; nobody is paid in a frozen TON balance). Grains on
--    balances stay grains. Finished rounds keep their TON books.
--    Grain price: settings.grain_price_micro, 10 000 = 0.01 USDT; commission as
--    before (10 %): a jar of 500 = 5 USDT, the winner 4.5, the game 0.5.
-- 4. Incoming: confirm_ton_transfers takes TON and USDT. USDT is accepted only
--    from the game's own USDT jetton wallet (the Worker derives it from the USDT
--    master and passes it; it is kept in settings.usdt_jetton_wallet and every
--    USDT transfer must name it). TON is credited AT ONCE as USDT = TON × the
--    last known reliable TON/USD rate (settings.ton_usd_rate: the Worker sets it
--    every scan and on a top-up quote when two independent sources agree within
--    2 %; until then it is the switch rate). The rate used is recorded with the
--    transfer. Nothing ever waits for a rate.
--    Minimum: 1 USDT of value. Matching as in 025: payment id, else the linked
--    sender, else unidentified (refund only, in its own currency).
-- 5. Withdrawals are USDT ('currency'; amount renamed from amount_nanoton).
--    A fixed network fee (settings.withdraw_fee_micro, 0.1 USDT) is the game's:
--    the balance loses the full amount (ledger 'withdrawal' amount − fee and
--    'withdrawal_fee' fee), the owner sends amount_to_send = amount − fee, and
--    that is what the chain must show; a rejection returns the full amount.
--    Requests made in TON before 026 stay payable in TON (the scan still
--    recognises them); rejecting one converts the returned TON.
-- 6. Stars: credit in micro-USDT (credit_micro); invoices made before 026 are
--    converted at the switch rate when paid.
-- 7. Guards (025): the new money functions are on the allow-list of
--    sand_private.money_call_ok; usdt_balance has the same guard as ton_balance.

BEGIN;

-- ------------------------------------------------------------ settings

ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS ton_usd_switch_rate numeric;
DO $$
BEGIN
  IF (SELECT ton_usd_switch_rate FROM sand_private.settings WHERE id = 1) IS NULL THEN
    RAISE EXCEPTION '026: set the TON → USDT rate first: ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS ton_usd_switch_rate numeric; UPDATE sand_private.settings SET ton_usd_switch_rate = <USD per TON> WHERE id = 1;'
      USING ERRCODE = '22023';
  END IF;
END;
$$;
ALTER TABLE sand_private.settings ALTER COLUMN ton_usd_switch_rate SET NOT NULL;
ALTER TABLE sand_private.settings DROP CONSTRAINT IF EXISTS settings_ton_usd_switch_rate_check;
ALTER TABLE sand_private.settings ADD CONSTRAINT settings_ton_usd_switch_rate_check
  CHECK (ton_usd_switch_rate BETWEEN 0.05 AND 100);

-- The last known reliable TON/USD rate (part 4): set by the Worker (update_ton_usd_rate,
-- confirm_ton_transfers) whenever two sources agree; starts as the switch rate.
ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS ton_usd_rate numeric;
ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS ton_usd_rate_at timestamptz;
ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS ton_usd_rate_sources jsonb;
UPDATE sand_private.settings
SET ton_usd_rate = COALESCE(ton_usd_rate, ton_usd_switch_rate),
    ton_usd_rate_at = COALESCE(ton_usd_rate_at, pg_catalog.clock_timestamp()),
    ton_usd_rate_sources = COALESCE(ton_usd_rate_sources, '["switch-026"]'::jsonb)
WHERE id = 1;
ALTER TABLE sand_private.settings ALTER COLUMN ton_usd_rate SET NOT NULL;
ALTER TABLE sand_private.settings DROP CONSTRAINT IF EXISTS settings_ton_usd_rate_check;
ALTER TABLE sand_private.settings ADD CONSTRAINT settings_ton_usd_rate_check CHECK (ton_usd_rate BETWEEN 0.05 AND 100);

-- The network fee taken from every USDT withdrawal (owner, 21.10: the owner never
-- pays it): 100 000 = 0.1 USDT. Fixed like the switch rate: changed only by a migration.
ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS withdraw_fee_micro bigint NOT NULL DEFAULT 100000
  CONSTRAINT settings_withdraw_fee_micro_check CHECK (withdraw_fee_micro BETWEEN 0 AND 1000000);

ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS grain_price_micro bigint NOT NULL DEFAULT 10000
  CONSTRAINT settings_grain_price_micro_check CHECK (grain_price_micro BETWEEN 1 AND 10000000);
-- The game's USDT jetton wallet (raw 0:<hex>) and the game wallet it was derived for.
ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS usdt_jetton_wallet text
  CONSTRAINT settings_usdt_jetton_wallet_check CHECK (usdt_jetton_wallet IS NULL OR usdt_jetton_wallet ~ '^-?[0-9]+:[0-9a-f]{64}$');
ALTER TABLE sand_private.settings ADD COLUMN IF NOT EXISTS usdt_wallet_owner text
  CONSTRAINT settings_usdt_wallet_owner_check CHECK (usdt_wallet_owner IS NULL OR usdt_wallet_owner ~ '^-?[0-9]+:[0-9a-f]{64}$');

-- ------------------------------------------------------------ the ledger

ALTER TABLE sand_private.ton_ledger ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'TON'
  CONSTRAINT ton_ledger_currency_check CHECK (currency IN ('TON', 'USDT'));
-- Every new row names its currency.
ALTER TABLE sand_private.ton_ledger ALTER COLUMN currency DROP DEFAULT;

ALTER TABLE sand_private.ton_ledger DROP CONSTRAINT IF EXISTS ton_ledger_entry_type_check;
ALTER TABLE sand_private.ton_ledger ADD CONSTRAINT ton_ledger_entry_type_check CHECK (entry_type IN (
  'topup_ton', 'topup_stars', 'topup_usdt', 'buy_grains', 'winnings', 'adjustment', 'withdrawal',
  'withdrawal_return', 'test_credit', 'currency_switch', 'converted_winnings', 'withdrawal_fee'));
ALTER TABLE sand_private.ton_ledger DROP CONSTRAINT IF EXISTS ton_ledger_sign;
ALTER TABLE sand_private.ton_ledger ADD CONSTRAINT ton_ledger_sign CHECK (
  entry_type IN ('adjustment', 'currency_switch') OR ((entry_type IN ('buy_grains', 'withdrawal', 'withdrawal_fee')) = (amount < 0)));

ALTER TABLE sand_private.accounts ADD COLUMN IF NOT EXISTS usdt_balance bigint NOT NULL DEFAULT 0
  CONSTRAINT accounts_usdt_balance_check CHECK (usdt_balance >= 0);

-- ------------------------------------------------------------ rounds and payouts

ALTER TABLE public.rounds ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'TON'
  CONSTRAINT rounds_currency_check CHECK (currency IN ('TON', 'USDT'));
ALTER TABLE public.rounds ALTER COLUMN currency SET DEFAULT 'USDT';
ALTER TABLE public.rounds RENAME COLUMN grain_price_nanoton TO grain_price;

ALTER TABLE sand_private.round_payouts ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'TON'
  CONSTRAINT round_payouts_currency_check CHECK (currency IN ('TON', 'USDT'));
ALTER TABLE sand_private.round_payouts ALTER COLUMN currency DROP DEFAULT;
ALTER TABLE sand_private.round_payouts RENAME COLUMN pot_nanoton TO pot;
ALTER TABLE sand_private.round_payouts RENAME COLUMN winnings_nanoton TO winnings;
ALTER TABLE sand_private.round_payouts RENAME COLUMN commission_nanoton TO commission;

-- ------------------------------------------------------------ withdrawals

ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'TON'
  CONSTRAINT withdrawals_currency_check CHECK (currency IN ('TON', 'USDT'));
ALTER TABLE sand_private.withdrawals ALTER COLUMN currency DROP DEFAULT;
ALTER TABLE sand_private.withdrawals RENAME COLUMN amount_nanoton TO amount;
-- amount = what left the balance; fee = the game's network fee (USDT, from 026);
-- amount_to_send = amount − fee: what the owner sends and the chain must show.
ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS fee bigint NOT NULL DEFAULT 0;
ALTER TABLE sand_private.withdrawals ADD COLUMN IF NOT EXISTS amount_to_send bigint;
UPDATE sand_private.withdrawals SET amount_to_send = amount WHERE amount_to_send IS NULL;
ALTER TABLE sand_private.withdrawals ALTER COLUMN amount_to_send SET NOT NULL;
ALTER TABLE sand_private.withdrawals ALTER COLUMN fee DROP DEFAULT;
ALTER TABLE sand_private.withdrawals DROP CONSTRAINT IF EXISTS withdrawals_fee_check;
ALTER TABLE sand_private.withdrawals ADD CONSTRAINT withdrawals_fee_check
  CHECK (fee >= 0 AND amount_to_send > 0 AND amount_to_send = amount - fee);

-- ------------------------------------------------------------ incoming transfers

ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'TON'
  CONSTRAINT ton_transfers_currency_check CHECK (currency IN ('TON', 'USDT'));
ALTER TABLE sand_private.ton_transfers ALTER COLUMN currency DROP DEFAULT;
-- When the transaction happened (its utime); the rate is the rate of that minute.
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS tx_at timestamptz;
-- TON only: the TON/USD rate it was credited at, and what was credited (micro-USDT).
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS usd_rate numeric
  CONSTRAINT ton_transfers_usd_rate_check CHECK (usd_rate IS NULL OR usd_rate BETWEEN 0.05 AND 100);
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS credited_micro bigint
  CONSTRAINT ton_transfers_credited_micro_check CHECK (credited_micro IS NULL OR credited_micro > 0);
-- When the rate used was last confirmed by the sources (TON only).
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS usd_rate_at timestamptz;

-- ------------------------------------------------------------ payments

ALTER TABLE sand_private.payments DROP CONSTRAINT IF EXISTS payments_provider_check;
ALTER TABLE sand_private.payments ADD CONSTRAINT payments_provider_check CHECK (provider IN ('ton', 'usdt', 'trybit', 'stars'));
ALTER TABLE sand_private.payments ADD COLUMN IF NOT EXISTS credit_micro bigint;
ALTER TABLE sand_private.payments ADD COLUMN IF NOT EXISTS credited_micro bigint;
ALTER TABLE sand_private.payments DROP CONSTRAINT IF EXISTS payments_credit_micro_check;
ALTER TABLE sand_private.payments ADD CONSTRAINT payments_credit_micro_check
  CHECK ((credit_micro IS NULL OR credit_micro > 0) AND (credited_micro IS NULL OR credited_micro > 0));
ALTER TABLE sand_private.payments DROP CONSTRAINT IF EXISTS payments_stars_check;
ALTER TABLE sand_private.payments ADD CONSTRAINT payments_stars_check CHECK (provider <> 'stars' OR (
  kind = 'topup' AND currency = 'XTR' AND (credit_nanoton IS NOT NULL OR credit_micro IS NOT NULL)));

-- ------------------------------------------------------------ price

CREATE OR REPLACE FUNCTION sand_private.grain_price()
RETURNS bigint
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_price bigint;
BEGIN
  -- micro-USDT since 026
  SELECT grain_price_micro INTO v_price FROM sand_private.settings WHERE id = 1;
  IF v_price IS NULL THEN
    RAISE EXCEPTION 'Grain price is not set (sand_private.settings)' USING ERRCODE = '22023';
  END IF;
  RETURN v_price;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.grain_price() FROM PUBLIC, anon, authenticated;

-- TON (nanoTON) -> micro-USDT at the switch rate, rounded down.
CREATE OR REPLACE FUNCTION sand_private.switch_to_micro(p_nanoton numeric)
RETURNS bigint
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.floor(p_nanoton * s.ton_usd_switch_rate / 1000)::bigint
  FROM sand_private.settings AS s WHERE s.id = 1;
$$;

REVOKE ALL ON FUNCTION sand_private.switch_to_micro(numeric) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ ledger functions

DROP FUNCTION IF EXISTS sand_private.ledger_credit(uuid, text, bigint, text);
DROP FUNCTION IF EXISTS sand_private.ledger_debit(uuid, text, bigint, text);

-- A credit in one currency; NULL when (entry_type, reference) is already booked.
CREATE OR REPLACE FUNCTION sand_private.ledger_credit(
  p_account uuid, p_type text, p_amount bigint, p_reference text, p_currency text DEFAULT 'USDT')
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

CREATE OR REPLACE FUNCTION sand_private.ledger_debit(
  p_account uuid, p_type text, p_amount bigint, p_reference text, p_currency text DEFAULT 'USDT')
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

-- The whole TON balance of a profile into USDT at the switch rate (part 2).
-- Returns the micro-USDT credited, 0 when there was no TON, NULL when this
-- reference was converted before.
CREATE OR REPLACE FUNCTION sand_private.convert_ton_to_usdt(p_account uuid, p_reference text)
RETURNS bigint
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_ton bigint;
  v_ton_withdrawable bigint;
  v_total bigint;
  v_winnings bigint;
  v_usdt bigint;
BEGIN
  IF p_reference IS NULL OR pg_catalog.char_length(p_reference) NOT BETWEEN 1 AND 190 THEN
    RAISE EXCEPTION 'Invalid reference' USING ERRCODE = '22023';
  END IF;
  SELECT ton_balance, usdt_balance INTO v_ton, v_usdt FROM sand_private.accounts WHERE id = p_account FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown account' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM sand_private.ton_ledger WHERE entry_type = 'currency_switch' AND reference = p_reference || ':TON') THEN
    RETURN NULL;
  END IF;
  IF v_ton = 0 THEN
    RETURN 0;
  END IF;

  -- What of it was withdrawable TON winnings (019's rule, in TON).
  v_ton_withdrawable := GREATEST(0, LEAST(v_ton,
    COALESCE((SELECT pg_catalog.sum(l.amount) FROM sand_private.ton_ledger AS l
              WHERE l.account_id = p_account AND l.currency = 'TON' AND l.entry_type = 'winnings'), 0)
    - COALESCE((SELECT pg_catalog.sum(w.amount) FROM sand_private.withdrawals AS w
                WHERE w.account_id = p_account AND w.currency = 'TON' AND w.status IN ('requested', 'sent')), 0)))::bigint;
  v_total := sand_private.switch_to_micro(v_ton);
  v_winnings := LEAST(sand_private.switch_to_micro(v_ton_withdrawable), v_total);

  UPDATE sand_private.accounts
  SET ton_balance = 0, updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_account;
  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, reference, currency)
  VALUES (p_account, 'currency_switch', -v_ton, 0, p_reference || ':TON', 'TON');

  IF v_winnings > 0 THEN
    v_usdt := v_usdt + v_winnings;
    UPDATE sand_private.accounts SET usdt_balance = v_usdt WHERE id = p_account;
    INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, reference, currency)
    VALUES (p_account, 'converted_winnings', v_winnings, v_usdt, p_reference, 'USDT');
  END IF;
  IF v_total - v_winnings > 0 THEN
    v_usdt := v_usdt + (v_total - v_winnings);
    UPDATE sand_private.accounts SET usdt_balance = v_usdt WHERE id = p_account;
    INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, reference, currency)
    VALUES (p_account, 'currency_switch', v_total - v_winnings, v_usdt, p_reference || ':USDT', 'USDT');
  END IF;
  RETURN v_total;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.convert_ton_to_usdt(uuid, text) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ guards (025, extended)

-- The switch rate is fixed once 026 is applied: it priced the conversion, and
-- every later conversion of old TON uses the same one. The last known TON/USD
-- rate (it prices every TON top-up) changes only through the Worker's rate
-- functions (note_ton_usd_rate), never by hand (owner: nothing critical by hand).
CREATE OR REPLACE FUNCTION sand_private.settings_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_context text;
BEGIN
  IF NEW.withdraw_fee_micro IS DISTINCT FROM OLD.withdraw_fee_micro THEN
    RAISE EXCEPTION 'settings.withdraw_fee_micro changes only by a migration' USING ERRCODE = '42501';
  END IF;
  IF NEW.ton_usd_switch_rate IS DISTINCT FROM OLD.ton_usd_switch_rate THEN
    RAISE EXCEPTION 'settings.ton_usd_switch_rate is fixed since 026' USING ERRCODE = '42501';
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
DROP TRIGGER IF EXISTS settings_switch_rate_fixed ON sand_private.settings;
CREATE TRIGGER settings_switch_rate_fixed
  BEFORE UPDATE ON sand_private.settings
  FOR EACH ROW EXECUTE FUNCTION sand_private.settings_guard();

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
           'sand_private.convert_ton_to_usdt', 'sand_private.apply_incoming',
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
         'public.buy_grains', 'public.bot_throw']) THEN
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

-- Both balances of a profile: changed (or born non-zero, or removed non-zero) only by the game.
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
         'public.buy_grains', 'public.bot_throw']) THEN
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
  -- micro-USDT: USDT winnings (converted TON winnings included) − USDT withdrawals requested or sent.
  SELECT GREATEST(0, LEAST(
    a.usdt_balance,
    COALESCE((SELECT pg_catalog.sum(l.amount) FROM sand_private.ton_ledger AS l
              WHERE l.account_id = a.id AND l.currency = 'USDT'
                AND l.entry_type IN ('winnings', 'converted_winnings')), 0)
    - COALESCE((SELECT pg_catalog.sum(w.amount) FROM sand_private.withdrawals AS w
                WHERE w.account_id = a.id AND w.currency = 'USDT' AND w.status IN ('requested', 'sent')), 0)
  ))::bigint
  FROM sand_private.accounts AS a
  WHERE a.id = p_account;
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
    'currency', p_withdrawal.currency,
    -- in the currency's unit: micro-USDT, or nanoTON for a request made before 026
    'amount', p_withdrawal.amount::text,
    -- what the owner sends (amount − the network fee) and the fee
    'amount_to_send', p_withdrawal.amount_to_send::text,
    'fee', p_withdrawal.fee::text,
    'destination', p_withdrawal.destination,
    'status', p_withdrawal.status,
    'tx_hash', p_withdrawal.tx_hash,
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
    'withdrawable_micro', sand_private.withdrawable(p_account)::text,
    'fee_micro', (SELECT s.withdraw_fee_micro::text FROM sand_private.settings AS s WHERE s.id = 1),
    'usdt_balance', (SELECT a.usdt_balance::text FROM sand_private.accounts AS a WHERE a.id = p_account),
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
    -- micro-USDT as text (bigint).
    'usdt_balance', a.usdt_balance::text,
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
    pg_catalog.jsonb_build_object('signed_in', false, 'usdt_balance', '0', 'grain_balance', 0)
  ELSE pg_catalog.jsonb_build_object(
    'signed_in', true,
    'usdt_balance', (SELECT a.usdt_balance::text FROM sand_private.accounts AS a WHERE a.id = s.account_id),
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

  SELECT usdt_balance INTO v_balance FROM sand_private.accounts WHERE id = v_account FOR UPDATE;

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
      'usdt_balance', v_balance::text,
      'grain_balance', COALESCE((SELECT balance FROM sand_private.grain_balances WHERE account_id = v_account), 0)
    );
  END IF;

  v_price := sand_private.grain_price();
  v_cost := p_grains::bigint * v_price;
  IF v_balance < v_cost THEN
    RAISE SQLSTATE 'PT402' USING
      MESSAGE = 'Not enough money',
      HINT = 'INSUFFICIENT_BALANCE',
      DETAIL = pg_catalog.jsonb_build_object('usdt_balance', v_balance::text, 'cost_micro', v_cost::text)::text;
  END IF;

  UPDATE sand_private.accounts
  SET usdt_balance = usdt_balance - v_cost,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = v_account
    AND usdt_balance >= v_cost
  RETURNING usdt_balance INTO v_balance;

  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT402' USING MESSAGE = 'Not enough money', HINT = 'INSUFFICIENT_BALANCE';
  END IF;

  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, grains, reference, currency)
  VALUES (v_account, 'buy_grains', -v_cost, v_balance, p_grains, p_request_id::text, 'USDT');

  PERFORM sand_private.credit_grains(v_account, p_grains);

  RETURN pg_catalog.jsonb_build_object(
    'replayed', false,
    'grains', p_grains,
    'currency', 'USDT',
    'cost', v_cost::text,
    'grain_price', v_price::text,
    'usdt_balance', v_balance::text,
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

  -- Test USDT for one grain, only when the balance (e.g. winnings) is short.
  v_price := sand_private.grain_price();
  SELECT usdt_balance INTO v_balance FROM sand_private.accounts WHERE id = v_account FOR UPDATE;
  IF v_balance < v_price THEN
    PERFORM sand_private.ledger_credit(v_account, 'test_credit', v_price, 'bot:' || v_request::text, 'USDT');
  END IF;

  UPDATE sand_private.accounts
  SET usdt_balance = usdt_balance - v_price,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = v_account
    AND usdt_balance >= v_price
  RETURNING usdt_balance INTO v_balance;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT402' USING MESSAGE = 'Not enough money', HINT = 'INSUFFICIENT_BALANCE';
  END IF;
  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, grains, reference, currency)
  VALUES (v_account, 'buy_grains', -v_price, v_balance, 1, v_request::text, 'USDT');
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

CREATE OR REPLACE FUNCTION sand_private.place_grain(p_user uuid, p_request_id uuid, p_account uuid, p_cooldown boolean)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_user uuid := p_user;
  v_now timestamptz;
  v_last timestamptz;
  v_recent_count integer := 0;

  v_cooldown_ms integer := 0;
  v_next_allowed_at timestamptz;
  v_remaining_ms integer := 0;
  v_has_cooldown_state boolean := false;
  v_replayed boolean := false;

  v_round public.rounds%ROWTYPE;
  v_existing public.grains%ROWTYPE;
  v_existing_round public.rounds%ROWTYPE;
  v_number integer;
  v_winner integer;
  v_nickname text;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Sign-in required'
      USING ERRCODE = '28000';
  END IF;

  IF p_request_id IS NULL THEN
    RAISE EXCEPTION 'Missing request ID'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(73819, 1);
  v_now := pg_catalog.clock_timestamp();

  SELECT *
  INTO v_existing
  FROM public.grains
  WHERE user_id = v_user
    AND request_id = p_request_id;
  v_replayed := FOUND;

  IF p_cooldown IS NOT FALSE THEN
    SELECT next_allowed_at, cooldown_ms
    INTO v_next_allowed_at, v_cooldown_ms
    FROM sand_private.throw_cooldowns
    WHERE user_id = v_user;
    v_has_cooldown_state := FOUND;

    IF NOT v_has_cooldown_state THEN
      SELECT created_at
      INTO v_last
      FROM public.grains
      WHERE user_id = v_user
      ORDER BY created_at DESC
      LIMIT 1;

      SELECT pg_catalog.count(*)
      INTO v_recent_count
      FROM public.grains
      WHERE user_id = v_user
        AND created_at > v_now - interval '1 minute';

      IF v_last IS NOT NULL THEN
        v_cooldown_ms := sand_private.throw_cooldown_ms(v_recent_count);
        v_next_allowed_at := v_last + (v_cooldown_ms * interval '1 millisecond');

        INSERT INTO sand_private.throw_cooldowns (user_id, next_allowed_at, cooldown_ms, updated_at)
        VALUES (v_user, v_next_allowed_at, v_cooldown_ms, v_now)
        ON CONFLICT (user_id) DO UPDATE
        SET next_allowed_at = EXCLUDED.next_allowed_at,
            cooldown_ms = EXCLUDED.cooldown_ms,
            updated_at = EXCLUDED.updated_at;
      ELSE
        v_cooldown_ms := 0;
        v_next_allowed_at := v_now;
      END IF;
    END IF;

    v_remaining_ms := GREATEST(
      0,
      CEIL(
        EXTRACT(EPOCH FROM (v_next_allowed_at - v_now)) * 1000
      )::integer
    );
  ELSE
    v_cooldown_ms := 0;
    v_next_allowed_at := v_now;
    v_remaining_ms := 0;
  END IF;

  IF v_replayed THEN
    SELECT *
    INTO v_existing_round
    FROM public.rounds
    WHERE id = v_existing.round_id;

    RETURN pg_catalog.jsonb_build_object(
      'round_id', v_existing.round_id,
      'grain_number', v_existing.number,
      'pot_cents', v_existing.number * 25,
      'pot', (v_existing.number::bigint * v_existing_round.grain_price)::text,
      'currency', v_existing_round.currency,
      'round_closed', v_existing.number = 500,
      'winner_grain', v_existing_round.winner_grain,
      'replayed', true,
      'cooldown_ms', v_cooldown_ms,
      'cooldown_remaining_ms', v_remaining_ms,
      'next_allowed_at', v_next_allowed_at
    );
  END IF;

  IF v_remaining_ms > 0 THEN
    RAISE EXCEPTION 'Wait before throwing again'
      USING
        ERRCODE = 'P0001',
        DETAIL = pg_catalog.jsonb_build_object(
          'cooldown_ms', v_cooldown_ms,
          'remaining_ms', v_remaining_ms,
          'next_allowed_at', v_next_allowed_at
        )::text;
  END IF;

  IF p_cooldown IS NOT FALSE THEN
    SELECT pg_catalog.count(*)
    INTO v_recent_count
    FROM public.grains
    WHERE user_id = v_user
      AND created_at > v_now - interval '1 minute';
  END IF;

  SELECT *
  INTO v_round
  FROM public.rounds
  WHERE status = 'open'
  ORDER BY id DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.rounds
    DEFAULT VALUES
    RETURNING * INTO v_round;
  END IF;

  v_number := v_round.grain_count + 1;

  IF p_account IS NOT NULL THEN
    SELECT a.nickname
    INTO v_nickname
    FROM sand_private.accounts AS a
    WHERE a.id = p_account;
  ELSE
    SELECT a.nickname
    INTO v_nickname
    FROM sand_private.account_sessions AS s
    JOIN sand_private.accounts AS a ON a.id = s.account_id
    WHERE s.user_id = v_user;
  END IF;

  INSERT INTO public.grains (
    round_id,
    number,
    user_id,
    nickname,
    request_id,
    created_at
  )
  VALUES (
    v_round.id,
    v_number,
    v_user,
    COALESCE(
      v_nickname,
      'Игрок-' ||
        pg_catalog.substring(
          pg_catalog.replace(v_user::text, '-', ''),
          1,
          6
        )
    ),
    p_request_id,
    v_now
  );

  IF p_cooldown IS NOT FALSE THEN
    v_cooldown_ms := sand_private.throw_cooldown_ms(v_recent_count + 1);
    v_next_allowed_at := v_now + (v_cooldown_ms * interval '1 millisecond');
    v_remaining_ms := v_cooldown_ms;

    INSERT INTO sand_private.throw_cooldowns (user_id, next_allowed_at, cooldown_ms, updated_at)
    VALUES (v_user, v_next_allowed_at, v_cooldown_ms, v_now)
    ON CONFLICT (user_id) DO UPDATE
    SET next_allowed_at = EXCLUDED.next_allowed_at,
        cooldown_ms = EXCLUDED.cooldown_ms,
        updated_at = EXCLUDED.updated_at;
  END IF;

  IF v_number = 500 THEN
    v_winner :=
      1 + pg_catalog.floor(
        pg_catalog.random() * v_number
      )::integer;

    UPDATE public.rounds
    SET
      grain_count = v_number,
      status = 'tipped',
      winner_grain = v_winner,
      ended_at = v_now
    WHERE id = v_round.id;

    INSERT INTO public.rounds DEFAULT VALUES;
  ELSE
    UPDATE public.rounds
    SET grain_count = v_number
    WHERE id = v_round.id;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'round_id', v_round.id,
    'grain_number', v_number,
    'pot_cents', v_number * 25,
    -- in the round's currency unit (micro-USDT since 026)
    'pot', (v_number::bigint * v_round.grain_price)::text,
    'currency', v_round.currency,
    'round_closed', v_number = 500,
    'winner_grain', v_winner,
    'replayed', false,
    'cooldown_ms', v_cooldown_ms,
    'cooldown_remaining_ms', v_remaining_ms,
    'next_allowed_at', v_next_allowed_at
  );
END;
$$;

REVOKE ALL ON FUNCTION sand_private.place_grain(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ payouts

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
  v_credited bigint;
  v_note text;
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
      v_credited := sand_private.ledger_credit(v_owner, 'winnings', v_winnings, 'round:' || p_round_id::text, v_round.currency);
      IF v_credited IS NULL THEN
        v_note := 'winnings for this round are already in the ledger';
      ELSIF v_round.currency = 'TON' THEN
        -- A TON round finished after 026 (cannot happen: the open round switched): no frozen TON.
        PERFORM sand_private.convert_ton_to_usdt(v_owner, 'switch-026:round:' || p_round_id::text);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_note := pg_catalog.left('payout failed: ' || SQLSTATE || ' ' || SQLERRM, 500);
    END;
  END IF;

  INSERT INTO sand_private.round_payouts (
    round_id, winner_grain, grain_id, account_id, pot, commission_percent,
    winnings, commission, status, note, paid_at, currency
  )
  VALUES (
    p_round_id, v_round.winner_grain, v_grain_id,
    CASE WHEN v_note IS NULL THEN v_owner END,
    v_pot, v_round.commission_percent, v_winnings, v_commission,
    CASE WHEN v_note IS NULL THEN 'paid' ELSE 'needs_review' END,
    v_note,
    CASE WHEN v_note IS NULL THEN pg_catalog.clock_timestamp() END,
    v_round.currency
  )
  RETURNING * INTO v_payout;

  RETURN pg_catalog.to_jsonb(v_payout) || pg_catalog.jsonb_build_object('replayed', false);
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
BEGIN
  SELECT * INTO v_payout FROM sand_private.round_payouts WHERE round_id = p_round_id FOR UPDATE;
  IF NOT FOUND OR v_payout.status <> 'needs_review' THEN
    RAISE EXCEPTION 'Round % has no payout waiting for review', p_round_id USING ERRCODE = '22023';
  END IF;
  IF sand_private.ledger_credit(p_account, 'winnings', v_payout.winnings, 'round:' || p_round_id::text, v_payout.currency) IS NULL THEN
    RAISE EXCEPTION 'Winnings of round % are already in the ledger', p_round_id USING ERRCODE = '22023';
  END IF;
  -- An old TON round paid now: the TON goes on as USDT at the switch rate (still withdrawable).
  IF v_payout.currency = 'TON' THEN
    PERFORM sand_private.convert_ton_to_usdt(p_account, 'switch-026:round:' || p_round_id::text);
  END IF;
  UPDATE sand_private.round_payouts
  SET status = 'paid',
      account_id = p_account,
      paid_at = pg_catalog.clock_timestamp(),
      note = pg_catalog.left(COALESCE(p_note, 'paid by hand') || ' (was: ' || COALESCE(note, '') || ')', 500)
  WHERE round_id = p_round_id
  RETURNING * INTO v_payout;
  RETURN pg_catalog.to_jsonb(v_payout);
END;
$$;

REVOKE ALL ON FUNCTION sand_private.pay_round_manually(bigint, uuid, text) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ the round snapshot

CREATE OR REPLACE FUNCTION public.get_round_snapshot(p_round_id bigint DEFAULT NULL, p_feed_limit integer DEFAULT 20)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH active AS (
    SELECT r.*
    FROM public.rounds AS r
    WHERE r.status = 'open'
    ORDER BY r.id DESC
    LIMIT 1
  ), shown AS (
    SELECT s.*
    FROM (
      SELECT r.*, 0 AS pick FROM public.rounds AS r WHERE r.id = p_round_id
      UNION ALL
      SELECT a.*, 1 AS pick FROM active AS a
    ) AS s
    ORDER BY s.pick
    LIMIT 1
  ), previous AS (
    SELECT r.*
    FROM public.rounds AS r
    WHERE r.status = 'tipped'
    ORDER BY r.id DESC
    LIMIT 1
  ), previous_winner AS (
    SELECT pg_catalog.jsonb_build_object(
      'winner_nickname', g.nickname,
      'winner_is_mine', COALESCE(g.user_id = auth.uid(), false),
      -- What the winner actually got, in the round's currency; NULL while the payout waits for a person.
      'prize', (SELECT po.winnings::text FROM sand_private.round_payouts AS po
                WHERE po.round_id = p.id AND po.status = 'paid')
    ) AS extra
    FROM previous AS p
    LEFT JOIN public.grains AS g ON g.round_id = p.id AND g.number = p.winner_grain
  ), feed AS (
    SELECT g.id, g.round_id, g.number, g.nickname, g.created_at,
      COALESCE(g.user_id = auth.uid(), false) AS is_mine
    FROM public.grains AS g
    WHERE g.round_id = (SELECT id FROM shown)
    ORDER BY g.number DESC
    LIMIT LEAST(GREATEST(COALESCE(p_feed_limit, 20), 1), 50)
  ), round_json AS (
    SELECT kind, jsonb_build_object(
      'id', x.id,
      'status', x.status,
      'grain_count', x.grain_count,
      'price_cents', x.price_cents,
      'currency', x.currency,
      'grain_price', x.grain_price,
      'commission_percent', x.commission_percent,
      'winner_grain', x.winner_grain,
      'started_at', x.started_at,
      'ended_at', x.ended_at
    ) AS body
    FROM (
      SELECT 'active' AS kind, a.id, a.status, a.grain_count, a.price_cents, a.currency, a.grain_price,
        a.commission_percent, a.winner_grain, a.started_at, a.ended_at FROM active AS a
      UNION ALL
      SELECT 'round', s.id, s.status, s.grain_count, s.price_cents, s.currency, s.grain_price,
        s.commission_percent, s.winner_grain, s.started_at, s.ended_at FROM shown AS s
      UNION ALL
      SELECT 'previous', p.id, p.status, p.grain_count, p.price_cents, p.currency, p.grain_price,
        p.commission_percent, p.winner_grain, p.started_at, p.ended_at FROM previous AS p
    ) AS x
  )
  SELECT jsonb_build_object(
    'active', (SELECT body FROM round_json WHERE kind = 'active'),
    'round', (SELECT body FROM round_json WHERE kind = 'round'),
    'previous', (SELECT body FROM round_json WHERE kind = 'previous') || (SELECT extra FROM previous_winner),
    'grains', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', f.id,
        'round_id', f.round_id,
        'number', f.number,
        'nickname', f.nickname,
        'created_at', f.created_at,
        'is_mine', f.is_mine
      ) ORDER BY f.number DESC)
      FROM feed AS f
    ), '[]'::jsonb),
    'mine', COALESCE((
      SELECT jsonb_agg(g.number ORDER BY g.number DESC)
      FROM public.grains AS g
      WHERE g.round_id = (SELECT id FROM shown)
        AND auth.uid() IS NOT NULL
        AND g.user_id = auth.uid()
    ), '[]'::jsonb)
  );
$$;

-- ------------------------------------------------------------ top-ups

DROP FUNCTION IF EXISTS public.create_topup(uuid, text, numeric, bigint, text);

-- p_provider 'usdt': p_amount micro-USDT; 'ton': p_amount nanoTON (credited as
-- USDT at the rate of the transfer); 'stars': p_amount stars, p_credit_micro
-- what the balance gets.
CREATE OR REPLACE FUNCTION public.create_topup(
  p_payment_id uuid, p_provider text, p_amount numeric, p_credit_micro bigint, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_account uuid;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  v_account := sand_private.require_account(v_user);

  IF p_payment_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Missing payment ID', HINT = 'INVALID_PAYMENT_ID';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM sand_private.payments
      WHERE (account_id = v_account OR user_id = v_user) AND status = 'created'
        AND created_at > pg_catalog.clock_timestamp() - interval '1 hour') >= 20 THEN
    RAISE SQLSTATE 'PT429' USING MESSAGE = 'Too many unpaid top-ups', HINT = 'TOO_MANY_PAYMENTS';
  END IF;

  IF p_provider IN ('ton', 'usdt') THEN
    IF p_amount IS NULL OR p_amount < 1 OR p_amount > 10000000000000 OR p_amount <> pg_catalog.trunc(p_amount) THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid amount', HINT = 'INVALID_AMOUNT';
    END IF;
    INSERT INTO sand_private.payments (id, user_id, account_id, kind, provider, currency, amount)
    VALUES (p_payment_id, v_user, v_account, 'topup', p_provider, pg_catalog.upper(p_provider), p_amount);
  ELSIF p_provider = 'stars' THEN
    IF p_amount IS NULL OR p_amount < 1 OR p_amount > 100000 OR p_amount <> pg_catalog.trunc(p_amount)
       OR p_credit_micro IS NULL OR p_credit_micro < 1 OR p_credit_micro > 10000000000000
       -- At most 0.1 USDT per star (a rate typo must not mint money).
       OR p_credit_micro > p_amount * 100000 THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid amount', HINT = 'INVALID_AMOUNT';
    END IF;
    INSERT INTO sand_private.payments (id, user_id, account_id, kind, provider, currency, amount, credit_micro)
    VALUES (p_payment_id, v_user, v_account, 'topup', 'stars', 'XTR', p_amount, p_credit_micro);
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

  -- An invoice made before 026 promised TON: it is paid in USDT at the switch rate.
  v_credit := COALESCE(v_payment.credit_micro, sand_private.switch_to_micro(v_payment.credit_nanoton));
  IF v_credit IS NULL OR v_credit <= 0 THEN
    RETURN pg_catalog.jsonb_build_object('found', true, 'applied', false, 'mismatch', true);
  END IF;

  UPDATE sand_private.payments
  SET status = 'paid',
      provider_ref = p_charge_id,
      received = p_stars,
      credited_micro = v_credit,
      paid_at = pg_catalog.clock_timestamp()
  WHERE id = v_payment.id;

  PERFORM sand_private.ledger_credit(v_payment.account_id, 'topup_stars', v_credit, 'stars:' || p_charge_id, 'USDT');

  RETURN pg_catalog.jsonb_build_object('found', true, 'applied', true);
END;
$$;

DROP FUNCTION IF EXISTS public.grant_test_coins(uuid, bigint, text);

CREATE OR REPLACE FUNCTION public.grant_test_coins(p_request_id uuid, p_amount_micro bigint, p_gateway_secret text)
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
  IF p_amount_micro IS NULL OR p_amount_micro <= 0 OR p_amount_micro > 10000000 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Test top-up: from 0 to 10 USDT', HINT = 'INVALID_AMOUNT';
  END IF;

  v_balance := sand_private.ledger_credit(v_account, 'test_credit', p_amount_micro, 'test:' || p_request_id::text, 'USDT');
  IF v_balance IS NULL THEN
    SELECT account_id INTO v_owner FROM sand_private.ton_ledger
    WHERE entry_type = 'test_credit' AND reference = 'test:' || p_request_id::text;
    IF v_owner IS DISTINCT FROM v_account THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'request_id already used', HINT = 'REQUEST_ID_REUSED';
    END IF;
    SELECT usdt_balance INTO v_balance FROM sand_private.accounts WHERE id = v_account;
    RETURN pg_catalog.jsonb_build_object('replayed', true, 'credited_micro', p_amount_micro::text, 'usdt_balance', v_balance::text);
  END IF;

  RETURN pg_catalog.jsonb_build_object('replayed', false, 'credited_micro', p_amount_micro::text, 'usdt_balance', v_balance::text);
END;
$$;

REVOKE ALL ON FUNCTION public.grant_test_coins(uuid, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.grant_test_coins(uuid, bigint, text) TO authenticated;

-- ------------------------------------------------------------ withdrawals

DROP FUNCTION IF EXISTS public.request_withdrawal(uuid, bigint, text, bigint);

CREATE OR REPLACE FUNCTION public.request_withdrawal(
  p_request_id uuid, p_amount_micro bigint, p_gateway_secret text, p_min_micro bigint DEFAULT 1000000)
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
  v_fee bigint := (SELECT withdraw_fee_micro FROM sand_private.settings WHERE id = 1);
  -- The player always gets something: the minimum is above the fee.
  v_min bigint := GREATEST(COALESCE(p_min_micro, 1000000), v_fee + 1, 1);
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

  IF p_amount_micro IS NULL OR p_amount_micro < v_min OR p_amount_micro > 10000000000000 THEN
    RAISE SQLSTATE 'PT400' USING
      MESSAGE = 'Amount below the minimum',
      HINT = 'AMOUNT_TOO_SMALL',
      DETAIL = pg_catalog.jsonb_build_object('min_micro', v_min::text)::text;
  END IF;

  SELECT subject, linked_at INTO v_wallet, v_linked_at
  FROM sand_private.account_identities
  WHERE account_id = v_account AND provider = 'ton';
  IF v_wallet IS NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Link a TON wallet first', HINT = 'WALLET_REQUIRED';
  END IF;

  v_withdrawable := sand_private.withdrawable(v_account);
  IF p_amount_micro > v_withdrawable THEN
    RAISE SQLSTATE 'PT402' USING
      MESSAGE = 'Only winnings can be withdrawn',
      HINT = 'NOT_WITHDRAWABLE',
      DETAIL = pg_catalog.jsonb_build_object('withdrawable_micro', v_withdrawable::text)::text;
  END IF;

  INSERT INTO sand_private.withdrawals (id, account_id, amount, fee, amount_to_send, currency, destination, wallet_linked_at)
  VALUES (p_request_id, v_account, p_amount_micro, v_fee, p_amount_micro - v_fee, 'USDT', v_wallet, v_linked_at)
  RETURNING * INTO v_existing;

  -- The full amount leaves the balance: what is sent ('withdrawal') and the
  -- game's network fee ('withdrawal_fee'), same reference.
  PERFORM sand_private.ledger_debit(v_account, 'withdrawal', p_amount_micro - v_fee, 'withdrawal:' || p_request_id::text, 'USDT');
  IF v_fee > 0 THEN
    PERFORM sand_private.ledger_debit(v_account, 'withdrawal_fee', v_fee, 'withdrawal:' || p_request_id::text, 'USDT');
  END IF;

  RETURN sand_private.withdrawals_state(v_account)
    || pg_catalog.jsonb_build_object('replayed', false, 'withdrawal', sand_private.withdrawal_json(v_existing));
END;
$$;

REVOKE ALL ON FUNCTION public.request_withdrawal(uuid, bigint, text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_withdrawal(uuid, bigint, text, bigint) TO authenticated;

CREATE OR REPLACE FUNCTION public.admin_reject_withdrawal(p_withdrawal_id uuid, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_withdrawal sand_private.withdrawals%ROWTYPE;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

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
  -- A TON request made before 026: the TON comes back as USDT (withdrawable again).
  IF v_withdrawal.currency = 'TON' THEN
    PERFORM sand_private.convert_ton_to_usdt(v_withdrawal.account_id, 'switch-026:withdrawal:' || p_withdrawal_id::text);
  END IF;
  RETURN sand_private.withdrawal_json(v_withdrawal) || pg_catalog.jsonb_build_object('changed', true);
END;
$$;

-- ------------------------------------------------------------ the scan (4, 5)

-- One incoming transfer, already stored: credit it, or say why not — at once.
-- TON is credited at the last known reliable TON/USD rate (settings.ton_usd_rate),
-- recorded with the transfer. p_min_nanoton: TON under this floor is never
-- credited (refund only). Returns the new status.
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
  v_min bigint := GREATEST(COALESCE(p_min_micro, 1000000), 1);
BEGIN
  SELECT * INTO v_row FROM sand_private.ton_transfers WHERE tx_hash = p_tx_hash FOR UPDATE;
  IF NOT FOUND OR v_row.status <> 'seen' THEN
    RETURN v_row.status;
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
    ELSIF v_row.currency = 'TON' AND v_row.value < GREATEST(COALESCE(p_min_nanoton, 100000000), 1) THEN
      -- Under the TON floor: never credited, no rate needed (refund only).
      v_status := 'ignored';
      v_note := 'below the TON minimum ' || GREATEST(COALESCE(p_min_nanoton, 100000000), 1)::text || ' nanoTON';
      v_account := NULL;
    ELSE
      IF v_row.currency = 'USDT' THEN
        v_credit := v_row.value::bigint;
      ELSE
        SELECT ton_usd_rate, ton_usd_rate_at INTO v_rate, v_rate_at FROM sand_private.settings WHERE id = 1;
        v_credit := pg_catalog.floor(v_row.value * v_rate / 1000)::bigint;
      END IF;

      IF v_credit < v_min THEN
        v_status := 'ignored';
        v_note := 'below minimum ' || v_min::text || ' micro-USDT (' || COALESCE(v_credit, 0)::text || ')';
        v_account := NULL;
      ELSE
        PERFORM sand_private.ledger_credit(v_account,
          CASE WHEN v_row.currency = 'USDT' THEN 'topup_usdt' ELSE 'topup_ton' END,
          v_credit, 'tx:' || v_row.tx_hash, 'USDT');
        IF v_found THEN
          UPDATE sand_private.payments
          SET status = 'paid',
              provider_ref = COALESCE(provider_ref, v_row.tx_hash),
              received = COALESCE(received, 0) + v_row.value,
              credited_micro = COALESCE(credited_micro, 0) + v_credit,
              paid_at = COALESCE(paid_at, pg_catalog.clock_timestamp())
          WHERE id = v_payment.id;
        ELSE
          v_note := 'by sender wallet';
        END IF;
        v_status := 'credited';
        UPDATE sand_private.ton_transfers
        SET usd_rate = v_rate, usd_rate_at = v_rate_at, credited_micro = v_credit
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

-- The last known reliable TON/USD rate (part 4). The Worker passes a fresh rate
-- only when two independent sources agree within 2 %; NULL just reads it.
-- Jump limit: a rate more than 15 % away from the last known one is refused
-- (logged: WARNING here, 'refused' in the answer for the Worker's log) unless
-- the last known one is older than 6 hours.
-- Returns {rate, at, sources, refused}.
CREATE OR REPLACE FUNCTION sand_private.note_ton_usd_rate(p_rate numeric, p_sources jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_settings sand_private.settings%ROWTYPE;
  v_refused boolean := false;
BEGIN
  SELECT * INTO v_settings FROM sand_private.settings WHERE id = 1 FOR UPDATE;
  IF p_rate BETWEEN 0.05 AND 100
     AND pg_catalog.abs(p_rate / v_settings.ton_usd_rate - 1) > 0.15
     AND v_settings.ton_usd_rate_at > pg_catalog.clock_timestamp() - interval '6 hours' THEN
    v_refused := true;
    RAISE WARNING 'TON/USD % refused: more than 15%% away from the last known % (%), younger than 6 hours',
      p_rate, v_settings.ton_usd_rate, v_settings.ton_usd_rate_at;
  ELSIF p_rate BETWEEN 0.05 AND 100 THEN
    UPDATE sand_private.settings
    SET ton_usd_rate = pg_catalog.round(p_rate, 6),
        ton_usd_rate_at = pg_catalog.clock_timestamp(),
        ton_usd_rate_sources = CASE WHEN pg_catalog.jsonb_typeof(p_sources) IN ('array', 'object')
                                    AND pg_catalog.length(p_sources::text) <= 500 THEN p_sources END
    WHERE id = 1;
  END IF;
  SELECT * INTO v_settings FROM sand_private.settings WHERE id = 1;
  RETURN pg_catalog.jsonb_build_object('rate', v_settings.ton_usd_rate::text, 'at', v_settings.ton_usd_rate_at,
    'sources', v_settings.ton_usd_rate_sources, 'refused', v_refused);
END;
$$;

REVOKE ALL ON FUNCTION sand_private.note_ton_usd_rate(numeric, jsonb) FROM PUBLIC, anon, authenticated;

-- Worker only (/api/config): the money settings the page shows.
CREATE OR REPLACE FUNCTION public.get_money_settings(p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  RETURN (SELECT pg_catalog.jsonb_build_object('withdraw_fee_micro', s.withdraw_fee_micro::text,
            'grain_price_micro', s.grain_price_micro::text) FROM sand_private.settings AS s WHERE s.id = 1);
END;
$$;

REVOKE ALL ON FUNCTION public.get_money_settings(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_money_settings(text) TO anon;

-- Worker only (a TON top-up quote): note a fresh agreed rate, get the one in force.
CREATE OR REPLACE FUNCTION public.update_ton_usd_rate(p_rate numeric, p_sources jsonb, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  RETURN sand_private.note_ton_usd_rate(p_rate, p_sources);
END;
$$;

REVOKE ALL ON FUNCTION public.update_ton_usd_rate(numeric, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_ton_usd_rate(numeric, jsonb, text) TO anon;

DROP FUNCTION IF EXISTS public.confirm_ton_transfers(jsonb, jsonb, text, bigint, jsonb);

-- Worker (cron), without a player JWT.
-- p_transfers: incoming, [{"currency": "TON"|"USDT", "tx_hash", "lt", "utime",
--   "value" (nanoTON | micro-USDT), "sender": "0:<hex>"|null (USDT: the jetton
--   sender's wallet), "comment", "payment_id", "jetton_wallet" (USDT: the
--   notifying jetton wallet)}].
-- p_ton_rate: {"rate", "sources"} — a fresh TON/USD rate two sources agreed on
--   (noted BEFORE the transfers are credited), or NULL (the last known one is used).
-- p_min_nanoton: the TON floor (TOPUP_MIN_NANOTON).
-- p_outgoing: [{"currency", "kind": "w"|"r", "ref", "tx_hash", "lt",
--   "destination": "0:<hex>" (USDT: the receiving owner), "value", "jetton_wallet" (USDT)}].
-- p_usdt_wallet: {"owner": game wallet, "wallet": its USDT jetton wallet} to keep.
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
  v_unsettled jsonb := '[]'::jsonb;
  v_hash text;
  v_rate_note jsonb;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  -- ---- the game's USDT jetton wallet, as the Worker derived it from the master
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

  -- ---- the last known reliable TON/USD rate: a fresh one first, if the sources agreed
  IF pg_catalog.jsonb_typeof(p_ton_rate) = 'object' AND p_ton_rate ->> 'rate' ~ '^[0-9]{1,3}(\.[0-9]{1,12})?$' THEN
    v_rate_note := sand_private.note_ton_usd_rate((p_ton_rate ->> 'rate')::numeric, p_ton_rate -> 'sources');
  END IF;

  -- ---- incoming: each transaction stored once, ever
  FOR v_transfer IN
    SELECT CASE WHEN t.currency = 'USDT' THEN 'USDT' ELSE 'TON' END AS currency,
           t.payment_id, t.tx_hash, t.value, t.lt, t.utime, t.jetton_wallet,
           CASE WHEN t.sender ~ '^-?[0-9]+:[0-9a-f]{64}$' THEN t.sender END AS sender,
           NULLIF(pg_catalog.left(t.comment, 120), '') AS comment
    FROM pg_catalog.jsonb_to_recordset(CASE WHEN pg_catalog.jsonb_typeof(p_transfers) = 'array' THEN p_transfers ELSE '[]'::jsonb END)
      AS t(currency text, payment_id uuid, tx_hash text, value numeric, lt numeric, utime bigint,
           jetton_wallet text, sender text, comment text)
    WHERE t.tx_hash IS NOT NULL AND t.value IS NOT NULL
      AND pg_catalog.char_length(t.tx_hash) BETWEEN 1 AND 128
    ORDER BY t.lt ASC NULLS LAST, t.tx_hash
  LOOP
    -- USDT counts only from the game's own USDT jetton wallet: a fake jetton is never stored.
    IF v_transfer.currency = 'USDT' AND (v_jetton IS NULL OR v_transfer.jetton_wallet IS DISTINCT FROM v_jetton) THEN
      v_foreign := v_foreign + 1;
      CONTINUE;
    END IF;
    INSERT INTO sand_private.ton_transfers (tx_hash, lt, payment_id, value, status, sender, comment, currency, tx_at)
    VALUES (v_transfer.tx_hash, v_transfer.lt, v_transfer.payment_id, pg_catalog.trunc(v_transfer.value), 'seen',
            v_transfer.sender, v_transfer.comment, v_transfer.currency,
            CASE WHEN v_transfer.utime BETWEEN 1 AND 99999999999 THEN pg_catalog.to_timestamp(v_transfer.utime) END)
    ON CONFLICT (tx_hash) DO NOTHING;
    CONTINUE WHEN NOT FOUND;
    v_hashes := v_hashes || v_transfer.tx_hash;
  END LOOP;

  -- ---- settle the new ones at once (oldest first)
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

  -- ---- outgoing: withdrawals sent and refunds, each in its own currency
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
      ELSIF v_out.kind = 'w' AND v_out.ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT * INTO v_withdrawal FROM sand_private.withdrawals WHERE id = v_out.ref::uuid FOR UPDATE;
        IF NOT FOUND THEN
          v_note := 'no such withdrawal';
        ELSIF v_withdrawal.status = 'sent' AND v_withdrawal.tx_hash = v_out.tx_hash THEN
          NULL; -- seen before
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
          v_sent := v_sent + 1;
        END IF;
      ELSIF v_out.kind = 'r' AND v_out.ref ~ '^[0-9]{1,18}$' THEN
        SELECT * INTO v_refund FROM sand_private.ton_transfers WHERE id = v_out.ref::bigint FOR UPDATE;
        IF NOT FOUND THEN
          v_note := 'no such transfer';
        ELSIF v_refund.status = 'refunded' AND v_refund.refund_tx_hash = v_out.tx_hash THEN
          NULL; -- seen before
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
    'foreign_jettons', v_foreign, 'withdrawals_sent', v_sent, 'refunded', v_refunded, 'unsettled', v_unsettled);
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_ton_transfers(jsonb, jsonb, text, bigint, jsonb, jsonb, jsonb, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_ton_transfers(jsonb, jsonb, text, bigint, jsonb, jsonb, jsonb, bigint) TO anon;

-- The scan position, plus what the scan needs from the database: the game's
-- USDT jetton wallet (derived once) and the last known TON/USD rate.
CREATE OR REPLACE FUNCTION public.get_ton_scan_state(p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  RETURN COALESCE((SELECT state FROM sand_private.ton_scan_state WHERE id = 1), '{}'::jsonb)
    || (SELECT pg_catalog.jsonb_build_object(
          'usdt_wallet', s.usdt_jetton_wallet,
          'usdt_wallet_owner', s.usdt_wallet_owner,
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
  -- Dust, not worth a refund: under 0.01 TON / 0.01 USDT.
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
          'wallet_linked_at', w.wallet_linked_at
        ) ORDER BY w.created_at DESC)
      FROM sand_private.withdrawals AS w
      JOIN sand_private.accounts AS a ON a.id = w.account_id
      WHERE w.id IN (SELECT n.id FROM sand_private.withdrawals AS n ORDER BY n.created_at DESC LIMIT v_limit)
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
          'seen_at', t.seen_at
        ) ORDER BY t.seen_at DESC, t.id DESC)
      FROM (SELECT * FROM sand_private.ton_transfers AS u
            WHERE u.status IN ('unmatched', 'ignored', 'failed')
              AND u.value >= CASE WHEN u.currency = 'USDT' THEN c_dust_usdt ELSE c_dust_ton END
            ORDER BY u.seen_at DESC, u.id DESC LIMIT v_limit) AS t
    ), '[]'::jsonb),
    'dust', (SELECT pg_catalog.count(*) FROM sand_private.ton_transfers AS d
             WHERE d.status IN ('unmatched', 'ignored', 'failed')
               AND d.value < CASE WHEN d.currency = 'USDT' THEN c_dust_usdt ELSE c_dust_ton END),
    -- The TON/USD rate TON top-ups are credited at now, and when the sources last agreed.
    'ton_usd_rate', (SELECT pg_catalog.jsonb_build_object('rate', s.ton_usd_rate::text, 'at', s.ton_usd_rate_at,
                       'sources', s.ton_usd_rate_sources) FROM sand_private.settings AS s WHERE s.id = 1)
  );
END;
$$;

-- ------------------------------------------------------------ the switch itself

-- Every non-zero TON balance into USDT at the switch rate (part 2). A plain
-- SELECT: the guards see only the game's conversion function on the stack.
SELECT sand_private.convert_ton_to_usdt(a.id, 'switch-026:' || a.id::text)
FROM sand_private.accounts AS a
WHERE a.ton_balance > 0
ORDER BY a.id;

-- The open round goes on in USDT at the new grain price (part 3).
UPDATE public.rounds
SET currency = 'USDT', grain_price = sand_private.grain_price()
WHERE status = 'open' AND currency = 'TON';

-- Stop here if the books do not balance per currency, or TON is left anywhere.
DO $$
DECLARE
  v_broken integer;
  v_rate numeric;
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
    RAISE EXCEPTION '026: % profiles whose balance is not the sum of their ledger', v_broken;
  END IF;
  IF EXISTS (SELECT 1 FROM sand_private.accounts WHERE ton_balance <> 0) THEN
    RAISE EXCEPTION '026: a TON balance is left after the switch';
  END IF;
  SELECT ton_usd_switch_rate INTO v_rate FROM sand_private.settings WHERE id = 1;
  RAISE NOTICE '026: TON → USDT at % USD/TON: % profiles, % micro-USDT credited; open round now USDT',
    v_rate,
    (SELECT pg_catalog.count(DISTINCT account_id) FROM sand_private.ton_ledger WHERE entry_type = 'currency_switch' AND currency = 'TON'),
    (SELECT COALESCE(pg_catalog.sum(amount), 0) FROM sand_private.ton_ledger
     WHERE entry_type IN ('currency_switch', 'converted_winnings') AND currency = 'USDT');
END;
$$;

COMMIT;

-- Verification after applying:
-- 1. SELECT ton_usd_switch_rate, grain_price_micro FROM sand_private.settings;          -- the rate used, 10000
-- 2. Books per currency (no rows):
--    SELECT a.id FROM sand_private.accounts a LEFT JOIN sand_private.ton_ledger l ON l.account_id = a.id
--    GROUP BY a.id, a.ton_balance, a.usdt_balance
--    HAVING a.ton_balance <> COALESCE(sum(l.amount) FILTER (WHERE l.currency = 'TON'), 0)
--        OR a.usdt_balance <> COALESCE(sum(l.amount) FILTER (WHERE l.currency = 'USDT'), 0);
-- 3. SELECT id, status, currency, grain_price, grain_count FROM public.rounds ORDER BY id DESC LIMIT 2;  -- open: USDT, 10000
-- 4. After the first scan of the new Worker: SELECT usdt_jetton_wallet FROM sand_private.settings;  -- not NULL
-- 5. A hand edit is still refused (42501):
--    UPDATE sand_private.accounts SET usdt_balance = usdt_balance + 1 WHERE id = '<profile>';
