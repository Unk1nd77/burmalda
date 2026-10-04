-- Player account = TON wallet, and every throw spends one purchased grain.
--
-- A session links a wallet after the Worker has verified its ton_proof.
-- Purchased grains belong to the wallet, so any session linked to the same
-- wallet (another browser or device) shares one balance. There are no free
-- throws; the cooldown from 008 still applies on top.
--
-- Apply together with the Worker/site release that sells grains: once this is
-- live, a player without grains gets 402 from /api/throw-grain.

BEGIN;

CREATE TABLE IF NOT EXISTS sand_private.player_wallets (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  -- Raw address: "<workchain>:<64 hex>".
  wallet text NOT NULL CHECK (wallet ~ '^-?[0-9]+:[0-9a-f]{64}$'),
  linked_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

CREATE INDEX IF NOT EXISTS player_wallets_wallet_idx ON sand_private.player_wallets (wallet);

ALTER TABLE sand_private.player_wallets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE sand_private.player_wallets FROM PUBLIC, anon, authenticated;

-- Migration 009 keyed balances by session; nothing was ever sold under it, so
-- the table is replaced rather than migrated.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM sand_private.grain_balances) THEN
    RAISE EXCEPTION 'sand_private.grain_balances is not empty; migrate balances to wallets by hand';
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS sand_private.credit_grains(uuid, integer);
DROP TABLE sand_private.grain_balances;

