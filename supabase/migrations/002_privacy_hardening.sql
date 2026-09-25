-- Hide internal grain identifiers from browser/Data API while preserving public game history.
-- Apply after 001_initial.sql. Anonymous Supabase Auth users use the authenticated role.
BEGIN;

-- Remove the broad table-level SELECT that currently exposes user_id/request_id.
REVOKE SELECT ON TABLE public.grains FROM anon, authenticated;

-- Realtime Postgres Changes and direct safe reads may only access these columns.
GRANT SELECT (id, round_id, number, nickname, created_at)
ON TABLE public.grains
TO authenticated;

-- Public history contract. SECURITY DEFINER is intentional: callers may learn only
-- whether each grain belongs to their own auth.uid(), never the underlying user_id/request_id.
CREATE OR REPLACE FUNCTION public.list_public_grains(p_round_id bigint)
RETURNS TABLE (
  id bigint,
  round_id bigint,
  number integer,
  nickname text,
  created_at timestamptz,
  is_mine boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    g.id,
    g.round_id,
    g.number,
    g.nickname,
    g.created_at,
    COALESCE(g.user_id = auth.uid(), false) AS is_mine
  FROM public.grains AS g
  WHERE g.round_id = p_round_id
  ORDER BY g.number DESC
  LIMIT 500;
$$;

REVOKE ALL ON FUNCTION public.list_public_grains(bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_public_grains(bigint) TO authenticated;

COMMIT;

-- Verification examples (run as authenticated client, not postgres):
-- SELECT id, round_id, number, nickname, created_at FROM public.grains LIMIT 1; -- allowed
-- SELECT user_id FROM public.grains LIMIT 1;                                  -- must fail 42501
-- SELECT request_id FROM public.grains LIMIT 1;                               -- must fail 42501
-- SELECT * FROM public.grains LIMIT 1;                                        -- must fail 42501
-- SELECT * FROM public.list_public_grains(1);                                 -- safe projection + is_mine
