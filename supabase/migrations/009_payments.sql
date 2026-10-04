-- Payment ledger and purchased-grain balance.
-- Providers: 'ton' (direct transfers to one wallet, matched by the transfer
-- comment) and 'trybit' (crypto acquiring, formerly CryptoCloud).
-- Every RPC except get_my_grain_balance is Worker-only and gated by the Vault
-- gateway secret. Spending the balance on throws is not implemented yet.

BEGIN;

CREATE TABLE IF NOT EXISTS sand_private.payments (
  id uuid PRIMARY KEY,
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  provider text NOT NULL CHECK (provider IN ('ton', 'trybit')),
  -- ton: hash of the matched transfer (set on confirmation); trybit: invoice ID.
  provider_ref text,
  currency text NOT NULL,
  -- ton: nanotons; trybit: USD.
  amount numeric(30, 2) NOT NULL CHECK (amount > 0),
  grains integer NOT NULL CHECK (grains > 0),
  status text NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'paid')),
  received numeric(30, 2),
  grains_credited integer,
  test_mode boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  paid_at timestamptz,
  UNIQUE (provider, provider_ref)
);

CREATE INDEX IF NOT EXISTS payments_user_id_idx ON sand_private.payments (user_id);

CREATE TABLE IF NOT EXISTS sand_private.grain_balances (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  balance integer NOT NULL CHECK (balance >= 0),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

-- No policies on purpose: only the SECURITY DEFINER functions below touch
-- these tables, and they run as the table owner.
ALTER TABLE sand_private.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE sand_private.grain_balances ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE sand_private.payments FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE sand_private.grain_balances FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION sand_private.assert_worker_gateway(p_gateway_secret text)
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_expected_secret text;
BEGIN
  SELECT decrypted_secret
    INTO v_expected_secret
  FROM vault.decrypted_secrets
  WHERE name = 'sand_worker_secret'
  LIMIT 1;

  IF v_expected_secret IS NULL
     OR p_gateway_secret IS NULL
     OR p_gateway_secret <> v_expected_secret THEN
    RAISE insufficient_privilege USING MESSAGE = 'Worker gateway required';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION sand_private.credit_grains(p_user uuid, p_grains integer)
RETURNS void
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
  INSERT INTO sand_private.grain_balances (user_id, balance)
  SELECT p_user, p_grains
  WHERE p_user IS NOT NULL AND p_grains > 0
  ON CONFLICT (user_id) DO UPDATE
    SET balance = sand_private.grain_balances.balance + EXCLUDED.balance,
        updated_at = pg_catalog.clock_timestamp();
$$;

REVOKE ALL ON FUNCTION sand_private.assert_worker_gateway(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION sand_private.credit_grains(uuid, integer) FROM PUBLIC, anon, authenticated;

-- Called by the Worker with the player's JWT when a purchase starts.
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
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Sign-in required'
      USING ERRCODE = '28000';
  END IF;

  -- Grains are sold only to players with a confirmed e-mail, so a paid balance
  -- never hangs on a browser-only anonymous session.
  IF COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) THEN
    RAISE EXCEPTION 'Permanent account required'
      USING ERRCODE = '28000';
  END IF;

  IF p_payment_id IS NULL THEN
    RAISE EXCEPTION 'Missing payment ID'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO sand_private.payments (id, user_id, provider, provider_ref, currency, amount, grains)
  VALUES (p_payment_id, v_user, p_provider, p_provider_ref, p_currency, p_amount, p_grains);

  RETURN pg_catalog.jsonb_build_object('payment_id', p_payment_id, 'status', 'created');
END;
$$;

-- Called by the Worker's scheduled wallet scan, without a player JWT.
-- p_transfers: [{"payment_id": uuid, "tx_hash": text, "value": nanotons}, ...]
-- Grains are credited in proportion to what actually arrived, at the price
-- frozen when the payment was created, so under- and overpayments both settle.
-- Only the first transfer per payment counts; later ones are left for manual review.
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
  v_user uuid;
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
    RETURNING user_id, grains_credited INTO v_user, v_credited;

    IF FOUND THEN
      PERFORM sand_private.credit_grains(v_user, v_credited);
      v_applied := v_applied + 1;
    END IF;
  END LOOP;

  RETURN pg_catalog.jsonb_build_object('applied', v_applied);
END;
$$;

-- Called by the Worker from the Trybit postback, without a player JWT, after
-- the Worker has re-read the invoice state from Trybit.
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
  v_user uuid;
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
  RETURNING id, user_id, grains INTO v_payment_id, v_user, v_grains;

  IF v_payment_id IS NOT NULL THEN
    -- Test invoices are credited too while the system is in testing; stop
    -- crediting rows with test_mode = true before the public launch.
    PERFORM sand_private.credit_grains(v_user, v_grains);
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

-- Called directly by the browser: the signed-in player's own balance.
CREATE OR REPLACE FUNCTION public.get_my_grain_balance()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT balance FROM sand_private.grain_balances WHERE user_id = auth.uid()),
    0
  );
$$;

REVOKE ALL ON FUNCTION public.create_payment(uuid, text, text, text, numeric, integer, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirm_ton_transfers(jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirm_payment(text, numeric, boolean, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_my_grain_balance() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_payment(uuid, text, text, text, numeric, integer, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_ton_transfers(jsonb, text) TO anon;
GRANT EXECUTE ON FUNCTION public.confirm_payment(text, numeric, boolean, text) TO anon;
GRANT EXECUTE ON FUNCTION public.get_my_grain_balance() TO authenticated;

COMMIT;

-- Verification after applying:
-- 1. create_payment / confirm_ton_transfers / confirm_payment with a wrong secret -> 42501.
-- 2. anon and authenticated cannot SELECT sand_private.payments or grain_balances.
-- 3. confirm_ton_transfers twice with the same batch -> second call returns {"applied": 0}.
-- 4. A transfer of half the amount credits half the grains (rounded down).
-- 5. get_my_grain_balance() returns 0 for a player who has never paid.
