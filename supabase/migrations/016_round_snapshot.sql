-- One consistent picture of the game per page refresh (night audit H1/H2).
--
-- Before: the page read the open round, the last finished round, the watched
-- round, the whole grain list of that round (up to 500 rows) and the round
-- again — 4–6 requests — and threw the picture away whenever someone threw a
-- grain in between (retrying up to 4 times, then showing «Нет связи»).
--
-- get_round_snapshot answers all of it with ONE SELECT, so everything in it is
-- from the same moment and needs no cross-check:
--   active   — the open round;
--   round    — the round the page watches (p_round_id), or the open one when
--              p_round_id is NULL or unknown;
--   previous — the last finished round;
--   grains   — the newest p_feed_limit grains of `round` (default 20, at most 50),
--              newest first, in the same public projection as list_public_grains
--              (id, round_id, number, nickname, created_at, is_mine — never
--              user_id or request_id);
--   mine     — the numbers of this session's own grains in `round`, newest first
--              (the «Мои» tab; same rule as is_mine: grains.user_id = auth.uid()).
--
-- Read-only, no new privileges on tables. Apply after 013 (rounds.grain_price_nanoton).
-- list_public_grains stays for older pages that are still open during a release.

BEGIN;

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
      'winner_grain', x.winner_grain,
      'started_at', x.started_at,
      'ended_at', x.ended_at
    ) AS body
    FROM (
      SELECT 'active' AS kind, a.id, a.status, a.grain_count, a.price_cents, a.grain_price_nanoton,
        a.winner_grain, a.started_at, a.ended_at FROM active AS a
      UNION ALL
      SELECT 'round', s.id, s.status, s.grain_count, s.price_cents, s.grain_price_nanoton,
        s.winner_grain, s.started_at, s.ended_at FROM shown AS s
      UNION ALL
      SELECT 'previous', p.id, p.status, p.grain_count, p.price_cents, p.grain_price_nanoton,
        p.winner_grain, p.started_at, p.ended_at FROM previous AS p
    ) AS x
  )
  SELECT jsonb_build_object(
    'active', (SELECT body FROM round_json WHERE kind = 'active'),
    'round', (SELECT body FROM round_json WHERE kind = 'round'),
    'previous', (SELECT body FROM round_json WHERE kind = 'previous'),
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

-- Verification as an authenticated client:
-- SELECT public.get_round_snapshot(NULL);          -- open round, its newest 20 grains, my numbers
-- SELECT public.get_round_snapshot(1, 9);          -- round 1 (or the open one if 1 does not exist)
-- SELECT public.get_round_snapshot(NULL) -> 'grains' -> 0;   -- no user id, no request id
