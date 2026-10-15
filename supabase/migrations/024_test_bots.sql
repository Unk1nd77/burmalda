-- Test bots on the dev site (owner, 16.10: «боты не кидают песчинки, а только в чат пишут»).
--
-- Until launch the prototype's fake viewers (lexa_ton, marina.k, Тёмный_Лорд,
-- kris, дед_инсайд, sasha_k, vovan228) are REAL players of this database: each
-- has its own profile (sand_private.accounts, listed in sand_private.test_bots),
-- and public.bot_throw makes one of them buy one grain and throw it into the
-- open round by the same path a player's throw takes — the counter, the pot,
-- the Realtime feed, sand_private.grain_owners, the tip at 500 and the payout
-- to the winner's balance (019) all work exactly as for players. A bot can win;
-- its winnings are test money like the rest.
--
-- * Money: when the bot's balance is short of one grain, exactly one grain's
--   price is credited as 'test_credit' (022's kind, reference 'bot:<id>');
--   then one grain is bought (ledger 'buy_grains', like buy_grains) and spent
--   (like throw_grain). The books balance: balance = sum of the ledger.
-- * No throw cooldown for bots (no row in throw_cooldowns: its user_id must be a
--   Supabase auth user, and a bot has none). Every other rule stays.
-- * A bot's grains carry its profile id as grains.user_id (a bot has no auth
--   user; a random profile id never equals a player's session id, so «мои»
--   never shows a bot's grain to anyone).
-- * Nothing is thrown while there is no open round, or for 20 s after a round
--   tipped (the jar is tipping and the winner is shown, as in the prototype).
-- * Who calls it: only the Worker's cron (worker/bots.js), only with
--   TEST_COINS = "on". Like the other Worker-only RPCs without a player
--   (confirm_ton_transfers, admin_overview): granted to anon, refused without
--   the gateway secret; a player session (authenticated) cannot call it at all.
--   Only the seven nicknames above are accepted.
-- * sand_private.place_grain: throw_grain_impl's body (013), unchanged, with
--   the thrower and the cooldown as parameters; throw_grain_impl is now a thin
--   wrapper (auth.uid(), cooldown on), so players and bots share one path.
--
-- Before launch supabase/maintenance/wipe_test_money.sql removes the bots'
-- profiles (with their grains, ledger and balances). Apply after 023.

BEGIN;

-- ------------------------------------------------------------ the bots

CREATE TABLE IF NOT EXISTS sand_private.test_bots (
  nickname text PRIMARY KEY CONSTRAINT test_bots_nickname_check CHECK (sand_private.nickname_ok(nickname)),
  account_id uuid NOT NULL UNIQUE REFERENCES sand_private.accounts(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

ALTER TABLE sand_private.test_bots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE sand_private.test_bots FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------ one throw path

-- The body of throw_grain_impl (013), line for line, with two parameters:
--   p_user      the grain's user_id (a player's auth.uid(), a bot's profile id);
--   p_account   the profile whose nickname the feed shows (NULL: the session's, as before);
--   p_cooldown  false for bots only: no throw_cooldowns read or written.
CREATE OR REPLACE FUNCTION sand_private.place_grain(
  p_user uuid,
  p_request_id uuid,
  p_account uuid,
  p_cooldown boolean
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  v_user uuid := p_user;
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
  v_nickname text;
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

  IF p_cooldown IS NOT FALSE THEN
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

    v_remaining_ms := GREATEST(
      0,
      CEIL(
        EXTRACT(EPOCH FROM (v_next_allowed_at - v_now)) * 1000
      )::integer
    );
  ELSE
    -- A bot: no cooldown.
    v_cooldown_ms := 0;
    v_next_allowed_at := v_now;
    v_remaining_ms := 0;
  END IF;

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
      'pot_nanoton', (v_existing.number::bigint * v_existing_round.grain_price_nanoton)::text,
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

  IF p_cooldown IS NOT FALSE THEN
    -- Count accepted throws immediately before this one. The new throw is included
    -- when selecting the cooldown tier for the next attempt.
    SELECT pg_catalog.count(*)
    INTO v_recent_count
    FROM public.grains
    WHERE user_id = v_user
      AND created_at > v_now - interval '1 minute';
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

  -- The feed shows the profile's nickname (013); a session without a profile
  -- keeps the old generated name. A bot names its profile (024).
  IF p_account IS NOT NULL THEN
    SELECT a.nickname
    INTO v_nickname
    FROM sand_private.accounts AS a
    WHERE a.id = p_account;
  ELSE
    SELECT a.nickname
    INTO v_nickname
    FROM sand_private.account_sessions AS s
    JOIN sand_private.accounts AS a ON a.id = s.account_id
    WHERE s.user_id = v_user;
  END IF;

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
    COALESCE(
      v_nickname,
      'Игрок-' ||
        pg_catalog.substring(
          pg_catalog.replace(v_user::text, '-', ''),
          1,
          6
        )
    ),
    p_request_id,
    v_now
  );

  IF p_cooldown IS NOT FALSE THEN
    v_cooldown_ms := sand_private.throw_cooldown_ms(v_recent_count + 1);
    v_next_allowed_at := v_now + (v_cooldown_ms * interval '1 millisecond');
    v_remaining_ms := v_cooldown_ms;

    INSERT INTO sand_private.throw_cooldowns (user_id, next_allowed_at, cooldown_ms, updated_at)
    VALUES (v_user, v_next_allowed_at, v_cooldown_ms, v_now)
    ON CONFLICT (user_id) DO UPDATE
    SET next_allowed_at = EXCLUDED.next_allowed_at,
        cooldown_ms = EXCLUDED.cooldown_ms,
        updated_at = EXCLUDED.updated_at;
  END IF;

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
    'pot_nanoton', (v_number::bigint * v_round.grain_price_nanoton)::text,
    'round_closed', v_number = 500,
    'winner_grain', v_winner,
    'replayed', false,
    'cooldown_ms', v_cooldown_ms,
    'cooldown_remaining_ms', v_remaining_ms,
    'next_allowed_at', v_next_allowed_at
  );
END;
$$;

REVOKE ALL ON FUNCTION sand_private.place_grain(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;

-- A player's throw: exactly as before (public.throw_grain of 019 calls this).
CREATE OR REPLACE FUNCTION sand_private.throw_grain_impl(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RETURN sand_private.place_grain(auth.uid(), p_request_id, NULL, true);
END;
$$;

REVOKE ALL ON FUNCTION sand_private.throw_grain_impl(uuid) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------- a bot's throw

-- Worker cron only (gateway secret, no player JWT). Returns the throw's result
-- (round_id, grain_number, round_closed, winner_grain …) with thrown = true,
-- or {thrown: false, reason} when the jar is not open.
CREATE OR REPLACE FUNCTION public.bot_throw(p_nickname text, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid;
  v_ended timestamptz;
  v_price bigint;
  v_balance bigint;
  v_request uuid := pg_catalog.gen_random_uuid();
  v_result jsonb;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  -- The prototype's viewers, and nobody else.
  IF p_nickname IS NULL OR p_nickname NOT IN ('lexa_ton', 'marina.k', 'Тёмный_Лорд', 'kris', 'дед_инсайд', 'sasha_k', 'vovan228') THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Unknown bot', HINT = 'INVALID_NICKNAME';
  END IF;

  -- Same lock as every throw, taken first: the round check, the bot's profile,
  -- the purchase and the throw are one serialized step.
  PERFORM pg_catalog.pg_advisory_xact_lock(73819, 1);

  IF NOT EXISTS (SELECT 1 FROM public.rounds WHERE status = 'open') THEN
    RETURN pg_catalog.jsonb_build_object('thrown', false, 'reason', 'no_open_round');
  END IF;
  -- The jar is tipping: let the winner be shown first.
  SELECT ended_at INTO v_ended FROM public.rounds WHERE status = 'tipped' ORDER BY id DESC LIMIT 1;
  IF v_ended IS NOT NULL AND v_ended > pg_catalog.clock_timestamp() - interval '20 seconds' THEN
    RETURN pg_catalog.jsonb_build_object('thrown', false, 'reason', 'tipping');
  END IF;

  -- The bot's profile: found, or made once with the prototype's nickname.
  SELECT account_id INTO v_account FROM sand_private.test_bots WHERE nickname = p_nickname;
  IF NOT FOUND THEN
    v_account := pg_catalog.gen_random_uuid();
    INSERT INTO sand_private.accounts (id, nickname) VALUES (v_account, p_nickname);
    INSERT INTO sand_private.test_bots (nickname, account_id) VALUES (p_nickname, v_account);
  ELSE
    UPDATE sand_private.accounts
    SET nickname = p_nickname,
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = v_account
      AND nickname IS DISTINCT FROM p_nickname;
  END IF;

  -- Test money for one grain, only when the balance (e.g. winnings) is short.
  v_price := sand_private.grain_price();
  SELECT ton_balance INTO v_balance FROM sand_private.accounts WHERE id = v_account FOR UPDATE;
  IF v_balance < v_price THEN
    PERFORM sand_private.ledger_credit(v_account, 'test_credit', v_price, 'bot:' || v_request::text);
  END IF;

  -- Buys one grain, booked as buy_grains books it (018).
  UPDATE sand_private.accounts
  SET ton_balance = ton_balance - v_price,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = v_account
    AND ton_balance >= v_price
  RETURNING ton_balance INTO v_balance;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT402' USING MESSAGE = 'Not enough TON', HINT = 'INSUFFICIENT_TON';
  END IF;
  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, grains, reference)
  VALUES (v_account, 'buy_grains', -v_price, v_balance, 1, v_request::text);
  PERFORM sand_private.credit_grains(v_account, 1);

  -- Spends it, as throw_grain does (019).
  UPDATE sand_private.grain_balances
  SET balance = balance - 1,
      updated_at = pg_catalog.clock_timestamp()
  WHERE account_id = v_account
    AND balance > 0;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT402' USING MESSAGE = 'No grains left';
  END IF;

  v_result := sand_private.place_grain(v_account, v_request, v_account, false);

  -- The grain belongs to the bot's profile, for good (as in throw_grain, 019).
  INSERT INTO sand_private.grain_owners (grain_id, account_id)
  SELECT g.id, v_account
  FROM public.grains AS g
  WHERE g.round_id = (v_result ->> 'round_id')::bigint
    AND g.number = (v_result ->> 'grain_number')::integer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Thrown grain not found' USING ERRCODE = 'P0002';
  END IF;

  -- This throw tipped the round: the winner is paid now, with the throw (019).
  IF (v_result ->> 'round_closed')::boolean IS TRUE THEN
    PERFORM sand_private.settle_round((v_result ->> 'round_id')::bigint);
  END IF;

  RETURN v_result || pg_catalog.jsonb_build_object('thrown', true, 'nickname', p_nickname);
END;
$$;

-- Like confirm_ton_transfers and admin_overview: the Worker calls it without a
-- player (anon key + gateway secret); never a player session.
REVOKE ALL ON FUNCTION public.bot_throw(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_throw(text, text) TO anon;

COMMIT;

-- Verification after applying:
-- 1. public.bot_throw('kris', 'wrong') -> 42501; public.bot_throw('someone', <secret>) -> 400 INVALID_NICKNAME.
-- 2. A player's throw works as before (cooldown included).
-- 3. A minute after the Worker is out with TEST_COINS = "on": bots' rows in the feed
--    SELECT number, nickname, created_at FROM public.grains ORDER BY id DESC LIMIT 10;
--    SELECT b.nickname, a.ton_balance FROM sand_private.test_bots b JOIN sand_private.accounts a ON a.id = b.account_id;
-- 4. The books still balance: no rows from
--    SELECT a.id FROM sand_private.accounts a LEFT JOIN sand_private.ton_ledger l ON l.account_id = a.id
--    GROUP BY a.id, a.ton_balance HAVING a.ton_balance <> COALESCE(sum(l.amount), 0);
