-- Money rules (night audit 2, 15.10).
--
-- M2  One grain price, in the database: sand_private.settings.grain_price_nanoton
--     (0.01 TON now). buy_grains charges it itself (the Worker no longer sends
--     a price) and every new round takes it as its pot price, so the pot always
--     equals what the grains cost. Changing it: see docs/account-setup.md.
-- M1  A Stars invoice is good for 1 hour: an older one is refused at
--     pre-checkout (before Telegram takes the stars). A payment Telegram has
--     already taken is still credited (confirm_stars_payment is unchanged).
-- L4  create_topup refuses a Stars rate above 0.1 TON per star.
-- L7  At most 20 unpaid top-ups an hour per session as well as per profile
--     (a session hopping between free profiles no longer gets 20 for each).
-- L1  A top-up transfer below the minimum (p_min_nanoton, from the Worker's
--     TOPUP_MIN_NANOTON; 0.5 TON by default) is parked as 'ignored' for a person.
-- L6  An old 'grains' payment with no profile is parked as 'ignored', not
--     reported as credited.
--
-- Apply after 017, together with the Worker release of the same date.

BEGIN;

-- ------------------------------------------------------------------ M2

CREATE TABLE IF NOT EXISTS sand_private.settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  grain_price_nanoton bigint NOT NULL
    CONSTRAINT settings_grain_price_check CHECK (grain_price_nanoton BETWEEN 1 AND 10000000000),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

ALTER TABLE sand_private.settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE sand_private.settings FROM PUBLIC, anon, authenticated;

INSERT INTO sand_private.settings (id, grain_price_nanoton) VALUES (1, 10000000)
ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION sand_private.grain_price()
RETURNS bigint
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_price bigint;
BEGIN
  SELECT grain_price_nanoton INTO v_price FROM sand_private.settings WHERE id = 1;
  IF v_price IS NULL THEN
    RAISE EXCEPTION 'Grain price is not set (sand_private.settings)' USING ERRCODE = '22023';
  END IF;
  RETURN v_price;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.grain_price() FROM PUBLIC, anon, authenticated;

-- New rounds take the price of the moment; a running round keeps its own.
ALTER TABLE public.rounds ALTER COLUMN grain_price_nanoton SET DEFAULT sand_private.grain_price();

-- The price is no longer a parameter.
DROP FUNCTION IF EXISTS public.buy_grains(uuid, integer, bigint, text);

