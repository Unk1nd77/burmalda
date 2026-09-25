-- Phase 3b additive: add a Worker-only RPC overload using a secret parameter.
-- Safe to apply while the current one-argument production path is still active.
-- The browser never receives p_gateway_secret; only the Cloudflare Worker sends it.
BEGIN;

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
