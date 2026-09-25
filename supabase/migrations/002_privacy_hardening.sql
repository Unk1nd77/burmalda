-- Phase 1: additive privacy-safe read contract.
-- Apply before deploying the Worker/privacy client. This does NOT revoke the old
-- grains SELECT yet, so the currently deployed client keeps working during rollout.
BEGIN;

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

-- Verification as an authenticated client:
-- SELECT * FROM public.list_public_grains(1);
-- Existing direct grains reads are intentionally still allowed until 003 is applied.
