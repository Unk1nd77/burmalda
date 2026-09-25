-- Progressive anti-clicker cooldown for throw_grain.
-- The more successful throws a user makes during the last minute,
-- the longer they must wait before the next one.

BEGIN;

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

  v_recent_count integer;
  v_cooldown interval;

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

  -- Serializes throws and round creation.
  PERFORM pg_catalog.pg_advisory_xact_lock(73819, 1);

  v_now := pg_catalog.clock_timestamp();

  -- Idempotent retry:
  -- the same request_id returns its original result and must not be
  -- blocked by the cooldown.
  SELECT *
  INTO v_existing
  FROM public.grains
  WHERE user_id = v_user
    AND request_id = p_request_id;

  IF FOUND THEN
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
      'replayed', true
    );
  END IF;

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

  v_cooldown :=
    CASE
      WHEN v_recent_count >= 21 THEN interval '30 seconds'
      WHEN v_recent_count >= 16 THEN interval '15 seconds'
      WHEN v_recent_count >= 11 THEN interval '8 seconds'
      WHEN v_recent_count >= 6  THEN interval '4 seconds'
      ELSE interval '2 seconds'
    END;

  IF v_last IS NOT NULL
     AND v_now < v_last + v_cooldown THEN
    RAISE EXCEPTION 'Wait before throwing again'
      USING ERRCODE = 'P0001';
  END IF;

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
    'replayed', false
  );
END;
$$;

COMMIT;
