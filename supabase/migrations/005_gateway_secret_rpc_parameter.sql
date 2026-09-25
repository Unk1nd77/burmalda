-- Phase 3b additive recovery + Worker gateway overload.
-- This supersedes the header transport introduced by 003.
-- Safe to apply while the current one-argument production path is active.
BEGIN;

-- Restore the legacy one-argument path during staging. This keeps production
-- available while the new Worker overload is tested against the same database.
GRANT USAGE ON SCHEMA sand_private TO authenticated;
GRANT EXECUTE ON FUNCTION sand_private.throw_grain_impl(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.throw_grain(p_request_id uuid)
RETURNS jsonb
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$ SELECT sand_private.throw_grain_impl(p_request_id); $$;

REVOKE ALL ON FUNCTION public.throw_grain(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.throw_grain(uuid) TO authenticated;

-- Add the Worker-only overload. The browser never receives p_gateway_secret;
-- only the Cloudflare Worker sends it while forwarding the real user JWT.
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

REVOKE ALL ON FUNCTION public.throw_grain(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.throw_grain(uuid, text) TO authenticated;

COMMIT;

-- Verification before enforcing the gate:
-- 1. Current public.throw_grain(uuid) still works for the old production client.
-- 2. public.throw_grain(uuid, wrong-secret) -> 42501.
-- 3. Preview Worker sends p_gateway_secret and succeeds.
