-- Top-ups paid with Telegram Stars.
--
-- The Worker records the top-up (create_topup with provider 'stars': stars
-- asked and the TON it will credit, at the owner's rate at that moment), then
-- asks Telegram for an invoice whose payload is the payment id. Telegram calls
-- the Worker's webhook: pre_checkout_query -> check_stars_payment, then
-- successful_payment -> confirm_stars_payment, which credits the TON balance
-- once per payment and once per Telegram charge id.
-- Off until the owner sets TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and
-- STAR_PRICE_NANOTON.

BEGIN;

ALTER TABLE sand_private.payments DROP CONSTRAINT IF EXISTS payments_provider_check;
ALTER TABLE sand_private.payments ADD CONSTRAINT payments_provider_check CHECK (provider IN ('ton', 'trybit', 'stars'));
ALTER TABLE sand_private.payments ADD CONSTRAINT payments_stars_check CHECK (
  provider <> 'stars' OR (kind = 'topup' AND currency = 'XTR' AND credit_nanoton IS NOT NULL)
);

-- Worker (webhook, no player JWT): may Telegram take this payment?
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
  ));
END;
$$;

-- Worker (webhook, no player JWT): Telegram says the stars were paid.
-- Idempotent: a repeated update (same charge id) or a second charge for an
-- already paid payment credits nothing.
CREATE OR REPLACE FUNCTION public.confirm_stars_payment(
  p_payment_id uuid,
  p_charge_id text,
  p_stars integer,
  p_gateway_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payment sand_private.payments%ROWTYPE;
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

  UPDATE sand_private.payments
  SET status = 'paid',
      provider_ref = p_charge_id,
      received = p_stars,
      ton_credited = credit_nanoton,
      paid_at = pg_catalog.clock_timestamp()
  WHERE id = v_payment.id;

  PERFORM sand_private.ledger_credit(v_payment.account_id, 'topup_stars', v_payment.credit_nanoton, 'stars:' || p_charge_id);

  RETURN pg_catalog.jsonb_build_object('found', true, 'applied', true);
END;
$$;

REVOKE ALL ON FUNCTION public.check_stars_payment(uuid, integer, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirm_stars_payment(uuid, text, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_stars_payment(uuid, integer, text) TO anon;
GRANT EXECUTE ON FUNCTION public.confirm_stars_payment(uuid, text, integer, text) TO anon;

COMMIT;

-- Verification after applying:
-- 1. confirm_stars_payment twice with one charge id -> second {"applied": false, "replayed": true}.
-- 2. A paid payment confirmed with another charge id -> {"applied": false}; review by hand.
-- 3. SELECT entry_type, amount, reference FROM sand_private.ton_ledger WHERE entry_type = 'topup_stars';
