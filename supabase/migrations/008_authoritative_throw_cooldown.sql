-- Make the database the single source of truth for progressive throw cooldowns.
-- The accepted throw freezes its next_allowed_at in private state so the browser
-- and the server cannot disagree while the one-minute activity window decays.

BEGIN;

CREATE TABLE IF NOT EXISTS sand_private.throw_cooldowns (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  next_allowed_at timestamptz NOT NULL,
  cooldown_ms integer NOT NULL CHECK (cooldown_ms >= 0),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

REVOKE ALL ON TABLE sand_private.throw_cooldowns FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION sand_private.throw_cooldown_ms(p_successes_last_minute integer)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_successes_last_minute >= 21 THEN 30000
    WHEN p_successes_last_minute >= 16 THEN 15000
    WHEN p_successes_last_minute >= 11 THEN 8000
    WHEN p_successes_last_minute >= 6  THEN 4000
    ELSE 2000
  END;
$$;

REVOKE ALL ON FUNCTION sand_private.throw_cooldown_ms(integer) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION sand_private.throw_grain_impl(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_now timestamptz;
  v_last timestamptz;
  v_recent_count integer := 0;

  v_cooldown_ms integer := 0;
  v_next_allowed_at timestamptz;
  v_remaining_ms integer := 0;
  v_has_cooldown_state boolean := false;
  v_replayed boolean := false;

  v_round public.rounds%ROWTYPE;
  v_existing public.grains%ROWTYPE;
  v_existing_round public.rounds%ROWTYPE;
  v_number integer;
  v_winner integer;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Sign-in required'
      USING ERRCODE = '28000';
  END IF;

  IF p_request_id IS NULL THEN
    RAISE EXCEPTION 'Missing request ID'
      USING ERRCODE = '22023';
  END IF;

  -- Serialize all throws so cooldown state, round counters and idempotency stay consistent.
  PERFORM pg_catalog.pg_advisory_xact_lock(73819, 1);
  v_now := pg_catalog.clock_timestamp();

  SELECT *
  INTO v_existing
  FROM public.grains
  WHERE user_id = v_user
    AND request_id = p_request_id;
  v_replayed := FOUND;

  SELECT next_allowed_at, cooldown_ms
  INTO v_next_allowed_at, v_cooldown_ms
  FROM sand_private.throw_cooldowns
  WHERE user_id = v_user;
  v_has_cooldown_state := FOUND;

  -- Bootstrap users who already had recent throws before migration 008.
  IF NOT v_has_cooldown_state THEN
    SELECT created_at
    INTO v_last
    FROM public.grains
    WHERE user_id = v_user
    ORDER BY created_at DESC
    LIMIT 1;

    SELECT pg_catalog.count(*)
    INTO v_recent_count
    FROM public.grains
    WHERE user_id = v_user
      AND created_at > v_now - interval '1 minute';

    IF v_last IS NOT NULL THEN
      v_cooldown_ms := sand_private.throw_cooldown_ms(v_recent_count);
      v_next_allowed_at := v_last + (v_cooldown_ms * interval '1 millisecond');

      INSERT INTO sand_private.throw_cooldowns (user_id, next_allowed_at, cooldown_ms, updated_at)
      VALUES (v_user, v_next_allowed_at, v_cooldown_ms, v_now)
      ON CONFLICT (user_id) DO UPDATE
      SET next_allowed_at = EXCLUDED.next_allowed_at,
          cooldown_ms = EXCLUDED.cooldown_ms,
          updated_at = EXCLUDED.updated_at;
    ELSE
      v_cooldown_ms := 0;
      v_next_allowed_at := v_now;
    END IF;
  END IF;

  v_remaining_ms := pg_catalog.greatest(
    0,
    pg_catalog.ceil(
      pg_catalog.extract(epoch FROM (v_next_allowed_at - v_now)) * 1000
    )::integer
  );

  -- Idempotent retry returns the current authoritative cooldown state and never
  -- creates a second grain.
  IF v_replayed THEN
    SELECT *
    INTO v_existing_round
    FROM public.rounds
    WHERE id = v_existing.round_id;

    RETURN pg_catalog.jsonb_build_object(
      'round_id', v_existing.round_id,
      'grain_number', v_existing.number,
      'pot_cents', v_existing.number * 25,
      'round_closed', v_existing.number = 500,
      'winner_grain', v_existing_round.winner_grain,
      'replayed', true,
      'cooldown_ms', v_cooldown_ms,
      'cooldown_remaining_ms', v_remaining_ms,
      'next_allowed_at', v_next_allowed_at
    );
  END IF;

  IF v_remaining_ms > 0 THEN
    RAISE EXCEPTION 'Wait before throwing again'
      USING
        ERRCODE = 'P0001',
        DETAIL = pg_catalog.jsonb_build_object(
          'cooldown_ms', v_cooldown_ms,
          'remaining_ms', v_remaining_ms,
          'next_allowed_at', v_next_allowed_at
        )::text;
  END IF;

  -- Count accepted throws immediately before this one. The new throw is included
  -- when selecting the cooldown tier for the next attempt.
  SELECT pg_catalog.count(*)
  INTO v_recent_count
  FROM public.grains
  WHERE user_id = v_user
    AND created_at > v_now - interval '1 minute';

  SELECT *
  INTO v_round
  FROM public.rounds
  WHERE status = 'open'
  ORDER BY id DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.rounds
    DEFAULT VALUES
    RETURNING * INTO v_round;
  END IF;

  v_number := v_round.grain_count + 1;

  INSERT INTO public.grains (
    round_id,
    number,
    user_id,
    nickname,
    request_id,
    created_at
  )
  VALUES (
    v_round.id,
    v_number,
    v_user,
    'Игрок-' ||
      pg_catalog.substring(
        pg_catalog.replace(v_user::text, '-', ''),
        1,
        6
      ),
    p_request_id,
    v_now
  );

  v_cooldown_ms := sand_private.throw_cooldown_ms(v_recent_count + 1);
  v_next_allowed_at := v_now + (v_cooldown_ms * interval '1 millisecond');
  v_remaining_ms := v_cooldown_ms;

  INSERT INTO sand_private.throw_cooldowns (user_id, next_allowed_at, cooldown_ms, updated_at)
  VALUES (v_user, v_next_allowed_at, v_cooldown_ms, v_now)
  ON CONFLICT (user_id) DO UPDATE
  SET next_allowed_at = EXCLUDED.next_allowed_at,
      cooldown_ms = EXCLUDED.cooldown_ms,
      updated_at = EXCLUDED.updated_at;

  IF v_number = 500 THEN
    v_winner :=
      1 + pg_catalog.floor(
        pg_catalog.random() * v_number
      )::integer;

    UPDATE public.rounds
    SET
      grain_count = v_number,
      status = 'tipped',
      winner_grain = v_winner,
      ended_at = v_now
    WHERE id = v_round.id;

    INSERT INTO public.rounds DEFAULT VALUES;
  ELSE
    UPDATE public.rounds
    SET grain_count = v_number
    WHERE id = v_round.id;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'round_id', v_round.id,
    'grain_number', v_number,
    'pot_cents', v_number * 25,
    'round_closed', v_number = 500,
    'winner_grain', v_winner,
    'replayed', false,
    'cooldown_ms', v_cooldown_ms,
    'cooldown_remaining_ms', v_remaining_ms,
    'next_allowed_at', v_next_allowed_at
  );
END;
$$;

COMMIT;