-- Worker, player JWT: buys p_grains with the TON balance at the database's
-- price. Idempotent by p_request_id: a repeated request returns the first
-- result and is never charged twice.
CREATE OR REPLACE FUNCTION public.buy_grains(
  p_request_id uuid,
  p_grains integer,
  p_gateway_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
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

  -- One change of this account at a time; also orders the replay check.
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
      'cost_nanoton', (-v_entry.amount)::text,
      'ton_balance', v_balance::text,
      'grain_balance', COALESCE((SELECT balance FROM sand_private.grain_balances WHERE account_id = v_account), 0)
    );
  END IF;

  v_price := sand_private.grain_price();
  v_cost := p_grains::bigint * v_price;
  IF v_balance < v_cost THEN
    RAISE SQLSTATE 'PT402' USING
      MESSAGE = 'Not enough TON',
      HINT = 'INSUFFICIENT_TON',
      DETAIL = pg_catalog.jsonb_build_object('ton_balance', v_balance::text, 'cost_nanoton', v_cost::text)::text;
  END IF;

  UPDATE sand_private.accounts
  SET ton_balance = ton_balance - v_cost,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = v_account
    AND ton_balance >= v_cost
  RETURNING ton_balance INTO v_balance;

  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT402' USING MESSAGE = 'Not enough TON', HINT = 'INSUFFICIENT_TON';
  END IF;

  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, grains, reference)
  VALUES (v_account, 'buy_grains', -v_cost, v_balance, p_grains, p_request_id::text);

  PERFORM sand_private.credit_grains(v_account, p_grains);

  RETURN pg_catalog.jsonb_build_object(
    'replayed', false,
    'grains', p_grains,
    'cost_nanoton', v_cost::text,
    'grain_price_nanoton', v_price::text,
    'ton_balance', v_balance::text,
    'grain_balance', (SELECT balance FROM sand_private.grain_balances WHERE account_id = v_account)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.buy_grains(uuid, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.buy_grains(uuid, integer, text) TO authenticated;

-- ------------------------------------------------------------- M1

CREATE OR REPLACE FUNCTION public.check_stars_payment(
  p_payment_id uuid,
  p_stars integer,
  p_gateway_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  RETURN pg_catalog.jsonb_build_object('ok', EXISTS (
    SELECT 1 FROM sand_private.payments
    WHERE id = p_payment_id
      AND provider = 'stars'
      AND status = 'created'
      AND amount = p_stars
      -- The rate of an invoice holds for an hour; after that a new one is needed.
      AND created_at > pg_catalog.now() - interval '1 hour'
  ));
END;
$$;

REVOKE ALL ON FUNCTION public.check_stars_payment(uuid, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_stars_payment(uuid, integer, text) TO anon;

-- --------------------------------------------------------- L4 + L7

CREATE OR REPLACE FUNCTION public.create_topup(
  p_payment_id uuid,
  p_provider text,
  p_amount numeric,
  p_credit_nanoton bigint,
  p_gateway_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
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

  -- Unpaid top-ups are cheap to create; keep a profile, and a session hopping
  -- between profiles, from piling them up. Older ones no longer count.
  IF (SELECT pg_catalog.count(*) FROM sand_private.payments
      WHERE (account_id = v_account OR user_id = v_user) AND status = 'created'
        AND created_at > pg_catalog.clock_timestamp() - interval '1 hour') >= 20 THEN
    RAISE SQLSTATE 'PT429' USING MESSAGE = 'Too many unpaid top-ups', HINT = 'TOO_MANY_PAYMENTS';
  END IF;

  IF p_provider = 'ton' THEN
    IF p_amount IS NULL OR p_amount < 1 OR p_amount > 10000000000000 OR p_amount <> pg_catalog.trunc(p_amount) THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid amount', HINT = 'INVALID_AMOUNT';
    END IF;
    INSERT INTO sand_private.payments (id, user_id, account_id, kind, provider, currency, amount)
    VALUES (p_payment_id, v_user, v_account, 'topup', 'ton', 'TON', p_amount);
  ELSIF p_provider = 'stars' THEN
    IF p_amount IS NULL OR p_amount < 1 OR p_amount > 100000 OR p_amount <> pg_catalog.trunc(p_amount)
       OR p_credit_nanoton IS NULL OR p_credit_nanoton < 1 OR p_credit_nanoton > 10000000000000
       -- At most 0.1 TON per star (a rate typo must not mint TON).
       OR p_credit_nanoton > p_amount * 100000000 THEN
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

CREATE INDEX IF NOT EXISTS payments_user_created_idx ON sand_private.payments (user_id, created_at DESC) WHERE status = 'created';

-- --------------------------------------------------------- L1 + L6

DROP FUNCTION IF EXISTS public.confirm_ton_transfers(jsonb, jsonb, text);

-- Worker (cron), without a player JWT. As in 012, plus p_min_nanoton.
CREATE OR REPLACE FUNCTION public.confirm_ton_transfers(
  p_transfers jsonb,
  p_scan_state jsonb,
  p_gateway_secret text,
  p_min_nanoton bigint DEFAULT 500000000
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_transfer record;
  v_payment sand_private.payments%ROWTYPE;
  v_status text;
  v_note text;
  v_applied integer := 0;
  v_failed integer := 0;
  v_grains integer;
  v_min bigint := GREATEST(COALESCE(p_min_nanoton, 500000000), 1);
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  FOR v_transfer IN
    SELECT t.payment_id, t.tx_hash, t.value, t.lt
    FROM pg_catalog.jsonb_to_recordset(COALESCE(p_transfers, '[]'::jsonb))
      AS t(payment_id uuid, tx_hash text, value numeric, lt numeric)
    WHERE t.payment_id IS NOT NULL AND t.tx_hash IS NOT NULL AND t.value IS NOT NULL
      AND pg_catalog.char_length(t.tx_hash) BETWEEN 1 AND 128
    -- Oldest first: the order the money actually arrived in.
    ORDER BY t.lt ASC NULLS LAST, t.tx_hash
  LOOP
    -- Each transaction is looked at once, ever.
    INSERT INTO sand_private.ton_transfers (tx_hash, lt, payment_id, value, status)
    VALUES (v_transfer.tx_hash, v_transfer.lt, v_transfer.payment_id, pg_catalog.trunc(v_transfer.value), 'seen')
    ON CONFLICT (tx_hash) DO NOTHING;
    CONTINUE WHEN NOT FOUND;

    v_note := NULL;
    BEGIN
      SELECT * INTO v_payment
      FROM sand_private.payments
      WHERE id = v_transfer.payment_id AND provider = 'ton'
      FOR UPDATE;

      IF NOT FOUND THEN
        v_status := 'unmatched';
      ELSIF v_transfer.value <= 0 OR v_transfer.value > 9000000000000000000
            OR v_transfer.value <> pg_catalog.trunc(v_transfer.value) THEN
        v_status := 'ignored';
      ELSIF v_payment.kind = 'topup' AND v_transfer.value < v_min THEN
        -- Below the minimum top-up: not credited automatically (L1).
        v_status := 'ignored';
        v_note := 'below minimum ' || v_min::text;
      ELSIF v_payment.kind = 'topup' THEN
        -- What arrived is what the balance gets; every transfer counts once.
        PERFORM sand_private.ledger_credit(v_payment.account_id, 'topup_ton', v_transfer.value::bigint, 'tx:' || v_transfer.tx_hash);
        UPDATE sand_private.payments
        SET status = 'paid',
            provider_ref = COALESCE(provider_ref, v_transfer.tx_hash),
            received = COALESCE(received, 0) + v_transfer.value,
            ton_credited = COALESCE(ton_credited, 0) + v_transfer.value::bigint,
            paid_at = COALESCE(paid_at, pg_catalog.clock_timestamp())
        WHERE id = v_payment.id;
        v_status := 'credited';
      ELSIF v_payment.account_id IS NULL THEN
        -- An old direct purchase with no profile to give the grains to (L6).
        v_status := 'ignored';
        v_note := 'grains payment without a profile';
      ELSIF v_payment.status = 'created' THEN
        -- Old direct purchase (009/010 rule): grains in proportion to what arrived.
        v_grains := LEAST(pg_catalog.floor(v_transfer.value * v_payment.grains / v_payment.amount), 1000000)::integer;
        UPDATE sand_private.payments
        SET status = 'paid',
            provider_ref = v_transfer.tx_hash,
            received = v_transfer.value,
            grains_credited = v_grains,
            paid_at = pg_catalog.clock_timestamp()
        WHERE id = v_payment.id;
        PERFORM sand_private.credit_grains(v_payment.account_id, v_grains);
        v_status := 'credited';
      ELSE
        v_status := 'ignored';
      END IF;

      UPDATE sand_private.ton_transfers SET status = v_status, note = v_note WHERE tx_hash = v_transfer.tx_hash;
      IF v_status = 'credited' THEN
        v_applied := v_applied + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- Kept for a person to look at; the rest of the batch goes on.
      UPDATE sand_private.ton_transfers
      SET status = 'failed', note = pg_catalog.left(SQLSTATE || ': ' || SQLERRM, 500)
      WHERE tx_hash = v_transfer.tx_hash;
      v_failed := v_failed + 1;
    END;
  END LOOP;

  IF p_scan_state IS NOT NULL AND pg_catalog.jsonb_typeof(p_scan_state) = 'object' THEN
    INSERT INTO sand_private.ton_scan_state (id, state) VALUES (1, p_scan_state)
    ON CONFLICT (id) DO UPDATE
      SET state = EXCLUDED.state,
          updated_at = pg_catalog.clock_timestamp();
  END IF;

  RETURN pg_catalog.jsonb_build_object('applied', v_applied, 'failed', v_failed);
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_ton_transfers(jsonb, jsonb, text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_ton_transfers(jsonb, jsonb, text, bigint) TO anon;

COMMIT;

-- Verification after applying:
-- 1. SELECT grain_price_nanoton FROM sand_private.settings;            -- 10000000
-- 2. Buying 10 grains costs 10 × that; the next new round has the same grain_price_nanoton.
-- 3. A Stars payment created 2 hours ago -> check_stars_payment {"ok": false}.
-- 4. Review queue: SELECT * FROM sand_private.ton_transfers WHERE status IN ('ignored', 'failed');
