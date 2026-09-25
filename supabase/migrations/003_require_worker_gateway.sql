-- Phase 3a: make Cloudflare Worker the only public throw_grain gateway.
-- Prerequisites:
--   1. Cloudflare Worker has SAND_WORKER_SECRET configured as a Worker Secret.
--   2. Supabase Vault has a secret named sand_worker_secret with the exact same value.
--   3. The Worker path has been smoke-tested before this migration is applied.
--
-- The user Bearer JWT is still forwarded by the Worker, so auth.uid() continues to
-- identify the actual anonymous/authenticated user inside sand_private.throw_grain_impl.
BEGIN;

-- The private implementation must not remain directly callable by authenticated users.
REVOKE EXECUTE ON FUNCTION sand_private.throw_grain_impl(uuid) FROM authenticated;
REVOKE USAGE ON SCHEMA sand_private FROM authenticated;

CREATE OR REPLACE FUNCTION public.throw_grain(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_headers jsonb;
  v_provided_secret text;
  v_expected_secret text;
BEGIN
  v_headers := COALESCE(
    NULLIF(pg_catalog.current_setting('request.headers', true), ''),
    '{}'
  )::jsonb;
  v_provided_secret := v_headers ->> 'x-sand-worker-key';

  SELECT decrypted_secret
    INTO v_expected_secret
  FROM vault.decrypted_secrets
  WHERE name = 'sand_worker_secret'
  LIMIT 1;

  IF v_expected_secret IS NULL
     OR v_provided_secret IS NULL
     OR v_provided_secret <> v_expected_secret THEN
    RAISE insufficient_privilege USING MESSAGE = 'Worker gateway required';
  END IF;

  RETURN sand_private.throw_grain_impl(p_request_id);
END;
$$;

REVOKE ALL ON FUNCTION public.throw_grain(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.throw_grain(uuid) TO authenticated;

COMMIT;

-- Verification:
-- 1. Direct browser/Supabase SDK call to public.throw_grain must fail with 42501.
-- 2. The same authenticated user's call through Cloudflare Worker must succeed.
-- 3. auth.uid() semantics are unchanged because the Worker forwards the user JWT.
