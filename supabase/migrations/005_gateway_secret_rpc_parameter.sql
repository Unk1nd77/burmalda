-- Phase 3b: replace the header-based Worker gate with an RPC-parameter gate.
-- Supersedes 003_require_worker_gateway.sql for the live project.
-- The browser never receives p_gateway_secret; only the Cloudflare Worker sends it.
BEGIN;

REVOKE EXECUTE ON FUNCTION sand_private.throw_grain_impl(uuid) FROM authenticated;
REVOKE USAGE ON SCHEMA sand_private FROM authenticated;

-- Keep the one-argument public signature as an explicit deny path so direct
-- browser/Supabase SDK calls fail with a clear 42501 instead of function-not-found.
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

-- Worker-only overload. The Worker forwards the real user JWT, so auth.uid()
-- inside sand_private.throw_grain_impl still identifies the actual user.
CREATE OR REPLACE FUNCTION public.throw_grain(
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
  v_expected_secret text;
BEGIN
  SELECT decrypted_secret
    INTO v_expected_secret
  FROM vault.decrypted_secrets
  WHERE name = 'sand_worker_secret'
  LIMIT 1;

  IF v_expected_secret IS NULL
     OR p_gateway_secret IS NULL
     OR p_gateway_secret <> v_expected_secret THEN
    RAISE insufficient_privilege USING MESSAGE = 'Worker gateway required';
  END IF;

  RETURN sand_private.throw_grain_impl(p_request_id);
END;
$$;

REVOKE ALL ON FUNCTION public.throw_grain(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.throw_grain(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.throw_grain(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.throw_grain(uuid, text) TO authenticated;

COMMIT;

-- Verification:
-- 1. public.throw_grain(uuid) as authenticated -> 42501 Worker gateway required.
-- 2. public.throw_grain(uuid, wrong-secret) -> 42501.
-- 3. Worker sends p_gateway_secret and succeeds.
-- 4. authenticated still has no USAGE on sand_private and cannot call the impl.
