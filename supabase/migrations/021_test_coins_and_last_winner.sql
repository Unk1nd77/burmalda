-- Test coins on the dev site and the previous round's winner in the snapshot (15.10).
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
-- 2. get_round_snapshot: the previous round also says who won it (the winning
--    grain's nickname, as the feed shows it), whether that was me, and what the
--    winner actually got (round_payouts, 019) — for the chat's yellow plate
--    «В прошлом раунде … забрал … TON».
--
-- Apply after 020.

BEGIN;

-- ------------------------------------------------------------ test coins

ALTER TABLE sand_private.ton_ledger DROP CONSTRAINT IF EXISTS ton_ledger_entry_type_check;
ALTER TABLE sand_private.ton_ledger ADD CONSTRAINT ton_ledger_entry_type_check CHECK (entry_type IN (
  'topup_ton', 'topup_stars', 'buy_grains', 'winnings', 'adjustment', 'withdrawal', 'withdrawal_return', 'test_credit'
));
-- (ton_ledger_sign from 019 already makes every kind but buy_grains/withdrawal positive.)

-- Worker, player JWT: +1 TON of test coins on the profile balance. Idempotent
-- by p_request_id: a repeated request is the same credit, never a second one.
CREATE OR REPLACE FUNCTION public.grant_test_coins(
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
  v_account uuid;
  v_balance bigint;
  v_owner uuid;
  c_amount CONSTANT bigint := 1000000000;  -- 1 TON
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  v_account := sand_private.require_account(auth.uid());

  IF p_request_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Valid request_id required', HINT = 'INVALID_REQUEST_ID';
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
REVOKE ALL ON FUNCTION public.grant_test_coins(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.grant_test_coins(uuid, text) TO authenticated;

-- ------------------------------------------- the previous round's winner

-- Same as 019, plus previous.winner_nickname / winner_is_mine / prize_nanoton.
CREATE OR REPLACE FUNCTION public.get_round_snapshot(
  p_round_id bigint DEFAULT NULL,
  p_feed_limit integer DEFAULT 20
)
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
      -- What the winner actually got; NULL while the payout waits for a person.
      'prize_nanoton', (SELECT po.winnings_nanoton::text FROM sand_private.round_payouts AS po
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
      'grain_price_nanoton', x.grain_price_nanoton,
      'commission_percent', x.commission_percent,
      'winner_grain', x.winner_grain,
      'started_at', x.started_at,
      'ended_at', x.ended_at
    ) AS body
    FROM (
      SELECT 'active' AS kind, a.id, a.status, a.grain_count, a.price_cents, a.grain_price_nanoton,
        a.commission_percent, a.winner_grain, a.started_at, a.ended_at FROM active AS a
      UNION ALL
      SELECT 'round', s.id, s.status, s.grain_count, s.price_cents, s.grain_price_nanoton,
        s.commission_percent, s.winner_grain, s.started_at, s.ended_at FROM shown AS s
      UNION ALL
      SELECT 'previous', p.id, p.status, p.grain_count, p.price_cents, p.grain_price_nanoton,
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

REVOKE ALL ON FUNCTION public.get_round_snapshot(bigint, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_round_snapshot(bigint, integer) TO authenticated;

COMMIT;

-- Verification after applying:
-- 1. Test coins so far: SELECT account_id, sum(amount) FROM sand_private.ton_ledger WHERE entry_type = 'test_credit' GROUP BY 1;
-- 2. The books: no rows from
--    SELECT a.id FROM sand_private.accounts a LEFT JOIN sand_private.ton_ledger l ON l.account_id = a.id
--    GROUP BY a.id, a.ton_balance HAVING a.ton_balance <> COALESCE(sum(l.amount), 0);
-- 3. SELECT public.get_round_snapshot(NULL) -> 'previous';   -- winner_nickname, prize_nanoton
