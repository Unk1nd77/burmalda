-- The previous round's winner in the snapshot (15.10): get_round_snapshot also says
-- who won the previous round (the winning grain's nickname, as the feed shows it),
-- whether that was me, and what the winner actually got (round_payouts, 019) —
-- for the chat's yellow plate «В прошлом раунде … забрал … TON».
-- Apply after 020.

BEGIN;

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

-- Verification after applying: SELECT public.get_round_snapshot(NULL) -> 'previous';   -- winner_nickname, prize_nanoton
