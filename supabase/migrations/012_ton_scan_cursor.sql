-- TON wallet scan: a cursor, and every incoming transfer recorded once.
--
-- Before: the scan read only the newest 100 transactions of the game wallet,
-- so a payment pushed below them (a busy hour, a toncenter outage, dust spam)
-- was never seen; and only the first transfer naming a payment counted, so a
-- 1-nanoTON transfer with someone's payment id "closed" it.
-- Now:
--   * sand_private.ton_scan_state keeps how far the scan has read (and any
--     ranges it could not finish yet); the Worker pages back to it and saves
--     the new state in the same transaction as the credits.
--   * sand_private.ton_transfers holds every transaction the scan matched to a
--     payment id, keyed by its hash, so each is looked at exactly once.
--   * A top-up credits every transfer that names it (what arrived, each once).
--     An old direct 'grains' payment keeps the 010 rule (first transfer).
--   * One bad transfer is recorded as 'failed' and no longer blocks the batch.

BEGIN;

CREATE TABLE IF NOT EXISTS sand_private.ton_transfers (
  tx_hash text PRIMARY KEY CHECK (pg_catalog.char_length(tx_hash) BETWEEN 1 AND 128),
  lt numeric(30, 0),
  payment_id uuid,
  value numeric(40, 0) NOT NULL,
  -- credited: added to a balance; unmatched: no such payment; ignored: needs a
  -- person (e.g. a second transfer for an old grains payment); failed: error, see note.
  status text NOT NULL CHECK (status IN ('seen', 'credited', 'unmatched', 'ignored', 'failed')),
  note text,
  seen_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

CREATE INDEX IF NOT EXISTS ton_transfers_payment_idx ON sand_private.ton_transfers (payment_id);
CREATE INDEX IF NOT EXISTS ton_transfers_review_idx ON sand_private.ton_transfers (status) WHERE status IN ('ignored', 'failed');

CREATE TABLE IF NOT EXISTS sand_private.ton_scan_state (
  id smallint PRIMARY KEY CHECK (id = 1),
  -- {"done_lt": "...", "gaps": [{"from_lt": "...", "from_hash": "...", "until_lt": "..."}]}
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

ALTER TABLE sand_private.ton_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sand_private.ton_scan_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE sand_private.ton_transfers FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE sand_private.ton_scan_state FROM PUBLIC, anon, authenticated;

-- Transfers already settled by the old scan are known, so a rescan skips them.
INSERT INTO sand_private.ton_transfers (tx_hash, payment_id, value, status, note)
SELECT provider_ref, id, COALESCE(received, 0), 'credited', 'settled before 012'
FROM sand_private.payments
WHERE provider = 'ton' AND provider_ref IS NOT NULL
ON CONFLICT (tx_hash) DO NOTHING;

-- Worker (cron): where the scan stopped last time.
CREATE OR REPLACE FUNCTION public.get_ton_scan_state(p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  RETURN COALESCE((SELECT state FROM sand_private.ton_scan_state WHERE id = 1), '{}'::jsonb);
END;
$$;

DROP FUNCTION IF EXISTS public.confirm_ton_transfers(jsonb, text);

-- Worker (cron), without a player JWT.
-- p_transfers: [{"payment_id": uuid, "tx_hash": text, "value": nanoTON, "lt": text}, ...]
-- p_scan_state: the scan position to save with these credits (NULL keeps it).
CREATE OR REPLACE FUNCTION public.confirm_ton_transfers(
  p_transfers jsonb,
  p_scan_state jsonb,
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
  v_payment sand_private.payments%ROWTYPE;
  v_status text;
  v_applied integer := 0;
  v_failed integer := 0;
  v_grains integer;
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

      UPDATE sand_private.ton_transfers SET status = v_status WHERE tx_hash = v_transfer.tx_hash;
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

REVOKE ALL ON FUNCTION public.get_ton_scan_state(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirm_ton_transfers(jsonb, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_ton_scan_state(text) TO anon;
GRANT EXECUTE ON FUNCTION public.confirm_ton_transfers(jsonb, jsonb, text) TO anon;

COMMIT;

-- Verification after applying:
-- 1. The same batch twice -> second {"applied": 0}; a top-up paid in two transfers gets both.
-- 2. A transfer naming no payment -> ton_transfers.status = 'unmatched', nothing credited.
-- 3. Review queue: SELECT * FROM sand_private.ton_transfers WHERE status IN ('ignored', 'failed');
