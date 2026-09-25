-- Phase 2: remove public access to internal grain identifiers.
-- Apply only after the Worker/privacy client using list_public_grains is deployed and verified.
BEGIN;

REVOKE SELECT ON TABLE public.grains FROM anon, authenticated;

-- Anonymous Supabase Auth sessions use the authenticated role.
-- Realtime Postgres Changes may expose only this safe public projection.
GRANT SELECT (id, round_id, number, nickname, created_at)
ON TABLE public.grains
TO authenticated;

COMMIT;

-- Verification as an authenticated client:
-- SELECT id, round_id, number, nickname, created_at FROM public.grains LIMIT 1; -- allowed
-- SELECT user_id FROM public.grains LIMIT 1;                                  -- must fail 42501
-- SELECT request_id FROM public.grains LIMIT 1;                               -- must fail 42501
-- SELECT * FROM public.grains LIMIT 1;                                        -- must fail 42501
-- SELECT * FROM public.list_public_grains(1);                                 -- safe projection + is_mine
