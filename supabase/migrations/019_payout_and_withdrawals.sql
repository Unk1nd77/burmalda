-- Winner payout and withdrawal requests (15.10, the owner's decisions).
--
-- 1. Round end: in the same transaction as the throw that tips the round,
--    sand_private.settle_round credits the owner of the winning grain
--    (sand_private.grain_owners, 017) with the pot minus the game's commission
--    — ledger entry 'winnings', reference 'round:<id>', so never twice. The
--    commission stays with the game; sand_private.round_payouts is the book of
--    every round's money: pot = winnings + commission (a CHECK). A winning
--    grain with no owner row is not guessed: the payout is 'needs_review'.
--    Neither is an owner 017 only guessed (grain_owners.source =
--    'backfill_017', mapped through the session at the time): 'needs_review',
--    the guessed profile is named in the note for the person who decides.
--    The commission percent lives in sand_private.settings.commission_percent
--    (10 by default); every new round takes the percent of the moment
--    (rounds.commission_percent), a running round keeps its own — like the price.
-- 2. Only winnings can be withdrawn: withdrawable = winnings credited −
--    withdrawals requested or sent, never more than the balance.
-- 3. A withdrawal is a REQUEST: request_withdrawal takes the amount off the
--    balance at once (ledger 'withdrawal') to the profile's linked TON wallet;
--    the owner sends TON by hand and marks it 'sent', or 'rejected' (the money
--    comes back, ledger 'withdrawal_return'). Nothing is sent by the server.
-- 4. Owner tools (the Worker's /admin): admin_overview, admin_mark_withdrawal_sent,
--    admin_reject_withdrawal — Worker only (gateway secret, no player JWT).
--
-- Rounds that ended before this migration are not paid automatically (see
-- docs/account-setup.md: SELECT sand_private.settle_round(<id>) pays one by hand).
--
-- Apply after 011–018, together with the Worker/site release of the same date.

BEGIN;

-- ------------------------------------------------------- the commission

ALTER TABLE sand_private.settings
  ADD COLUMN IF NOT EXISTS commission_percent smallint NOT NULL DEFAULT 10
  -- More than half is taken for a typo.
  CONSTRAINT settings_commission_percent_check CHECK (commission_percent BETWEEN 0 AND 50);

CREATE OR REPLACE FUNCTION sand_private.commission_percent()
RETURNS smallint
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_percent smallint;
BEGIN
  SELECT commission_percent INTO v_percent FROM sand_private.settings WHERE id = 1;
  IF v_percent IS NULL THEN
    RAISE EXCEPTION 'Commission is not set (sand_private.settings)' USING ERRCODE = '22023';
  END IF;
  RETURN v_percent;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.commission_percent() FROM PUBLIC, anon, authenticated;

-- Existing rounds get the default (10); new rounds take the setting of the moment.
ALTER TABLE public.rounds
  ADD COLUMN IF NOT EXISTS commission_percent smallint NOT NULL DEFAULT 10
  CONSTRAINT rounds_commission_percent_check CHECK (commission_percent BETWEEN 0 AND 50);
ALTER TABLE public.rounds ALTER COLUMN commission_percent SET DEFAULT sand_private.commission_percent();

-- ------------------------------------------------------------ the ledger

-- Two new kinds: a withdrawal request takes TON off the balance, a rejected
-- one gives it back. Spending kinds are negative, everything else positive.
ALTER TABLE sand_private.ton_ledger DROP CONSTRAINT IF EXISTS ton_ledger_entry_type_check;
ALTER TABLE sand_private.ton_ledger ADD CONSTRAINT ton_ledger_entry_type_check CHECK (entry_type IN (
  'topup_ton', 'topup_stars', 'buy_grains', 'winnings', 'adjustment', 'withdrawal', 'withdrawal_return'
));
ALTER TABLE sand_private.ton_ledger DROP CONSTRAINT IF EXISTS ton_ledger_sign;
ALTER TABLE sand_private.ton_ledger ADD CONSTRAINT ton_ledger_sign CHECK (
  entry_type = 'adjustment' OR (entry_type IN ('buy_grains', 'withdrawal')) = (amount < 0)
);

-- Takes p_amount nanoTON once per (p_type, p_reference). Returns the new
-- balance, or NULL when that reference was already debited. Not enough TON:
-- 402 INSUFFICIENT_TON.
CREATE OR REPLACE FUNCTION sand_private.ledger_debit(
  p_account uuid,
  p_type text,
  p_amount bigint,
  p_reference text
)
RETURNS bigint
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  v_balance bigint;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 OR p_type IS DISTINCT FROM 'withdrawal' THEN
    RAISE EXCEPTION 'Invalid debit' USING ERRCODE = '22023';
  END IF;

  SELECT ton_balance INTO v_balance FROM sand_private.accounts WHERE id = p_account FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown account' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (SELECT 1 FROM sand_private.ton_ledger WHERE entry_type = p_type AND reference = p_reference) THEN
    RETURN NULL;
  END IF;

  IF v_balance < p_amount THEN
    RAISE SQLSTATE 'PT402' USING MESSAGE = 'Not enough TON', HINT = 'INSUFFICIENT_TON';
  END IF;

  UPDATE sand_private.accounts
  SET ton_balance = ton_balance - p_amount,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_account
  RETURNING ton_balance INTO v_balance;

  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, reference)
  VALUES (p_account, p_type, -p_amount, v_balance, p_reference);

  RETURN v_balance;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.ledger_debit(uuid, text, bigint, text) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------- round payouts

-- The book of every finished round: the pot, what the winner got, what the
-- game kept. 'needs_review': nobody was credited; a person decides
-- (sand_private.pay_round_manually).
CREATE TABLE IF NOT EXISTS sand_private.round_payouts (
  round_id bigint PRIMARY KEY REFERENCES public.rounds(id),
  winner_grain integer NOT NULL,
  grain_id bigint REFERENCES public.grains(id),
  account_id uuid REFERENCES sand_private.accounts(id),
  pot_nanoton bigint NOT NULL CHECK (pot_nanoton > 0),
  commission_percent smallint NOT NULL CHECK (commission_percent BETWEEN 0 AND 50),
  winnings_nanoton bigint NOT NULL CHECK (winnings_nanoton > 0),
  commission_nanoton bigint NOT NULL CHECK (commission_nanoton >= 0),
  status text NOT NULL CHECK (status IN ('paid', 'needs_review')),
  note text CHECK (note IS NULL OR pg_catalog.char_length(note) <= 500),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  paid_at timestamptz,
  -- The books balance: everything in the pot is either the prize or the commission.
  CONSTRAINT round_payouts_books CHECK (winnings_nanoton + commission_nanoton = pot_nanoton),
  CONSTRAINT round_payouts_paid CHECK ((status = 'paid') = (account_id IS NOT NULL AND paid_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS round_payouts_review_idx ON sand_private.round_payouts (round_id DESC) WHERE status = 'needs_review';

ALTER TABLE sand_private.round_payouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE sand_private.round_payouts FROM PUBLIC, anon, authenticated;

-- Pays a finished round once: the winning grain's owner gets pot − commission
-- on the TON balance. Repeated or concurrent calls return the first result.
-- Never raises for a missing owner or a failed credit: the round is then
-- 'needs_review' (the throw that tipped the round must not fail because of it).
CREATE OR REPLACE FUNCTION sand_private.settle_round(p_round_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  v_round public.rounds%ROWTYPE;
  v_payout sand_private.round_payouts%ROWTYPE;
  v_grain_id bigint;
  v_owner uuid;
  v_source text;
  v_pot bigint;
  v_commission bigint;
  v_winnings bigint;
  v_credited bigint;
  v_note text;
BEGIN
  -- The round's row lock orders duplicate and concurrent calls.
  SELECT * INTO v_round FROM public.rounds WHERE id = p_round_id FOR UPDATE;
  IF NOT FOUND OR v_round.status <> 'tipped' OR v_round.winner_grain IS NULL THEN
    RAISE EXCEPTION 'Round % is not finished', p_round_id USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_payout FROM sand_private.round_payouts WHERE round_id = p_round_id;
  IF FOUND THEN
    RETURN pg_catalog.to_jsonb(v_payout) || pg_catalog.jsonb_build_object('replayed', true);
  END IF;

  v_pot := v_round.grain_count::bigint * v_round.grain_price_nanoton;
  v_commission := v_pot * v_round.commission_percent / 100;
  v_winnings := v_pot - v_commission;

  SELECT g.id, o.account_id, o.source INTO v_grain_id, v_owner, v_source
  FROM public.grains AS g
  LEFT JOIN sand_private.grain_owners AS o ON o.grain_id = g.id
  WHERE g.round_id = p_round_id AND g.number = v_round.winner_grain;

  IF v_owner IS NULL THEN
    v_note := CASE WHEN v_grain_id IS NULL THEN 'winning grain not found' ELSE 'winning grain has no owner' END;
  ELSIF v_source IS DISTINCT FROM 'throw' THEN
    -- Recorded by guess (017 backfill), not by the throw that paid for it: a
    -- person checks and pays by hand (pay_round_manually). Nobody is credited.
    v_note := 'winning grain owner is only a guess (' || COALESCE(v_source, 'unknown') || '): profile '
      || v_owner::text || '; check, then sand_private.pay_round_manually';
  ELSE
    BEGIN
      v_credited := sand_private.ledger_credit(v_owner, 'winnings', v_winnings, 'round:' || p_round_id::text);
      IF v_credited IS NULL THEN
        v_note := 'winnings for this round are already in the ledger';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_note := pg_catalog.left('payout failed: ' || SQLSTATE || ' ' || SQLERRM, 500);
    END;
  END IF;

  INSERT INTO sand_private.round_payouts (
    round_id, winner_grain, grain_id, account_id, pot_nanoton, commission_percent,
    winnings_nanoton, commission_nanoton, status, note, paid_at
  )
  VALUES (
    p_round_id, v_round.winner_grain, v_grain_id,
    CASE WHEN v_note IS NULL THEN v_owner END,
    v_pot, v_round.commission_percent, v_winnings, v_commission,
    CASE WHEN v_note IS NULL THEN 'paid' ELSE 'needs_review' END,
    v_note,
    CASE WHEN v_note IS NULL THEN pg_catalog.clock_timestamp() END
  )
  RETURNING * INTO v_payout;

  RETURN pg_catalog.to_jsonb(v_payout) || pg_catalog.jsonb_build_object('replayed', false);
END;
$$;

REVOKE ALL ON FUNCTION sand_private.settle_round(bigint) FROM PUBLIC, anon, authenticated;

-- For the owner, in the SQL editor only (no grants): pays a 'needs_review'
-- round to the profile a person chose. Same ledger key, so never twice.
CREATE OR REPLACE FUNCTION sand_private.pay_round_manually(p_round_id bigint, p_account uuid, p_note text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  v_payout sand_private.round_payouts%ROWTYPE;
BEGIN
  SELECT * INTO v_payout FROM sand_private.round_payouts WHERE round_id = p_round_id FOR UPDATE;
  IF NOT FOUND OR v_payout.status <> 'needs_review' THEN
    RAISE EXCEPTION 'Round % has no payout waiting for review', p_round_id USING ERRCODE = '22023';
  END IF;
  IF sand_private.ledger_credit(p_account, 'winnings', v_payout.winnings_nanoton, 'round:' || p_round_id::text) IS NULL THEN
    RAISE EXCEPTION 'Winnings of round % are already in the ledger', p_round_id USING ERRCODE = '22023';
  END IF;
  UPDATE sand_private.round_payouts
  SET status = 'paid',
      account_id = p_account,
      paid_at = pg_catalog.clock_timestamp(),
      note = pg_catalog.left(COALESCE(p_note, 'paid by hand') || ' (was: ' || COALESCE(note, '') || ')', 500)
  WHERE round_id = p_round_id
  RETURNING * INTO v_payout;
  RETURN pg_catalog.to_jsonb(v_payout);
END;
$$;

REVOKE ALL ON FUNCTION sand_private.pay_round_manually(bigint, uuid, text) FROM PUBLIC, anon, authenticated;

-- Same as 017, plus: the throw that tips the round pays the winner in the
-- same transaction (a replay of that throw changes nothing: settle_round is
-- idempotent).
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

  -- This throw tipped the round: the winner is paid now, with the throw (019).
  IF (v_result ->> 'round_closed')::boolean IS TRUE THEN
    PERFORM sand_private.settle_round((v_result ->> 'round_id')::bigint);
  END IF;

  RETURN v_result || pg_catalog.jsonb_build_object('grain_balance', COALESCE(v_balance, 0));
END;
$$;

REVOKE ALL ON FUNCTION public.throw_grain(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.throw_grain(uuid, text) TO authenticated;

-- Same as 016, plus each round's commission_percent (the page shows the prize).
CREATE OR REPLACE FUNCTION public.get_round_snapshot(
  p_round_id bigint DEFAULT NULL,
  p_feed_limit integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH active AS (
    SELECT r.*
    FROM public.rounds AS r
    WHERE r.status = 'open'
    ORDER BY r.id DESC
    LIMIT 1
  ), shown AS (
    SELECT s.*
    FROM (
      SELECT r.*, 0 AS pick FROM public.rounds AS r WHERE r.id = p_round_id
      UNION ALL
      SELECT a.*, 1 AS pick FROM active AS a
    ) AS s
    ORDER BY s.pick
    LIMIT 1
  ), previous AS (
    SELECT r.*
    FROM public.rounds AS r
    WHERE r.status = 'tipped'
    ORDER BY r.id DESC
    LIMIT 1
  ), feed AS (
    SELECT g.id, g.round_id, g.number, g.nickname, g.created_at,
      COALESCE(g.user_id = auth.uid(), false) AS is_mine
    FROM public.grains AS g
    WHERE g.round_id = (SELECT id FROM shown)
    ORDER BY g.number DESC
    LIMIT LEAST(GREATEST(COALESCE(p_feed_limit, 20), 1), 50)
  ), round_json AS (
    SELECT kind, jsonb_build_object(
      'id', x.id,
      'status', x.status,
      'grain_count', x.grain_count,
      'price_cents', x.price_cents,
      'grain_price_nanoton', x.grain_price_nanoton,
      'commission_percent', x.commission_percent,
      'winner_grain', x.winner_grain,
      'started_at', x.started_at,
      'ended_at', x.ended_at
    ) AS body
    FROM (
      SELECT 'active' AS kind, a.id, a.status, a.grain_count, a.price_cents, a.grain_price_nanoton,
        a.commission_percent, a.winner_grain, a.started_at, a.ended_at FROM active AS a
      UNION ALL
      SELECT 'round', s.id, s.status, s.grain_count, s.price_cents, s.grain_price_nanoton,
        s.commission_percent, s.winner_grain, s.started_at, s.ended_at FROM shown AS s
      UNION ALL
      SELECT 'previous', p.id, p.status, p.grain_count, p.price_cents, p.grain_price_nanoton,
        p.commission_percent, p.winner_grain, p.started_at, p.ended_at FROM previous AS p
    ) AS x
  )
  SELECT jsonb_build_object(
    'active', (SELECT body FROM round_json WHERE kind = 'active'),
    'round', (SELECT body FROM round_json WHERE kind = 'round'),
    'previous', (SELECT body FROM round_json WHERE kind = 'previous'),
    'grains', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', f.id,
        'round_id', f.round_id,
        'number', f.number,
        'nickname', f.nickname,
        'created_at', f.created_at,
        'is_mine', f.is_mine
      ) ORDER BY f.number DESC)
      FROM feed AS f
    ), '[]'::jsonb),
    'mine', COALESCE((
      SELECT jsonb_agg(g.number ORDER BY g.number DESC)
      FROM public.grains AS g
      WHERE g.round_id = (SELECT id FROM shown)
        AND auth.uid() IS NOT NULL
        AND g.user_id = auth.uid()
    ), '[]'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION public.get_round_snapshot(bigint, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_round_snapshot(bigint, integer) TO authenticated;

-- --------------------------------------------------------- withdrawals

CREATE TABLE IF NOT EXISTS sand_private.withdrawals (
  -- The page's request id: a repeated request is the same withdrawal.
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES sand_private.accounts(id),
  amount_nanoton bigint NOT NULL CHECK (amount_nanoton > 0),
  -- The profile's TON wallet at request time (raw form 0:<hex>), and when it
  -- was linked to the profile (a fresh wallet is a warning sign, audit H2).
  destination text NOT NULL CHECK (destination ~ '^-?[0-9]+:[0-9a-f]{64}$'),
  wallet_linked_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'sent', 'rejected')),
  tx_hash text CHECK (tx_hash IS NULL OR tx_hash ~ '^[A-Za-z0-9+/=_-]{1,128}$'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  decided_at timestamptz,
  CONSTRAINT withdrawals_decided CHECK ((status = 'requested') = (decided_at IS NULL)),
  CONSTRAINT withdrawals_tx_hash CHECK (status = 'sent' OR tx_hash IS NULL)
);

CREATE INDEX IF NOT EXISTS withdrawals_account_idx ON sand_private.withdrawals (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS withdrawals_created_idx ON sand_private.withdrawals (created_at DESC);

ALTER TABLE sand_private.withdrawals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE sand_private.withdrawals FROM PUBLIC, anon, authenticated;

-- What a profile may still withdraw: the winnings credited minus withdrawals
-- requested or sent (a rejected one gave its money back), and never more than
-- the balance. Top-ups are never withdrawable.
CREATE OR REPLACE FUNCTION sand_private.withdrawable(p_account uuid)
RETURNS bigint
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT GREATEST(0, LEAST(
    a.ton_balance,
    COALESCE((SELECT pg_catalog.sum(l.amount) FROM sand_private.ton_ledger AS l
              WHERE l.account_id = a.id AND l.entry_type = 'winnings'), 0)
    - COALESCE((SELECT pg_catalog.sum(w.amount_nanoton) FROM sand_private.withdrawals AS w
                WHERE w.account_id = a.id AND w.status IN ('requested', 'sent')), 0)
  ))::bigint
  FROM sand_private.accounts AS a
  WHERE a.id = p_account;
$$;

REVOKE ALL ON FUNCTION sand_private.withdrawable(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION sand_private.withdrawal_json(p_withdrawal sand_private.withdrawals)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'id', p_withdrawal.id,
    'amount_nanoton', p_withdrawal.amount_nanoton::text,
    'destination', p_withdrawal.destination,
    'status', p_withdrawal.status,
    'tx_hash', p_withdrawal.tx_hash,
    'created_at', p_withdrawal.created_at,
    'decided_at', p_withdrawal.decided_at
  );
$$;

REVOKE ALL ON FUNCTION sand_private.withdrawal_json(sand_private.withdrawals) FROM PUBLIC, anon, authenticated;

-- What the profile's «Вывод» shows: how much may be withdrawn, to which wallet,
-- and the newest 20 requests.
CREATE OR REPLACE FUNCTION sand_private.withdrawals_state(p_account uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'withdrawable_nanoton', sand_private.withdrawable(p_account)::text,
    'ton_balance', (SELECT a.ton_balance::text FROM sand_private.accounts AS a WHERE a.id = p_account),
    'wallet', (SELECT i.subject FROM sand_private.account_identities AS i
               WHERE i.account_id = p_account AND i.provider = 'ton'),
    'items', COALESCE((
      SELECT pg_catalog.jsonb_agg(sand_private.withdrawal_json(w) ORDER BY w.created_at DESC)
      FROM sand_private.withdrawals AS w
      WHERE w.id IN (SELECT n.id FROM sand_private.withdrawals AS n
                     WHERE n.account_id = p_account ORDER BY n.created_at DESC LIMIT 20)
    ), '[]'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION sand_private.withdrawals_state(uuid) FROM PUBLIC, anon, authenticated;

-- Worker, player JWT.
CREATE OR REPLACE FUNCTION public.get_withdrawals(p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  RETURN sand_private.withdrawals_state(sand_private.require_account(auth.uid()));
END;
$$;

-- Worker, player JWT: asks to withdraw p_amount_nanoton of winnings to the
-- profile's linked TON wallet. The amount leaves the balance now; the owner
-- sends it by hand. Idempotent by p_request_id. p_min_nanoton: the Worker's
-- WITHDRAW_MIN_NANOTON (0.1 TON by default).
CREATE OR REPLACE FUNCTION public.request_withdrawal(
  p_request_id uuid,
  p_amount_nanoton bigint,
  p_gateway_secret text,
  p_min_nanoton bigint DEFAULT 100000000
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid;
  v_existing sand_private.withdrawals%ROWTYPE;
  v_wallet text;
  v_linked_at timestamptz;
  v_withdrawable bigint;
  v_min bigint := GREATEST(COALESCE(p_min_nanoton, 100000000), 1);
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  v_account := sand_private.require_account(auth.uid());

  IF p_request_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Valid request_id required', HINT = 'INVALID_REQUEST_ID';
  END IF;

  -- One change of this account at a time: two requests never both pass the limit.
  PERFORM 1 FROM sand_private.accounts WHERE id = v_account FOR UPDATE;

  SELECT * INTO v_existing FROM sand_private.withdrawals WHERE id = p_request_id;
  IF FOUND THEN
    IF v_existing.account_id <> v_account THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'request_id already used', HINT = 'REQUEST_ID_REUSED';
    END IF;
    RETURN sand_private.withdrawals_state(v_account)
      || pg_catalog.jsonb_build_object('replayed', true, 'withdrawal', sand_private.withdrawal_json(v_existing));
  END IF;

  IF p_amount_nanoton IS NULL OR p_amount_nanoton < v_min OR p_amount_nanoton > 10000000000000 THEN
    RAISE SQLSTATE 'PT400' USING
      MESSAGE = 'Amount below the minimum',
      HINT = 'AMOUNT_TOO_SMALL',
      DETAIL = pg_catalog.jsonb_build_object('min_nanoton', v_min::text)::text;
  END IF;

  SELECT subject, linked_at INTO v_wallet, v_linked_at
  FROM sand_private.account_identities
  WHERE account_id = v_account AND provider = 'ton';
  IF v_wallet IS NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Link a TON wallet first', HINT = 'WALLET_REQUIRED';
  END IF;

  v_withdrawable := sand_private.withdrawable(v_account);
  IF p_amount_nanoton > v_withdrawable THEN
    RAISE SQLSTATE 'PT402' USING
      MESSAGE = 'Only winnings can be withdrawn',
      HINT = 'NOT_WITHDRAWABLE',
      DETAIL = pg_catalog.jsonb_build_object('withdrawable_nanoton', v_withdrawable::text)::text;
  END IF;

  INSERT INTO sand_private.withdrawals (id, account_id, amount_nanoton, destination, wallet_linked_at)
  VALUES (p_request_id, v_account, p_amount_nanoton, v_wallet, v_linked_at)
  RETURNING * INTO v_existing;

  PERFORM sand_private.ledger_debit(v_account, 'withdrawal', p_amount_nanoton, 'withdrawal:' || p_request_id::text);

  RETURN sand_private.withdrawals_state(v_account)
    || pg_catalog.jsonb_build_object('replayed', false, 'withdrawal', sand_private.withdrawal_json(v_existing));
END;
$$;

REVOKE ALL ON FUNCTION public.get_withdrawals(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.request_withdrawal(uuid, bigint, text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_withdrawals(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.request_withdrawal(uuid, bigint, text, bigint) TO authenticated;

-- ------------------------------------------------------------ owner tools
-- Worker only, without a player JWT (the Worker checks ADMIN_TOKEN first).
-- Granted to anon like the other Worker-only RPCs and refused without the
-- gateway secret; a player session (authenticated) cannot call them at all.

-- Withdrawal requests, newest first, and rounds whose payout waits for a person.
CREATE OR REPLACE FUNCTION public.admin_overview(p_gateway_secret text, p_limit integer DEFAULT 100)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  RETURN pg_catalog.jsonb_build_object(
    'withdrawals', COALESCE((
      SELECT pg_catalog.jsonb_agg(sand_private.withdrawal_json(w) || pg_catalog.jsonb_build_object(
          'nickname', a.nickname,
          'account_id', w.account_id,
          'wallet_linked_at', w.wallet_linked_at
        ) ORDER BY w.created_at DESC)
      FROM sand_private.withdrawals AS w
      JOIN sand_private.accounts AS a ON a.id = w.account_id
      WHERE w.id IN (SELECT n.id FROM sand_private.withdrawals AS n
                     ORDER BY n.created_at DESC LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500))
    ), '[]'::jsonb),
    'reviews', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'round_id', p.round_id,
          'winner_grain', p.winner_grain,
          'nickname', g.nickname,
          'pot_nanoton', p.pot_nanoton::text,
          'winnings_nanoton', p.winnings_nanoton::text,
          'commission_nanoton', p.commission_nanoton::text,
          'note', p.note,
          'created_at', p.created_at
        ) ORDER BY p.round_id DESC)
      FROM sand_private.round_payouts AS p
      LEFT JOIN public.grains AS g ON g.id = p.grain_id
      WHERE p.status = 'needs_review'
    ), '[]'::jsonb)
  );
END;
$$;

-- «Отправлено»: the owner sent the TON by hand (p_tx_hash optional).
CREATE OR REPLACE FUNCTION public.admin_mark_withdrawal_sent(
  p_withdrawal_id uuid,
  p_tx_hash text,
  p_gateway_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_withdrawal sand_private.withdrawals%ROWTYPE;
  v_hash text := NULLIF(pg_catalog.btrim(COALESCE(p_tx_hash, '')), '');
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  IF v_hash IS NOT NULL AND v_hash !~ '^[A-Za-z0-9+/=_-]{1,128}$' THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid transaction hash', HINT = 'INVALID_TX_HASH';
  END IF;

  SELECT * INTO v_withdrawal FROM sand_private.withdrawals WHERE id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'No such withdrawal', HINT = 'WITHDRAWAL_NOT_FOUND';
  END IF;
  IF v_withdrawal.status = 'sent' THEN
    RETURN sand_private.withdrawal_json(v_withdrawal) || pg_catalog.jsonb_build_object('changed', false);
  END IF;
  IF v_withdrawal.status <> 'requested' THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This withdrawal is already decided', HINT = 'WITHDRAWAL_DECIDED';
  END IF;

  UPDATE sand_private.withdrawals
  SET status = 'sent', tx_hash = v_hash, decided_at = pg_catalog.clock_timestamp()
  WHERE id = p_withdrawal_id
  RETURNING * INTO v_withdrawal;
  RETURN sand_private.withdrawal_json(v_withdrawal) || pg_catalog.jsonb_build_object('changed', true);
END;
$$;

-- «Отклонить»: the TON goes back to the player's balance (once).
CREATE OR REPLACE FUNCTION public.admin_reject_withdrawal(p_withdrawal_id uuid, p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_withdrawal sand_private.withdrawals%ROWTYPE;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  SELECT * INTO v_withdrawal FROM sand_private.withdrawals WHERE id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'No such withdrawal', HINT = 'WITHDRAWAL_NOT_FOUND';
  END IF;
  IF v_withdrawal.status = 'rejected' THEN
    RETURN sand_private.withdrawal_json(v_withdrawal) || pg_catalog.jsonb_build_object('changed', false);
  END IF;
  IF v_withdrawal.status <> 'requested' THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This withdrawal is already decided', HINT = 'WITHDRAWAL_DECIDED';
  END IF;

  UPDATE sand_private.withdrawals
  SET status = 'rejected', decided_at = pg_catalog.clock_timestamp()
  WHERE id = p_withdrawal_id
  RETURNING * INTO v_withdrawal;
  PERFORM sand_private.ledger_credit(v_withdrawal.account_id, 'withdrawal_return', v_withdrawal.amount_nanoton,
    'withdrawal:' || p_withdrawal_id::text);
  RETURN sand_private.withdrawal_json(v_withdrawal) || pg_catalog.jsonb_build_object('changed', true);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_overview(text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_mark_withdrawal_sent(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_reject_withdrawal(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_overview(text, integer) TO anon;
GRANT EXECUTE ON FUNCTION public.admin_mark_withdrawal_sent(uuid, text, text) TO anon;
GRANT EXECUTE ON FUNCTION public.admin_reject_withdrawal(uuid, text) TO anon;

COMMIT;

-- Verification after applying (tests/db/payout.test.mjs runs these on a throwaway Postgres):
-- 1. SELECT commission_percent FROM sand_private.settings;                      -- 10
-- 2. After a round tips: SELECT * FROM sand_private.round_payouts ORDER BY round_id DESC LIMIT 1;
--    status 'paid', winnings + commission = pot, and one ledger row 'winnings' / 'round:<id>'.
-- 3. The books: no rows from
--    SELECT p.round_id FROM sand_private.round_payouts p LEFT JOIN sand_private.ton_ledger l
--      ON l.entry_type = 'winnings' AND l.reference = 'round:' || p.round_id
--    WHERE (p.status = 'paid') <> (l.id IS NOT NULL) OR (l.id IS NOT NULL AND l.amount <> p.winnings_nanoton);
-- 4. Review queue: SELECT * FROM sand_private.round_payouts WHERE status = 'needs_review';
-- 5. Withdrawals waiting: SELECT * FROM sand_private.withdrawals WHERE status = 'requested';
