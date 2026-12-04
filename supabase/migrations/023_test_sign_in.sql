-- Test sign-in on the dev site (owner, 16.10): like the prototype, «Через Telegram»,
-- «Через TON-кошелёк» and «Через Google» sign in at once, without a wallet, Telegram
-- or Google. Each method has ONE test profile (subject 'test:<method>'), so pressing
-- the same button again returns to the same profile, and a second method can be
-- linked to it as usual. Worker only (gateway secret); the Worker offers it only
-- with TEST_COINS = "on" on a *.workers.dev host (worker/test-coins.js).
-- Before launch supabase/maintenance/wipe_test_money.sql removes these sign-ins.
-- Apply after 022.

BEGIN;

CREATE OR REPLACE FUNCTION public.sign_in_test(p_method text, p_link boolean, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  IF p_method IS NULL OR p_method NOT IN ('ton', 'telegram', 'google') THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid sign-in method', HINT = 'INVALID_IDENTITY';
  END IF;
  v_result := sand_private.attach_identity(
    auth.uid(), p_method, 'test:' || p_method, 'тест', NULL, COALESCE(p_link, false)
  );
  RETURN sand_private.profile_json((v_result ->> 'account_id')::uuid)
    || sand_private.session_json(auth.uid())
    || pg_catalog.jsonb_build_object('created', v_result -> 'created', 'returning', v_result -> 'returning');
END;
$$;

REVOKE ALL ON FUNCTION public.sign_in_test(text, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sign_in_test(text, boolean, text) TO authenticated;

COMMIT;

-- Verification: SELECT provider, subject, account_id FROM sand_private.account_identities WHERE subject LIKE 'test:%';
