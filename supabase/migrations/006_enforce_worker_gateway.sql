-- Phase 3c restrictive: enforce the Worker-only two-argument throw RPC.
-- Apply only after the new Worker version has been smoke-tested and deployed.
BEGIN;

REVOKE EXECUTE ON FUNCTION sand_private.throw_grain_impl(uuid) FROM authenticated;
REVOKE USAGE ON SCHEMA sand_private FROM authenticated;

-- Preserve the historical one-argument RPC name as an explicit deny path.
CREATE OR REPLACE FUNCTION public.throw_grain(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  RAISE insufficient_privilege USING MESSAGE = 'Worker gateway required';
END;
$$;

REVOKE ALL ON FUNCTION public.throw_grain(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.throw_grain(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.throw_grain(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.throw_grain(uuid, text) TO authenticated;

COMMIT;

-- Verification after cutover:
-- 1. public.throw_grain(uuid) -> 42501 Worker gateway required.
-- 2. public.throw_grain(uuid, wrong-secret) -> 42501.
-- 3. Worker path with the Vault-matching secret succeeds.
-- 4. authenticated cannot call sand_private.throw_grain_impl directly.