CREATE TABLE sand_private.grain_balances (
  wallet text PRIMARY KEY,
  balance integer NOT NULL CHECK (balance >= 0),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

ALTER TABLE sand_private.grain_balances ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE sand_private.grain_balances FROM PUBLIC, anon, authenticated;

ALTER TABLE sand_private.payments ADD COLUMN IF NOT EXISTS wallet text;

CREATE OR REPLACE FUNCTION sand_private.credit_grains(p_wallet text, p_grains integer)
RETURNS void
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
  INSERT INTO sand_private.grain_balances (wallet, balance)
  SELECT p_wallet, p_grains
  WHERE p_wallet IS NOT NULL AND p_grains > 0
  ON CONFLICT (wallet) DO UPDATE
    SET balance = sand_private.grain_balances.balance + EXCLUDED.balance,
        updated_at = pg_catalog.clock_timestamp();
$$;

REVOKE ALL ON FUNCTION sand_private.credit_grains(text, integer) FROM PUBLIC, anon, authenticated;

-- Called by the Worker with the player's JWT after it verified the wallet's
-- ton_proof. Linking another wallet simply switches the session to it.
CREATE OR REPLACE FUNCTION public.link_wallet(p_wallet text, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid := auth.uid();
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Sign-in required'
      USING ERRCODE = '28000';
  END IF;

  INSERT INTO sand_private.player_wallets (user_id, wallet)
  VALUES (v_user, p_wallet)
  ON CONFLICT (user_id) DO UPDATE
    SET wallet = EXCLUDED.wallet,
        linked_at = pg_catalog.clock_timestamp();

  RETURN pg_catalog.jsonb_build_object(
    'wallet', p_wallet,
    'grain_balance', COALESCE((SELECT balance FROM sand_private.grain_balances WHERE wallet = p_wallet), 0)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.unlink_wallet(p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  DELETE FROM sand_private.player_wallets WHERE user_id = auth.uid();
  RETURN pg_catalog.jsonb_build_object('wallet', NULL);
END;
$$;

-- Grains are sold only to a session with a linked wallet; the payment records
-- the wallet that will be credited.
CREATE OR REPLACE FUNCTION public.create_payment(
  p_payment_id uuid,
  p_provider text,
  p_provider_ref text,
  p_currency text,
  p_amount numeric,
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
  v_user uuid := auth.uid();
  v_wallet text;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  SELECT wallet INTO v_wallet
  FROM sand_private.player_wallets
  WHERE user_id = v_user;

  IF v_wallet IS NULL THEN
    RAISE EXCEPTION 'Wallet required'
      USING ERRCODE = '28000';
  END IF;

  IF p_payment_id IS NULL THEN
    RAISE EXCEPTION 'Missing payment ID'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO sand_private.payments (id, user_id, wallet, provider, provider_ref, currency, amount, grains)
  VALUES (p_payment_id, v_user, v_wallet, p_provider, p_provider_ref, p_currency, p_amount, p_grains);

  RETURN pg_catalog.jsonb_build_object('payment_id', p_payment_id, 'status', 'created');
END;
$$;

-- Same contract as in 009, crediting the payment's wallet.
CREATE OR REPLACE FUNCTION public.confirm_ton_transfers(
  p_transfers jsonb,
  p_gateway_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_transfer record;
  v_wallet text;
  v_credited integer;
  v_applied integer := 0;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  FOR v_transfer IN
    SELECT t.payment_id, t.tx_hash, t.value
    FROM pg_catalog.jsonb_to_recordset(p_transfers) AS t(payment_id uuid, tx_hash text, value numeric)
    WHERE t.payment_id IS NOT NULL AND t.tx_hash IS NOT NULL AND t.value > 0
  LOOP
    UPDATE sand_private.payments
    SET status = 'paid',
        provider_ref = v_transfer.tx_hash,
        received = v_transfer.value,
        grains_credited = pg_catalog.floor(v_transfer.value * grains / amount)::integer,
        paid_at = pg_catalog.clock_timestamp()
    WHERE id = v_transfer.payment_id
      AND provider = 'ton'
      AND status = 'created'
      AND NOT EXISTS (
        SELECT 1 FROM sand_private.payments AS used
        WHERE used.provider = 'ton' AND used.provider_ref = v_transfer.tx_hash
      )
    RETURNING wallet, grains_credited INTO v_wallet, v_credited;

    IF FOUND THEN
      PERFORM sand_private.credit_grains(v_wallet, v_credited);
      v_applied := v_applied + 1;
    END IF;
  END LOOP;

  RETURN pg_catalog.jsonb_build_object('applied', v_applied);
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_payment(
  p_invoice_id text,
  p_received numeric,
  p_test_mode boolean,
  p_gateway_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payment_id uuid;
  v_wallet text;
  v_grains integer;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  UPDATE sand_private.payments
  SET status = 'paid',
      received = p_received,
      test_mode = COALESCE(p_test_mode, false),
      grains_credited = grains,
      paid_at = pg_catalog.clock_timestamp()
  WHERE provider = 'trybit'
    AND provider_ref = p_invoice_id
    AND status = 'created'
  RETURNING id, wallet, grains INTO v_payment_id, v_wallet, v_grains;

  IF v_payment_id IS NOT NULL THEN
    -- Test invoices are credited too while the system is in testing; stop
    -- crediting rows with test_mode = true before the public launch.
    PERFORM sand_private.credit_grains(v_wallet, v_grains);
    RETURN pg_catalog.jsonb_build_object('found', true, 'payment_id', v_payment_id, 'replayed', false);
  END IF;

  SELECT id
    INTO v_payment_id
  FROM sand_private.payments
  WHERE provider = 'trybit'
    AND provider_ref = p_invoice_id;

  IF v_payment_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('found', false);
  END IF;

  RETURN pg_catalog.jsonb_build_object('found', true, 'payment_id', v_payment_id, 'replayed', true);
END;
$$;

-- Called directly by the browser: grains of the wallet linked to this session.
CREATE OR REPLACE FUNCTION public.get_my_grain_balance()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT b.balance
     FROM sand_private.player_wallets AS w
     JOIN sand_private.grain_balances AS b ON b.wallet = w.wallet
     WHERE w.user_id = auth.uid()),
    0
  );
$$;

CREATE OR REPLACE FUNCTION public.throw_grain(
  p_request_id uuid,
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
  v_wallet text;
  v_balance integer;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  -- Same lock as throw_grain_impl, taken first so the replay check, the charge
  -- and the throw are one serialized step.
  PERFORM pg_catalog.pg_advisory_xact_lock(73819, 1);

  SELECT wallet INTO v_wallet
  FROM sand_private.player_wallets
  WHERE user_id = v_user;

  -- An idempotent retry of an already accepted throw is never charged again.
  IF v_user IS NOT NULL
     AND p_request_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.grains
       WHERE user_id = v_user AND request_id = p_request_id
     ) THEN
    UPDATE sand_private.grain_balances
    SET balance = balance - 1,
        updated_at = pg_catalog.clock_timestamp()
    WHERE wallet = v_wallet
      AND balance > 0
    RETURNING balance INTO v_balance;

    -- PostgREST maps PT402 to HTTP 402. A later failure in the throw itself
    -- (cooldown, validation) rolls the charge back with the transaction.
    IF NOT FOUND THEN
      RAISE SQLSTATE 'PT402' USING MESSAGE = 'No grains left';
    END IF;
  ELSE
    SELECT balance INTO v_balance
    FROM sand_private.grain_balances
    WHERE wallet = v_wallet;
  END IF;

  RETURN sand_private.throw_grain_impl(p_request_id)
    || pg_catalog.jsonb_build_object('grain_balance', COALESCE(v_balance, 0));
END;
$$;

REVOKE ALL ON FUNCTION public.link_wallet(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unlink_wallet(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.throw_grain(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_wallet(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_wallet(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.throw_grain(uuid, text) TO authenticated;

COMMIT;

-- Verification after applying:
-- 1. Throw without a linked wallet or with an empty balance -> HTTP 402, code PT402.
-- 2. Throw with balance N -> grain created, response grain_balance = N - 1.
-- 3. Retry with the same request_id -> replayed: true, balance unchanged.
-- 4. Throw during cooldown -> P0001, balance unchanged.
-- 5. Two sessions linked to one wallet see and spend the same balance.
-- 6. create_payment without a linked wallet -> 28000 Wallet required.
