-- Test coins on the dev site (owner's «вариант А», 15.10). Apply after 021.
--
-- 1. Test coins (the owner's «вариант А»): until launch the dev site
--    (workers.dev) and the future live site share this one database, and the
--    owner tests with coins that are not real. public.grant_test_coins adds
--    1 TON to the caller's profile balance through the ledger with its own
--    kind 'test_credit' — so the books still balance (balance = sum of the
--    ledger) and every test coin can be found and wiped before launch
--    (supabase/maintenance/wipe_test_money.sql). Worker only (gateway secret),
--    signed-in profile only, once per request id. The Worker offers it only
--    with TEST_COINS = "on" and on a *.workers.dev host (worker/test-coins.js).

BEGIN;

-- ------------------------------------------------------------ test coins

ALTER TABLE sand_private.ton_ledger DROP CONSTRAINT IF EXISTS ton_ledger_entry_type_check;
ALTER TABLE sand_private.ton_ledger ADD CONSTRAINT ton_ledger_entry_type_check CHECK (entry_type IN (
  'topup_ton', 'topup_stars', 'buy_grains', 'winnings', 'adjustment', 'withdrawal', 'withdrawal_return', 'test_credit'
));
-- (ton_ledger_sign from 019 already makes every kind but buy_grains/withdrawal positive.)

-- Worker, player JWT: test coins on the profile balance — the amount the player
-- picked in the top-up dialog (like the prototype's fake top-up), 0 < amount <= 10 TON.
-- Idempotent by p_request_id: a repeated request is the same credit, never a second one.
CREATE OR REPLACE FUNCTION public.grant_test_coins(
  p_request_id uuid,
  p_amount_nanoton bigint,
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
  v_owner uuid;
  c_amount bigint := p_amount_nanoton;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  v_account := sand_private.require_account(auth.uid());

  IF p_request_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Valid request_id required', HINT = 'INVALID_REQUEST_ID';
  END IF;
  IF c_amount IS NULL OR c_amount <= 0 OR c_amount > 10000000000 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Test top-up: from 0 to 10 TON', HINT = 'INVALID_AMOUNT';
  END IF;

  v_balance := sand_private.ledger_credit(v_account, 'test_credit', c_amount, 'test:' || p_request_id::text);
  IF v_balance IS NULL THEN
    -- Already credited: to this profile it is a replay, to another one a reused id.
    SELECT account_id INTO v_owner FROM sand_private.ton_ledger
    WHERE entry_type = 'test_credit' AND reference = 'test:' || p_request_id::text;
    IF v_owner IS DISTINCT FROM v_account THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'request_id already used', HINT = 'REQUEST_ID_REUSED';
    END IF;
    SELECT ton_balance INTO v_balance FROM sand_private.accounts WHERE id = v_account;
    RETURN pg_catalog.jsonb_build_object('replayed', true, 'credited_nanoton', c_amount::text, 'ton_balance', v_balance::text);
  END IF;

  RETURN pg_catalog.jsonb_build_object('replayed', false, 'credited_nanoton', c_amount::text, 'ton_balance', v_balance::text);
END;
$$;

-- Like buy_grains: a player session may reach it only through the Worker
-- (without the gateway secret the call is refused); anon not at all.
REVOKE ALL ON FUNCTION public.grant_test_coins(uuid, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.grant_test_coins(uuid, bigint, text) TO authenticated;

COMMIT;

-- Verification after applying:
-- 1. Test coins so far: SELECT account_id, sum(amount) FROM sand_private.ton_ledger WHERE entry_type = 'test_credit' GROUP BY 1;
-- 2. The books: no rows from
--    SELECT a.id FROM sand_private.accounts a LEFT JOIN sand_private.ton_ledger l ON l.account_id = a.id
--    GROUP BY a.id, a.ton_balance HAVING a.ton_balance <> COALESCE(sum(l.amount), 0);
