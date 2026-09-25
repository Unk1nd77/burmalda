-- Sand Jar demo: first shared round and atomic grain submission.
-- Execute ONCE in a NEW Supabase project, via SQL Editor (postgres role).
-- No monetary transactions; pot_cents is DEMO ONLY.
BEGIN;

CREATE TABLE public.rounds (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'tipped')),
  grain_count integer NOT NULL DEFAULT 0 CHECK (grain_count BETWEEN 0 AND 500),
  price_cents integer NOT NULL DEFAULT 25 CHECK (price_cents = 25),
  winner_grain integer,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  CONSTRAINT round_status_consistent CHECK (
    (status = 'open' AND winner_grain IS NULL AND ended_at IS NULL)
    OR
    (status = 'tipped' AND winner_grain BETWEEN 1 AND grain_count AND ended_at IS NOT NULL)
  )
);

-- At most one open round. Closing and opening are performed in one transaction.
CREATE UNIQUE INDEX rounds_one_open ON public.rounds (status) WHERE status = 'open';

CREATE TABLE public.grains (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  round_id bigint NOT NULL REFERENCES public.rounds(id),
  number integer NOT NULL CHECK (number > 0),
  user_id uuid NOT NULL,
  nickname text NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT grains_round_number_unique UNIQUE (round_id, number),
  CONSTRAINT grains_user_request_unique UNIQUE (user_id, request_id)
);

CREATE INDEX grains_round_latest_idx ON public.grains (round_id, number DESC);
CREATE INDEX grains_user_latest_idx ON public.grains (user_id, created_at DESC);

ALTER TABLE public.rounds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.grains ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.rounds, public.grains FROM anon, authenticated;
GRANT SELECT ON TABLE public.rounds, public.grains TO anon, authenticated;
CREATE POLICY rounds_public_read ON public.rounds FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY grains_public_read ON public.grains FOR SELECT TO anon, authenticated USING (true);

-- Keep privileged game logic outside the Data API exposed schema.
CREATE SCHEMA sand_private;
REVOKE ALL ON SCHEMA sand_private FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA sand_private TO authenticated;

CREATE FUNCTION sand_private.throw_grain_impl(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_now timestamptz;
  v_last timestamptz;
  v_round public.rounds%ROWTYPE;
  v_existing public.grains%ROWTYPE;
  v_existing_round public.rounds%ROWTYPE;
  v_number integer;
  v_winner integer;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Sign-in required' USING ERRCODE = '28000';
  END IF;
  IF p_request_id IS NULL THEN
    RAISE EXCEPTION 'Missing request ID' USING ERRCODE = '22023';
  END IF;

  -- Serializes all throws and new-round creation; adequate for a small demo.
  PERFORM pg_catalog.pg_advisory_xact_lock(73819, 1);
  v_now := pg_catalog.clock_timestamp();

  -- Repeating a network request returns its original result; no double throw.
  SELECT * INTO v_existing
  FROM public.grains
  WHERE user_id = v_user AND request_id = p_request_id;
  IF FOUND THEN
    SELECT * INTO v_existing_round FROM public.rounds WHERE id = v_existing.round_id;
    RETURN pg_catalog.jsonb_build_object(
      'round_id', v_existing.round_id,
      'grain_number', v_existing.number,
      'pot_cents', v_existing.number * 25,
      'round_closed', v_existing.number = 500,
      'winner_grain', v_existing_round.winner_grain,
      'replayed', true
    );
  END IF;

  SELECT * INTO v_round FROM public.rounds WHERE status = 'open' ORDER BY id DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.rounds DEFAULT VALUES RETURNING * INTO v_round;
  END IF;

  SELECT created_at INTO v_last
  FROM public.grains
  WHERE user_id = v_user
  ORDER BY created_at DESC LIMIT 1;
  IF v_last IS NOT NULL AND v_now < v_last + interval '2 seconds' THEN
    RAISE EXCEPTION 'Wait before throwing again' USING ERRCODE = 'P0001';
  END IF;

  v_number := v_round.grain_count + 1;
  INSERT INTO public.grains (round_id, number, user_id, nickname, request_id, created_at)
  VALUES (
    v_round.id, v_number, v_user,
    'Игрок-' || pg_catalog.substring(pg_catalog.replace(v_user::text, '-', ''), 1, 6),
    p_request_id, v_now
  );

  IF v_number = 500 THEN
    -- Demo selection. Not a certified random draw, and NOT a real-money game.
    v_winner := 1 + pg_catalog.floor(pg_catalog.random() * v_number)::integer;
    UPDATE public.rounds
       SET grain_count = v_number, status = 'tipped',
           winner_grain = v_winner, ended_at = v_now
     WHERE id = v_round.id;
    INSERT INTO public.rounds DEFAULT VALUES;
  ELSE
    UPDATE public.rounds SET grain_count = v_number WHERE id = v_round.id;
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

REVOKE ALL ON FUNCTION sand_private.throw_grain_impl(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION sand_private.throw_grain_impl(uuid) TO authenticated;

-- Public RPC has INVOKER permissions and only delegates into private code.
CREATE FUNCTION public.throw_grain(p_request_id uuid)
RETURNS jsonb
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$ SELECT sand_private.throw_grain_impl(p_request_id); $$;

REVOKE ALL ON FUNCTION public.throw_grain(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.throw_grain(uuid) TO authenticated;

-- Start empty: never fabricate the original demo's #42 or its 1842 grains.
INSERT INTO public.rounds DEFAULT VALUES;
COMMIT;

-- Manual read-only verification after successful execution:
-- SELECT id, status, grain_count, winner_grain FROM public.rounds ORDER BY id DESC LIMIT 3;
-- SELECT count(*) FROM public.grains;
