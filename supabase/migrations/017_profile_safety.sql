-- Profile safety (night audit 2, 15.10): who owns a thrown grain, how a
-- profile owner throws a stranger out, and what the public feed may show.
--
-- H1  sand_private.grain_owners: every new grain remembers the profile that
--     paid for it (written by throw_grain in the same transaction as the
--     charge). Signing out or moving the session to another profile no longer
--     changes it. Private table: not in the Realtime publication, closed to
--     anon/authenticated. Payout later: the owner of the winning grain.
-- H2  public.unlink_identity / public.sign_out_other_sessions, and a NEW
--     sign-in method is attached to a profile only within 10 minutes after
--     this session signed in (REAUTH_REQUIRED otherwise).
--     Unlinking: never the last method, never the method this session signed
--     in with, never one linked earlier than it (so a stranger who got in
--     through a phished wallet cannot remove the owner's first method).
--     Unlinking a method also signs out the other sessions that came in with it.
-- L2  Google signs a session in to its profile only when the page says it is
--     back from Google (get_profile p_google_sign_in), not on any request.
-- M3  nickname_ok also refuses invisible, direction-changing and control
--     characters (the Worker's rule is stricter still; this is the last line).
-- M4  Nicknames are never taken from Google or Telegram: a new profile is
--     «Игрок-XXXX»; existing profiles whose nickname is the Google name or the
--     Telegram username are renamed the same way.
-- L8  The Google e-mail is kept masked (i***@gmail.com), shown only in the
--     owner's own profile.
-- L9  Telegram login data is single-use: its hash is remembered for an hour.
--
-- Apply after 011–016, together with the Worker/site release of the same date.

BEGIN;

-- ------------------------------------------------------------------ M3

CREATE OR REPLACE FUNCTION sand_private.nickname_ok(p_nickname text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_nickname IS NOT NULL
     AND pg_catalog.char_length(p_nickname) BETWEEN 2 AND 20
     AND p_nickname = pg_catalog.btrim(p_nickname)
     AND p_nickname !~ '[[:cntrl:]<>&"''`\\]'
     -- C1 controls, soft hyphen, bidi marks and overrides, zero-width and
     -- line/paragraph separators, invisible "letters" (Hangul fillers), BOM.
     AND p_nickname !~ '[\u0080-\u009F­؜ᅟᅠ᠎​-‏ -‮⁠-⁯ㅤ﻿ﾠ￹-￻]';
$$;

REVOKE ALL ON FUNCTION sand_private.nickname_ok(text) FROM PUBLIC, anon, authenticated;

-- A generated nickname for an account: «Игрок-» and 4 characters of its id.
CREATE OR REPLACE FUNCTION sand_private.generated_nickname(p_account uuid)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT 'Игрок-' || pg_catalog.upper(pg_catalog.substring(pg_catalog.replace(p_account::text, '-', ''), 1, 4));
$$;

REVOKE ALL ON FUNCTION sand_private.generated_nickname(uuid) FROM PUBLIC, anon, authenticated;

-- Rows that the stricter rule refuses are renamed now: a later update of such a
-- row (a top-up, a purchase) would otherwise fail the CHECK on accounts.nickname.
UPDATE sand_private.accounts
SET nickname = sand_private.generated_nickname(id),
    updated_at = pg_catalog.clock_timestamp()
WHERE NOT sand_private.nickname_ok(nickname);

-- ------------------------------------------------------------- M4 + L8

-- Masked e-mail: first letter, ***, the domain. NULL when there is none.
CREATE OR REPLACE FUNCTION sand_private.mask_email(p_email text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_email IS NULL OR pg_catalog.strpos(p_email, '@') < 2 THEN NULL
    ELSE pg_catalog.left(
      pg_catalog.left(p_email, 1) || '***' || pg_catalog.substr(p_email, pg_catalog.strpos(p_email, '@')),
      64)
  END;
$$;

REVOKE ALL ON FUNCTION sand_private.mask_email(text) FROM PUBLIC, anon, authenticated;

-- The Google identity of a Supabase auth user: the subject and a masked e-mail.
-- The name is no longer read (it is never a nickname).
CREATE OR REPLACE FUNCTION sand_private.google_identity(p_user uuid)
RETURNS TABLE (subject text, label text, nickname text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT
    i.provider_id,
    sand_private.mask_email(i.identity_data ->> 'email'),
    NULL::text
  FROM auth.identities AS i
  WHERE i.user_id = p_user
    AND i.provider = 'google'
    AND i.provider_id IS NOT NULL
  ORDER BY i.provider_id
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION sand_private.google_identity(uuid) FROM PUBLIC, anon, authenticated;

-- Profiles that got their nickname from Google (the full name) or Telegram
-- (the username) get a generated one. A nickname the player chose stays.
UPDATE sand_private.accounts AS a
SET nickname = sand_private.generated_nickname(a.id),
    updated_at = pg_catalog.clock_timestamp()
WHERE EXISTS (
    SELECT 1
    FROM sand_private.account_identities AS i
    JOIN auth.identities AS g ON g.provider = 'google' AND g.provider_id = i.subject
    WHERE i.account_id = a.id AND i.provider = 'google'
      AND a.nickname IN (
        pg_catalog.btrim(pg_catalog.left(g.identity_data ->> 'full_name', 20)),
        pg_catalog.btrim(pg_catalog.left(g.identity_data ->> 'name', 20))
      )
  )
  OR EXISTS (
    SELECT 1
    FROM sand_private.account_identities AS i
    WHERE i.account_id = a.id AND i.provider = 'telegram'
      AND i.label IS NOT NULL
      AND a.nickname IN (i.label, pg_catalog.ltrim(i.label, '@'))
  );

UPDATE sand_private.account_identities
SET label = sand_private.mask_email(label)
WHERE provider = 'google' AND label LIKE '%@%' AND label NOT LIKE '_***@%';

-- ------------------------------------------------------------------ H1

CREATE TABLE IF NOT EXISTS sand_private.grain_owners (
  grain_id bigint PRIMARY KEY REFERENCES public.grains(id),
  account_id uuid NOT NULL REFERENCES sand_private.accounts(id),
  -- throw: written by throw_grain; backfill_017: older grains, mapped through
  -- the session as it was when 017 was applied (a best guess, see docs).
  source text NOT NULL DEFAULT 'throw' CHECK (source IN ('throw', 'backfill_017')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

CREATE INDEX IF NOT EXISTS grain_owners_account_idx ON sand_private.grain_owners (account_id);

ALTER TABLE sand_private.grain_owners ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE sand_private.grain_owners FROM PUBLIC, anon, authenticated;

INSERT INTO sand_private.grain_owners (grain_id, account_id, source)
SELECT g.id, s.account_id, 'backfill_017'
FROM public.grains AS g
JOIN sand_private.account_sessions AS s ON s.user_id = g.user_id
ON CONFLICT (grain_id) DO NOTHING;

-- Same as 011, plus: a new grain is recorded as the paying profile's.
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
  v_user uuid := auth.uid();
  v_account uuid;
  v_balance integer;
  v_charged boolean := false;
  v_result jsonb;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  -- Same lock as throw_grain_impl, taken first so the replay check, the charge
  -- and the throw are one serialized step.
  PERFORM pg_catalog.pg_advisory_xact_lock(73819, 1);

  v_account := sand_private.session_account(v_user);

  -- An idempotent retry of an already accepted throw is never charged again.
  IF v_user IS NOT NULL
     AND p_request_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.grains
       WHERE user_id = v_user AND request_id = p_request_id
     ) THEN
    UPDATE sand_private.grain_balances
    SET balance = balance - 1,
        updated_at = pg_catalog.clock_timestamp()
    WHERE account_id = v_account
      AND balance > 0
    RETURNING balance INTO v_balance;

    -- PostgREST maps PT402 to HTTP 402. A later failure in the throw itself
    -- (cooldown, validation) rolls the charge back with the transaction.
    IF NOT FOUND THEN
      RAISE SQLSTATE 'PT402' USING MESSAGE = 'No grains left';
    END IF;
    v_charged := true;
  ELSE
    SELECT balance INTO v_balance
    FROM sand_private.grain_balances
    WHERE account_id = v_account;
  END IF;

  v_result := sand_private.throw_grain_impl(p_request_id);

  -- The grain belongs to the profile whose grain was just spent, for good.
  IF v_charged AND (v_result ->> 'replayed')::boolean IS NOT TRUE THEN
    INSERT INTO sand_private.grain_owners (grain_id, account_id)
    SELECT g.id, v_account
    FROM public.grains AS g
    WHERE g.round_id = (v_result ->> 'round_id')::bigint
      AND g.number = (v_result ->> 'grain_number')::integer;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Thrown grain not found' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  RETURN v_result || pg_catalog.jsonb_build_object('grain_balance', COALESCE(v_balance, 0));
END;
$$;

REVOKE ALL ON FUNCTION public.throw_grain(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.throw_grain(uuid, text) TO authenticated;

-- --------------------------------------------------- L2: no silent Google

-- Back to the 011 rule: the session's profile is only what account_sessions
-- says. Google signs a session in only through get_profile(p_google_sign_in).
CREATE OR REPLACE FUNCTION sand_private.session_account(p_user uuid)
RETURNS uuid
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
  SELECT account_id FROM sand_private.account_sessions WHERE user_id = p_user;
$$;

REVOKE ALL ON FUNCTION sand_private.session_account(uuid) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------- H2: recent sign-in

-- How long after signing in a session may attach a new sign-in method.
CREATE OR REPLACE FUNCTION sand_private.link_window()
RETURNS interval
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT interval '10 minutes';
$$;

REVOKE ALL ON FUNCTION sand_private.link_window() FROM PUBLIC, anon, authenticated;

-- As in 011, with three changes:
-- * p_nickname is ignored: a new profile is always «Игрок-XXXX» (M4);
-- * a new identity is attached to the session's current profile (p_link, or a
--   sign-in with a method that profile does not have yet) only if this session
--   signed in within link_window() — otherwise REAUTH_REQUIRED (H2);
-- * attaching does not renew the session's sign-in time; only a sign-in does.
CREATE OR REPLACE FUNCTION sand_private.attach_identity(
  p_user uuid,
  p_provider text,
  p_subject text,
  p_label text,
  p_nickname text,
  p_link boolean
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  v_current uuid;
  v_signed_in_at timestamptz;
  v_owner uuid;
  v_account uuid;
  v_created boolean := false;
  v_attached boolean := false;
BEGIN
  IF p_user IS NULL THEN
    RAISE SQLSTATE 'PT401' USING MESSAGE = 'Session required', HINT = 'AUTH_REQUIRED';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('ton', 'telegram', 'google')
     OR p_subject IS NULL OR pg_catalog.char_length(p_subject) NOT BETWEEN 1 AND 128 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid identity', HINT = 'INVALID_IDENTITY';
  END IF;

  -- Two first sign-ins with one new identity must not make two profiles.
  PERFORM pg_catalog.pg_advisory_xact_lock(73820, pg_catalog.hashtext(p_provider || ':' || p_subject));

  SELECT account_id, linked_at INTO v_current, v_signed_in_at
  FROM sand_private.account_sessions WHERE user_id = p_user;
  SELECT account_id INTO v_owner FROM sand_private.account_identities WHERE provider = p_provider AND subject = p_subject;

  IF v_owner IS NOT NULL THEN
    IF p_link AND v_current IS DISTINCT FROM v_owner THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'This sign-in method belongs to another profile', HINT = 'IDENTITY_TAKEN';
    END IF;
    v_account := v_owner;
    IF p_label IS NOT NULL THEN
      UPDATE sand_private.account_identities SET label = p_label
      WHERE provider = p_provider AND subject = p_subject;
    END IF;
  ELSE
    IF v_current IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM sand_private.account_identities WHERE account_id = v_current AND provider = p_provider
    ) THEN
      -- A new key to an existing profile: only right after a real sign-in.
      IF v_signed_in_at IS NULL OR v_signed_in_at <= pg_catalog.clock_timestamp() - sand_private.link_window() THEN
        RAISE SQLSTATE 'PT403' USING MESSAGE = 'Sign in again to link a new sign-in method', HINT = 'REAUTH_REQUIRED';
      END IF;
      v_account := v_current;
      v_attached := true;
    ELSIF p_link THEN
      IF v_current IS NULL THEN
        RAISE SQLSTATE 'PT403' USING MESSAGE = 'Sign-in required', HINT = 'SIGN_IN_REQUIRED';
      END IF;
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'Another sign-in of this kind is already linked', HINT = 'PROVIDER_ALREADY_LINKED';
    ELSE
      v_account := pg_catalog.gen_random_uuid();
      INSERT INTO sand_private.accounts (id, nickname)
      VALUES (v_account, sand_private.generated_nickname(v_account));
      v_created := true;
    END IF;

    INSERT INTO sand_private.account_identities (provider, subject, account_id, label)
    VALUES (p_provider, p_subject, v_account, p_label);
  END IF;

  IF NOT v_attached THEN
    INSERT INTO sand_private.account_sessions (user_id, account_id, via)
    VALUES (p_user, v_account, p_provider)
    ON CONFLICT (user_id) DO UPDATE
      SET account_id = EXCLUDED.account_id,
          via = EXCLUDED.via,
          linked_at = pg_catalog.clock_timestamp();
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'account_id', v_account,
    'created', v_created,
    -- Back into a profile that existed before and that this session was not in.
    'returning', NOT v_created AND v_current IS DISTINCT FROM v_account
  );
END;
$$;

REVOKE ALL ON FUNCTION sand_private.attach_identity(uuid, text, text, text, text, boolean) FROM PUBLIC, anon, authenticated;

-- What the page needs to know about this session (not the profile): the
-- method it signed in with and how long it may still link a new method.
CREATE OR REPLACE FUNCTION sand_private.session_json(p_user uuid)
RETURNS jsonb
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
  SELECT COALESCE((
    SELECT pg_catalog.jsonb_build_object(
      'via', s.via,
      'link_window_ms', GREATEST(0, pg_catalog.floor(EXTRACT(EPOCH FROM
        (s.linked_at + sand_private.link_window() - pg_catalog.clock_timestamp())) * 1000))::bigint
    )
    FROM sand_private.account_sessions AS s
    WHERE s.user_id = p_user
  ), '{}'::jsonb);
$$;

REVOKE ALL ON FUNCTION sand_private.session_json(uuid) FROM PUBLIC, anon, authenticated;

-- Worker, player JWT: the profile of this session ({"signed_in": false} for a guest).
-- p_google_sign_in (L2): the page is back from Google — a Google session without
-- a profile signs in to its Google profile, and a profile whose session linked
-- Google gets it registered (within the link window, else link_error).
DROP FUNCTION IF EXISTS public.get_profile(text);

CREATE OR REPLACE FUNCTION public.get_profile(p_gateway_secret text, p_google_sign_in boolean DEFAULT false)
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
  v_hint text;
  v_extra jsonb := '{}'::jsonb;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  IF v_user IS NULL THEN
    RETURN sand_private.profile_json(NULL);
  END IF;

  SELECT account_id INTO v_account FROM sand_private.account_sessions WHERE user_id = v_user;

  IF COALESCE(p_google_sign_in, false) THEN
    SELECT * INTO v_google FROM sand_private.google_identity(v_user);
    IF v_google.subject IS NOT NULL THEN
      IF v_account IS NULL THEN
        v_result := sand_private.attach_identity(v_user, 'google', v_google.subject, v_google.label, NULL, false);
        RETURN sand_private.profile_json((v_result ->> 'account_id')::uuid)
          || sand_private.session_json(v_user)
          || pg_catalog.jsonb_build_object('signed_in_now', true, 'created', v_result -> 'created', 'returning', v_result -> 'returning');
      END IF;
      IF NOT EXISTS (SELECT 1 FROM sand_private.account_identities
                     WHERE provider = 'google' AND subject = v_google.subject AND account_id = v_account) THEN
        BEGIN
          PERFORM sand_private.attach_identity(v_user, 'google', v_google.subject, v_google.label, NULL, true);
        EXCEPTION WHEN SQLSTATE 'PT403' OR SQLSTATE 'PT409' THEN
          GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
          v_extra := pg_catalog.jsonb_build_object('link_error', v_hint);
        END;
      END IF;
    END IF;
  END IF;

  IF v_account IS NULL THEN
    RETURN sand_private.profile_json(NULL);
  END IF;
  RETURN sand_private.profile_json(v_account) || sand_private.session_json(v_user) || v_extra;
END;
$$;

REVOKE ALL ON FUNCTION public.get_profile(text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_profile(text, boolean) TO authenticated;

-- Worker, player JWT: removes one sign-in method from the session's profile.
CREATE OR REPLACE FUNCTION public.unlink_identity(p_provider text, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_account uuid;
  v_via text;
  v_mine timestamptz;
  v_target timestamptz;
  v_count integer;
  v_signed_out integer;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  v_account := sand_private.require_account(v_user);

  -- One change of this profile's methods at a time.
  PERFORM 1 FROM sand_private.accounts WHERE id = v_account FOR UPDATE;

  SELECT linked_at INTO v_target
  FROM sand_private.account_identities
  WHERE account_id = v_account AND provider = p_provider;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'This sign-in method is not linked', HINT = 'NOT_LINKED';
  END IF;

  SELECT pg_catalog.count(*) INTO v_count FROM sand_private.account_identities WHERE account_id = v_account;
  IF v_count <= 1 THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'The last sign-in method stays', HINT = 'LAST_SIGN_IN_METHOD';
  END IF;

  SELECT via INTO v_via FROM sand_private.account_sessions WHERE user_id = v_user;
  IF v_via = p_provider THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This session signed in with this method', HINT = 'OWN_SIGN_IN_METHOD';
  END IF;

  SELECT linked_at INTO v_mine
  FROM sand_private.account_identities
  WHERE account_id = v_account AND provider = v_via;
  IF v_mine IS NULL OR v_target < v_mine THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'This method was linked before the one this session signed in with', HINT = 'OLDER_SIGN_IN_METHOD';
  END IF;

  DELETE FROM sand_private.account_identities WHERE account_id = v_account AND provider = p_provider;
  -- Whoever came in with that method is out too.
  DELETE FROM sand_private.account_sessions
  WHERE account_id = v_account AND via = p_provider AND user_id <> v_user;
  GET DIAGNOSTICS v_signed_out = ROW_COUNT;

  RETURN sand_private.profile_json(v_account) || sand_private.session_json(v_user)
    || pg_catalog.jsonb_build_object('signed_out', v_signed_out);
END;
$$;

-- Worker, player JWT: every other session of this profile leaves it.
CREATE OR REPLACE FUNCTION public.sign_out_other_sessions(p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_account uuid;
  v_signed_out integer;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  v_account := sand_private.require_account(v_user);
  DELETE FROM sand_private.account_sessions WHERE account_id = v_account AND user_id <> v_user;
  GET DIAGNOSTICS v_signed_out = ROW_COUNT;
  RETURN sand_private.profile_json(v_account) || sand_private.session_json(v_user)
    || pg_catalog.jsonb_build_object('signed_out', v_signed_out);
END;
$$;

REVOKE ALL ON FUNCTION public.unlink_identity(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sign_out_other_sessions(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unlink_identity(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sign_out_other_sessions(text) TO authenticated;

-- ------------------------------------------------------------------ L9

CREATE TABLE IF NOT EXISTS sand_private.telegram_login_hashes (
  hash text PRIMARY KEY CHECK (hash ~ '^[0-9a-f]{64}$'),
  used_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

CREATE INDEX IF NOT EXISTS telegram_login_hashes_used_idx ON sand_private.telegram_login_hashes (used_at);

ALTER TABLE sand_private.telegram_login_hashes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE sand_private.telegram_login_hashes FROM PUBLIC, anon, authenticated;

-- Worker, player JWT, after it verified the Telegram Login Widget data (at most
-- 10 minutes old). p_auth_hash is that data's hash: each one signs in once.
-- No nickname any more (M4).
DROP FUNCTION IF EXISTS public.sign_in_telegram(text, text, text, boolean, text);

CREATE OR REPLACE FUNCTION public.sign_in_telegram(
  p_telegram_id text,
  p_label text,
  p_link boolean,
  p_auth_hash text,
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
  IF p_auth_hash IS NULL OR p_auth_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid Telegram login', HINT = 'INVALID_TELEGRAM_LOGIN';
  END IF;

  -- Older than the Worker accepts anyway (10 minutes), with room to spare.
  DELETE FROM sand_private.telegram_login_hashes
  WHERE used_at < pg_catalog.clock_timestamp() - interval '1 hour';
  INSERT INTO sand_private.telegram_login_hashes (hash) VALUES (p_auth_hash)
  ON CONFLICT (hash) DO NOTHING;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This Telegram login was already used', HINT = 'TELEGRAM_LOGIN_REUSED';
  END IF;

  v_result := sand_private.attach_identity(
    auth.uid(), 'telegram', p_telegram_id, pg_catalog.left(p_label, 64), NULL, COALESCE(p_link, false)
  );
  RETURN sand_private.profile_json((v_result ->> 'account_id')::uuid)
    || sand_private.session_json(auth.uid())
    || pg_catalog.jsonb_build_object('created', v_result -> 'created', 'returning', v_result -> 'returning');
END;
$$;

-- As in 011, plus the session's own facts (via, link window) for the page.
CREATE OR REPLACE FUNCTION public.link_wallet(p_wallet text, p_link boolean, p_gateway_secret text)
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
  IF p_wallet IS NULL OR p_wallet !~ '^-?[0-9]+:[0-9a-f]{64}$' THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid wallet', HINT = 'INVALID_IDENTITY';
  END IF;
  v_result := sand_private.attach_identity(auth.uid(), 'ton', p_wallet, NULL, NULL, COALESCE(p_link, false));
  RETURN sand_private.profile_json((v_result ->> 'account_id')::uuid)
    || sand_private.session_json(auth.uid())
    || pg_catalog.jsonb_build_object('created', v_result -> 'created', 'returning', v_result -> 'returning');
END;
$$;

REVOKE ALL ON FUNCTION public.link_wallet(text, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_wallet(text, boolean, text) TO authenticated;

REVOKE ALL ON FUNCTION public.sign_in_telegram(text, text, boolean, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sign_in_telegram(text, text, boolean, text, text) TO authenticated;

COMMIT;

-- Verification after applying (tests/db/audit2.test.mjs runs these on a throwaway Postgres):
-- 1. A grain thrown from profile A stays A's after the session signs in to B or signs out:
--    SELECT account_id FROM sand_private.grain_owners WHERE grain_id = <id>;
-- 2. SELECT * FROM pg_publication_tables WHERE tablename = 'grain_owners';  -- no rows
-- 3. A session signed in 11+ minutes ago: linking a new method -> 403 REAUTH_REQUIRED.
-- 4. sign_in_telegram twice with one hash -> second 409 TELEGRAM_LOGIN_REUSED.
-- 5. SELECT nickname FROM sand_private.accounts WHERE NOT sand_private.nickname_ok(nickname);  -- no rows
