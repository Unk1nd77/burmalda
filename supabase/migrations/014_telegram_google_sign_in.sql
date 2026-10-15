-- Signing in with Telegram and with Google.
--
-- Telegram: the Worker verifies the Login Widget data (HMAC with the bot
-- token) and then calls sign_in_telegram with the player's JWT.
-- Google: Supabase Auth itself verifies Google (signInWithOAuth / linkIdentity);
-- a session whose auth user has a 'google' identity is resolved to the
-- profile of that Google account the first time it asks for its profile.
-- Both are off until the owner configures them (TELEGRAM_BOT_TOKEN secret;
-- the Google provider in the Supabase dashboard): without that nobody can
-- reach these paths, and nothing here changes for wallet sign-ins.

BEGIN;

-- The Google identity of a Supabase auth user, if it has one.
CREATE OR REPLACE FUNCTION sand_private.google_identity(p_user uuid)
RETURNS TABLE (subject text, label text, nickname text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT
    i.provider_id,
    pg_catalog.left(i.identity_data ->> 'email', 64),
    pg_catalog.btrim(pg_catalog.left(COALESCE(i.identity_data ->> 'full_name', i.identity_data ->> 'name', ''), 20))
  FROM auth.identities AS i
  WHERE i.user_id = p_user
    AND i.provider = 'google'
    AND i.provider_id IS NOT NULL
  ORDER BY i.provider_id
  LIMIT 1;
$$;

-- As in 011, plus: a Google-signed session without a profile yet is signed in
-- to the profile of its Google account (made on first use).
CREATE OR REPLACE FUNCTION sand_private.session_account(p_user uuid)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  v_account uuid;
  v_google record;
BEGIN
  IF p_user IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT account_id INTO v_account FROM sand_private.account_sessions WHERE user_id = p_user;
  IF v_account IS NOT NULL THEN
    RETURN v_account;
  END IF;
  SELECT * INTO v_google FROM sand_private.google_identity(p_user);
  IF v_google.subject IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN (sand_private.attach_identity(p_user, 'google', v_google.subject, v_google.label, v_google.nickname, false) ->> 'account_id')::uuid;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.google_identity(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION sand_private.session_account(uuid) FROM PUBLIC, anon, authenticated;

-- As in 011. Additionally:
-- * first request of a Google session: signs it in and says so
--   (signed_in_now, created, returning) so the page can greet a return;
-- * a profile whose session linked Google (linkIdentity) gets it registered
--   as one of its sign-in methods.
CREATE OR REPLACE FUNCTION public.get_profile(p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_account uuid;
  v_google record;
  v_result jsonb;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  IF v_user IS NULL THEN
    RETURN sand_private.profile_json(NULL);
  END IF;

  SELECT account_id INTO v_account FROM sand_private.account_sessions WHERE user_id = v_user;
  SELECT * INTO v_google FROM sand_private.google_identity(v_user);

  IF v_account IS NULL THEN
    IF v_google.subject IS NULL THEN
      RETURN sand_private.profile_json(NULL);
    END IF;
    v_result := sand_private.attach_identity(v_user, 'google', v_google.subject, v_google.label, v_google.nickname, false);
    RETURN sand_private.profile_json((v_result ->> 'account_id')::uuid)
      || pg_catalog.jsonb_build_object('signed_in_now', true, 'created', v_result -> 'created', 'returning', v_result -> 'returning');
  END IF;

  IF v_google.subject IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM sand_private.account_identities WHERE provider = 'google' AND subject = v_google.subject)
     AND NOT EXISTS (SELECT 1 FROM sand_private.account_identities WHERE account_id = v_account AND provider = 'google') THEN
    INSERT INTO sand_private.account_identities (provider, subject, account_id, label)
    VALUES ('google', v_google.subject, v_account, v_google.label)
    ON CONFLICT DO NOTHING;
  END IF;

  RETURN sand_private.profile_json(v_account);
END;
$$;

-- Worker, player JWT, after it verified the Telegram Login Widget data.
CREATE OR REPLACE FUNCTION public.sign_in_telegram(
  p_telegram_id text,
  p_label text,
  p_nickname text,
  p_link boolean,
  p_gateway_secret text
)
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
  IF p_telegram_id IS NULL OR p_telegram_id !~ '^[1-9][0-9]{0,19}$' THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid Telegram id', HINT = 'INVALID_IDENTITY';
  END IF;
  v_result := sand_private.attach_identity(
    auth.uid(), 'telegram', p_telegram_id, pg_catalog.left(p_label, 64), p_nickname, COALESCE(p_link, false)
  );
  RETURN sand_private.profile_json((v_result ->> 'account_id')::uuid)
    || pg_catalog.jsonb_build_object('created', v_result -> 'created', 'returning', v_result -> 'returning');
END;
$$;

REVOKE ALL ON FUNCTION public.get_profile(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sign_in_telegram(text, text, text, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_profile(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sign_in_telegram(text, text, text, boolean, text) TO authenticated;

COMMIT;

-- Verification after applying:
-- 1. sign_in_telegram twice from two sessions with one id -> one profile, second "returning".
-- 2. A session whose auth user has a google identity: first get_profile -> signed_in_now: true.
-- 3. A wallet profile that linked Google: get_profile lists {"provider": "google"}.
