-- One player account (profile) with one TON balance.
--
-- An account is what a player signs in to. Sign-in methods (a TON wallet now;
-- Telegram and Google in 013) are identities that point at one account, and
-- every Supabase session that signed in is mapped to its account. Grains and
-- the TON balance belong to the account, so any method and any device that
-- reaches the same account sees the same balance.
--
-- The TON balance is kept in nanoTON. Every change to it goes through
-- sand_private.ton_ledger (append-only), so the balance of an account always
-- equals the sum of its ledger entries. Grains are bought from the balance in
-- one transaction (buy_grains), and a TON transfer to the game wallet now tops
-- the balance up instead of buying grains directly.
--
-- Supersedes the wallet-keyed tables of 010: they are renamed to *_010 and kept
-- as a frozen copy; nothing reads them after this migration.
--
-- Apply together with the Worker/site release that has /api/account/*.

BEGIN;

-- ---------------------------------------------------------------- tables

-- 2–20 characters, trimmed, no control characters and no markup characters.
-- The Worker applies a stricter, Unicode-aware rule to what players type; this
-- is the last line of defence. The page never renders a nickname as HTML.
CREATE OR REPLACE FUNCTION sand_private.nickname_ok(p_nickname text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_nickname IS NOT NULL
     AND pg_catalog.char_length(p_nickname) BETWEEN 2 AND 20
     AND p_nickname = pg_catalog.btrim(p_nickname)
     AND p_nickname !~ '[[:cntrl:]<>&"''`\\]';
$$;

REVOKE ALL ON FUNCTION sand_private.nickname_ok(text) FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS sand_private.accounts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  nickname text NOT NULL CONSTRAINT accounts_nickname_check CHECK (sand_private.nickname_ok(nickname)),
  ton_balance bigint NOT NULL DEFAULT 0 CONSTRAINT accounts_ton_balance_check CHECK (ton_balance >= 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

-- Sign-in methods. One identity of each kind per account.
CREATE TABLE IF NOT EXISTS sand_private.account_identities (
  provider text NOT NULL CHECK (provider IN ('ton', 'telegram', 'google')),
  -- ton: raw wallet address; telegram: user id; google: Google subject.
  subject text NOT NULL CHECK (pg_catalog.char_length(subject) BETWEEN 1 AND 128),
  account_id uuid NOT NULL REFERENCES sand_private.accounts(id) ON DELETE CASCADE,
  -- Display only (e.g. a Telegram @username). Never trusted for anything.
  label text CHECK (label IS NULL OR pg_catalog.char_length(label) <= 64),
  linked_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (provider, subject),
  CONSTRAINT account_identities_one_per_provider UNIQUE (account_id, provider)
);

-- Which account a Supabase session (auth user) is signed in to.
CREATE TABLE IF NOT EXISTS sand_private.account_sessions (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES sand_private.accounts(id) ON DELETE CASCADE,
  via text NOT NULL CHECK (via IN ('ton', 'telegram', 'google')),
  linked_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

CREATE INDEX IF NOT EXISTS account_sessions_account_idx ON sand_private.account_sessions (account_id);

-- Every change of a TON balance. amount is signed nanoTON; balance_after is
-- the account's balance right after the entry. (entry_type, reference) is the
-- idempotency key: a buy's request id, a payment id, later a round id.
CREATE TABLE IF NOT EXISTS sand_private.ton_ledger (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES sand_private.accounts(id),
  entry_type text NOT NULL CHECK (entry_type IN ('topup_ton', 'topup_stars', 'buy_grains', 'winnings', 'adjustment')),
  amount bigint NOT NULL CHECK (amount <> 0),
  balance_after bigint NOT NULL CHECK (balance_after >= 0),
  grains integer CHECK (grains IS NULL OR grains > 0),
  reference text NOT NULL CHECK (pg_catalog.char_length(reference) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT ton_ledger_reference_unique UNIQUE (entry_type, reference),
  -- Buying spends, top-ups and winnings add; only a manual adjustment may go either way.
  CONSTRAINT ton_ledger_sign CHECK (entry_type = 'adjustment' OR (entry_type = 'buy_grains') = (amount < 0)),
  CONSTRAINT ton_ledger_grains CHECK ((entry_type = 'buy_grains') = (grains IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS ton_ledger_account_idx ON sand_private.ton_ledger (account_id, id);

CREATE OR REPLACE FUNCTION sand_private.ton_ledger_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'ton_ledger is append-only'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS ton_ledger_append_only ON sand_private.ton_ledger;
CREATE TRIGGER ton_ledger_append_only
  BEFORE UPDATE OR DELETE ON sand_private.ton_ledger
  FOR EACH ROW EXECUTE FUNCTION sand_private.ton_ledger_append_only();

REVOKE ALL ON FUNCTION sand_private.ton_ledger_append_only() FROM PUBLIC, anon, authenticated;

-- Grains move from the wallet (010) to the account.
ALTER TABLE sand_private.grain_balances RENAME TO grain_balances_by_wallet_010;
ALTER INDEX sand_private.grain_balances_pkey RENAME TO grain_balances_by_wallet_010_pkey;
ALTER TABLE sand_private.player_wallets RENAME TO player_wallets_010;
COMMENT ON TABLE sand_private.grain_balances_by_wallet_010 IS 'Frozen copy from 010. Moved to grain_balances (by account) in 011; nothing reads it. Drop after checking.';
COMMENT ON TABLE sand_private.player_wallets_010 IS 'Frozen copy from 010. Moved to account_identities/account_sessions in 011; nothing reads it. Drop after checking.';

CREATE TABLE sand_private.grain_balances (
  account_id uuid PRIMARY KEY REFERENCES sand_private.accounts(id) ON DELETE CASCADE,
  balance integer NOT NULL CHECK (balance >= 0),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

-- Payments: a top-up adds TON to the balance; a 'grains' payment is the old
-- direct purchase, still settled if one is outstanding.
ALTER TABLE sand_private.payments ADD COLUMN IF NOT EXISTS account_id uuid REFERENCES sand_private.accounts(id);
ALTER TABLE sand_private.payments ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'grains';
ALTER TABLE sand_private.payments ADD COLUMN IF NOT EXISTS credit_nanoton bigint;
ALTER TABLE sand_private.payments ADD COLUMN IF NOT EXISTS ton_credited bigint;
ALTER TABLE sand_private.payments ALTER COLUMN grains DROP NOT NULL;
ALTER TABLE sand_private.payments DROP CONSTRAINT IF EXISTS payments_grains_check;
ALTER TABLE sand_private.payments ADD CONSTRAINT payments_kind_check CHECK (
  (kind = 'grains' AND grains > 0) OR (kind = 'topup' AND grains IS NULL AND account_id IS NOT NULL)
);
ALTER TABLE sand_private.payments ADD CONSTRAINT payments_credit_check CHECK (
  (credit_nanoton IS NULL OR credit_nanoton > 0) AND (ton_credited IS NULL OR ton_credited > 0)
);
CREATE INDEX IF NOT EXISTS payments_account_idx ON sand_private.payments (account_id, created_at DESC);

ALTER TABLE sand_private.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sand_private.account_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE sand_private.account_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sand_private.ton_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE sand_private.grain_balances ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE sand_private.accounts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE sand_private.account_identities FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE sand_private.account_sessions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE sand_private.ton_ledger FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE sand_private.grain_balances FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------- existing wallets move over

DO $$
DECLARE
  v_wallet text;
  v_account uuid;
BEGIN
  FOR v_wallet IN
    SELECT wallet FROM sand_private.player_wallets_010
    UNION
    SELECT wallet FROM sand_private.grain_balances_by_wallet_010
    UNION
    SELECT wallet FROM sand_private.payments WHERE wallet IS NOT NULL
  LOOP
    v_account := pg_catalog.gen_random_uuid();
    INSERT INTO sand_private.accounts (id, nickname)
    VALUES (v_account, 'Игрок-' || pg_catalog.upper(pg_catalog.substring(pg_catalog.replace(v_account::text, '-', ''), 1, 4)));
    INSERT INTO sand_private.account_identities (provider, subject, account_id)
    VALUES ('ton', v_wallet, v_account);
  END LOOP;
END;
$$;

INSERT INTO sand_private.account_sessions (user_id, account_id, via, linked_at)
SELECT w.user_id, i.account_id, 'ton', w.linked_at
FROM sand_private.player_wallets_010 AS w
JOIN sand_private.account_identities AS i ON i.provider = 'ton' AND i.subject = w.wallet;

INSERT INTO sand_private.grain_balances (account_id, balance)
SELECT i.account_id, b.balance
FROM sand_private.grain_balances_by_wallet_010 AS b
JOIN sand_private.account_identities AS i ON i.provider = 'ton' AND i.subject = b.wallet
WHERE b.balance > 0;

UPDATE sand_private.payments AS p
SET account_id = i.account_id
FROM sand_private.account_identities AS i
WHERE i.provider = 'ton' AND i.subject = p.wallet AND p.account_id IS NULL;

-- ------------------------------------------------------- private helpers

DROP FUNCTION IF EXISTS sand_private.credit_grains(text, integer);

CREATE OR REPLACE FUNCTION sand_private.credit_grains(p_account uuid, p_grains integer)
RETURNS void
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
  INSERT INTO sand_private.grain_balances (account_id, balance)
  SELECT p_account, p_grains
  WHERE p_account IS NOT NULL AND p_grains > 0
  ON CONFLICT (account_id) DO UPDATE
    SET balance = sand_private.grain_balances.balance + EXCLUDED.balance,
        updated_at = pg_catalog.clock_timestamp();
$$;

-- The account this session is signed in to, or NULL for a guest.
CREATE OR REPLACE FUNCTION sand_private.session_account(p_user uuid)
RETURNS uuid
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
  SELECT account_id FROM sand_private.account_sessions WHERE user_id = p_user;
$$;

CREATE OR REPLACE FUNCTION sand_private.require_account(p_user uuid)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  v_account uuid := sand_private.session_account(p_user);
BEGIN
  -- PostgREST answers SQLSTATE PTxyz with HTTP xyz; the Worker reads HINT as the error code.
  IF v_account IS NULL THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Sign-in required', HINT = 'SIGN_IN_REQUIRED';
  END IF;
  RETURN v_account;
END;
$$;

-- Adds p_amount nanoTON once per (p_type, p_reference). Returns the new
-- balance, or NULL when that reference was already credited.
CREATE OR REPLACE FUNCTION sand_private.ledger_credit(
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
  IF p_amount IS NULL OR p_amount <= 0 OR p_type = 'buy_grains' THEN
    RAISE EXCEPTION 'Invalid credit' USING ERRCODE = '22023';
  END IF;

  -- The row lock orders concurrent changes of one account and makes the
  -- replay check below see every committed entry.
  PERFORM 1 FROM sand_private.accounts WHERE id = p_account FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown account' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (SELECT 1 FROM sand_private.ton_ledger WHERE entry_type = p_type AND reference = p_reference) THEN
    RETURN NULL;
  END IF;

  UPDATE sand_private.accounts
  SET ton_balance = ton_balance + p_amount,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_account
  RETURNING ton_balance INTO v_balance;

  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, reference)
  VALUES (p_account, p_type, p_amount, v_balance, p_reference);

  RETURN v_balance;
END;
$$;

CREATE OR REPLACE FUNCTION sand_private.profile_json(p_account uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN a.id IS NULL THEN pg_catalog.jsonb_build_object('signed_in', false)
  ELSE pg_catalog.jsonb_build_object(
    'signed_in', true,
    'nickname', a.nickname,
    -- bigint as text: nanoTON amounts can exceed what a JS number holds exactly.
    'ton_balance', a.ton_balance::text,
    'grain_balance', COALESCE((SELECT g.balance FROM sand_private.grain_balances AS g WHERE g.account_id = a.id), 0),
    'identities', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('provider', i.provider, 'label', i.label) ORDER BY i.provider)
      FROM sand_private.account_identities AS i
      WHERE i.account_id = a.id
    ), '[]'::jsonb)
  ) END
  FROM (SELECT p_account AS wanted) AS w
  LEFT JOIN sand_private.accounts AS a ON a.id = w.wanted;
$$;

-- Signs the session in with an identity, or links the identity to the
-- session's profile (p_link). Signing in with an identity nobody has yet makes
-- a new profile. Returns {account_id, created, returning}.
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
  v_owner uuid;
  v_account uuid;
  v_created boolean := false;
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

  SELECT account_id INTO v_current FROM sand_private.account_sessions WHERE user_id = p_user;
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
      v_account := v_current;
    ELSIF p_link THEN
      IF v_current IS NULL THEN
        RAISE SQLSTATE 'PT403' USING MESSAGE = 'Sign-in required', HINT = 'SIGN_IN_REQUIRED';
      END IF;
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'Another sign-in of this kind is already linked', HINT = 'PROVIDER_ALREADY_LINKED';
    ELSE
      v_account := pg_catalog.gen_random_uuid();
      INSERT INTO sand_private.accounts (id, nickname)
      VALUES (v_account, CASE WHEN sand_private.nickname_ok(p_nickname) THEN p_nickname
        ELSE 'Игрок-' || pg_catalog.upper(pg_catalog.substring(pg_catalog.replace(v_account::text, '-', ''), 1, 4)) END);
      v_created := true;
    END IF;

    INSERT INTO sand_private.account_identities (provider, subject, account_id, label)
    VALUES (p_provider, p_subject, v_account, p_label);
  END IF;

  INSERT INTO sand_private.account_sessions (user_id, account_id, via)
  VALUES (p_user, v_account, p_provider)
  ON CONFLICT (user_id) DO UPDATE
    SET account_id = EXCLUDED.account_id,
        via = EXCLUDED.via,
        linked_at = pg_catalog.clock_timestamp();

  RETURN pg_catalog.jsonb_build_object(
    'account_id', v_account,
    'created', v_created,
    -- Back into a profile that existed before and that this session was not in.
    'returning', NOT v_created AND v_current IS DISTINCT FROM v_account
  );
END;
$$;

REVOKE ALL ON FUNCTION sand_private.credit_grains(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION sand_private.session_account(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION sand_private.require_account(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION sand_private.ledger_credit(uuid, text, bigint, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION sand_private.profile_json(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION sand_private.attach_identity(uuid, text, text, text, text, boolean) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------ public RPCs

-- Worker, player JWT: the profile of this session ({"signed_in": false} for a guest).
CREATE OR REPLACE FUNCTION public.get_profile(p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  RETURN sand_private.profile_json(sand_private.session_account(auth.uid()));
END;
$$;

-- Worker, player JWT: this session leaves its profile. The profile, its
-- balance and grains stay; signing in the same way brings them back.
CREATE OR REPLACE FUNCTION public.sign_out_profile(p_gateway_secret text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  DELETE FROM sand_private.account_sessions WHERE user_id = auth.uid();
  RETURN pg_catalog.jsonb_build_object('signed_in', false);
END;
$$;

-- Worker, player JWT, after it verified the wallet's ton_proof. Signs in with
-- the wallet (p_link = false) or links it to the current profile (true).
DROP FUNCTION IF EXISTS public.link_wallet(text, text);
DROP FUNCTION IF EXISTS public.unlink_wallet(text);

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
    || pg_catalog.jsonb_build_object('created', v_result -> 'created', 'returning', v_result -> 'returning');
END;
$$;

-- Worker, player JWT: buys p_grains with the TON balance, at the price the
-- Worker is configured with. Idempotent by p_request_id: a repeated request
-- returns the first result and is never charged twice.
CREATE OR REPLACE FUNCTION public.buy_grains(
  p_request_id uuid,
  p_grains integer,
  p_price_nanoton bigint,
  p_gateway_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid;
  v_balance bigint;
  v_cost bigint;
  v_entry sand_private.ton_ledger%ROWTYPE;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  v_account := sand_private.require_account(auth.uid());

  IF p_request_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Valid request_id required', HINT = 'INVALID_REQUEST_ID';
  END IF;
  IF p_grains IS NULL OR p_grains < 1 OR p_grains > 1000 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'grains must be from 1 to 1000', HINT = 'INVALID_GRAINS';
  END IF;
  IF p_price_nanoton IS NULL OR p_price_nanoton < 1 OR p_price_nanoton > 10000000000 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid grain price', HINT = 'INVALID_PRICE';
  END IF;

  -- One change of this account at a time; also orders the replay check.
  SELECT ton_balance INTO v_balance FROM sand_private.accounts WHERE id = v_account FOR UPDATE;

  SELECT * INTO v_entry
  FROM sand_private.ton_ledger
  WHERE entry_type = 'buy_grains' AND reference = p_request_id::text;

  IF FOUND THEN
    IF v_entry.account_id <> v_account THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'request_id already used', HINT = 'REQUEST_ID_REUSED';
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'replayed', true,
      'grains', v_entry.grains,
      'cost_nanoton', (-v_entry.amount)::text,
      'ton_balance', v_balance::text,
      'grain_balance', COALESCE((SELECT balance FROM sand_private.grain_balances WHERE account_id = v_account), 0)
    );
  END IF;

  v_cost := p_grains::bigint * p_price_nanoton;
  IF v_balance < v_cost THEN
    RAISE SQLSTATE 'PT402' USING
      MESSAGE = 'Not enough TON',
      HINT = 'INSUFFICIENT_TON',
      DETAIL = pg_catalog.jsonb_build_object('ton_balance', v_balance::text, 'cost_nanoton', v_cost::text)::text;
  END IF;

  UPDATE sand_private.accounts
  SET ton_balance = ton_balance - v_cost,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = v_account
    AND ton_balance >= v_cost
  RETURNING ton_balance INTO v_balance;

  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT402' USING MESSAGE = 'Not enough TON', HINT = 'INSUFFICIENT_TON';
  END IF;

  INSERT INTO sand_private.ton_ledger (account_id, entry_type, amount, balance_after, grains, reference)
  VALUES (v_account, 'buy_grains', -v_cost, v_balance, p_grains, p_request_id::text);

  PERFORM sand_private.credit_grains(v_account, p_grains);

  RETURN pg_catalog.jsonb_build_object(
    'replayed', false,
    'grains', p_grains,
    'cost_nanoton', v_cost::text,
    'ton_balance', v_balance::text,
    'grain_balance', (SELECT balance FROM sand_private.grain_balances WHERE account_id = v_account)
  );
END;
$$;

-- Worker, player JWT: records a top-up that is about to be paid.
--   ton:   p_amount = nanoTON asked for; the balance gets what actually arrives.
--   stars: p_amount = stars, p_credit_nanoton = TON credited at the rate of
--          the moment (allowed from migration 013).
CREATE OR REPLACE FUNCTION public.create_topup(
  p_payment_id uuid,
  p_provider text,
  p_amount numeric,
  p_credit_nanoton bigint,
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
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  v_account := sand_private.require_account(v_user);

  IF p_payment_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Missing payment ID', HINT = 'INVALID_PAYMENT_ID';
  END IF;

  -- Unpaid top-ups are cheap to create; keep a profile from piling them up.
  IF (SELECT pg_catalog.count(*) FROM sand_private.payments
      WHERE account_id = v_account AND status = 'created'
        AND created_at > pg_catalog.clock_timestamp() - interval '1 hour') >= 20 THEN
    RAISE SQLSTATE 'PT429' USING MESSAGE = 'Too many unpaid top-ups', HINT = 'TOO_MANY_PAYMENTS';
  END IF;

  IF p_provider = 'ton' THEN
    IF p_amount IS NULL OR p_amount < 1 OR p_amount > 10000000000000 OR p_amount <> pg_catalog.trunc(p_amount) THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid amount', HINT = 'INVALID_AMOUNT';
    END IF;
    INSERT INTO sand_private.payments (id, user_id, account_id, kind, provider, currency, amount)
    VALUES (p_payment_id, v_user, v_account, 'topup', 'ton', 'TON', p_amount);
  ELSIF p_provider = 'stars' THEN
    IF p_amount IS NULL OR p_amount < 1 OR p_amount > 100000 OR p_amount <> pg_catalog.trunc(p_amount)
       OR p_credit_nanoton IS NULL OR p_credit_nanoton < 1 OR p_credit_nanoton > 10000000000000 THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE = 'Invalid amount', HINT = 'INVALID_AMOUNT';
    END IF;
    INSERT INTO sand_private.payments (id, user_id, account_id, kind, provider, currency, amount, credit_nanoton)
    VALUES (p_payment_id, v_user, v_account, 'topup', 'stars', 'XTR', p_amount, p_credit_nanoton);
  ELSE
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Unknown provider', HINT = 'INVALID_PROVIDER';
  END IF;

  RETURN pg_catalog.jsonb_build_object('payment_id', p_payment_id, 'status', 'created');
END;
$$;

-- The old direct purchase of grains is replaced by create_topup + buy_grains.
DROP FUNCTION IF EXISTS public.create_payment(uuid, text, text, text, numeric, integer, text);

-- Same contract as in 010. A top-up credits what actually arrived to the
-- TON balance; an outstanding old 'grains' payment still credits grains.
CREATE OR REPLACE FUNCTION public.confirm_ton_transfers(
  p_transfers jsonb,
  p_gateway_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_transfer record;
  v_kind text;
  v_account uuid;
  v_grains integer;
  v_ton bigint;
  v_applied integer := 0;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  FOR v_transfer IN
    SELECT t.payment_id, t.tx_hash, t.value
    FROM pg_catalog.jsonb_to_recordset(p_transfers) AS t(payment_id uuid, tx_hash text, value numeric)
    WHERE t.payment_id IS NOT NULL AND t.tx_hash IS NOT NULL
      AND t.value > 0 AND t.value <= 9000000000000000000 AND t.value = pg_catalog.trunc(t.value)
  LOOP
    UPDATE sand_private.payments
    SET status = 'paid',
        provider_ref = v_transfer.tx_hash,
        received = v_transfer.value,
        grains_credited = CASE WHEN kind = 'grains' THEN pg_catalog.floor(v_transfer.value * grains / amount)::integer END,
        ton_credited = CASE WHEN kind = 'topup' THEN v_transfer.value::bigint END,
        paid_at = pg_catalog.clock_timestamp()
    WHERE id = v_transfer.payment_id
      AND provider = 'ton'
      AND status = 'created'
      AND NOT EXISTS (
        SELECT 1 FROM sand_private.payments AS used
        WHERE used.provider = 'ton' AND used.provider_ref = v_transfer.tx_hash
      )
    RETURNING kind, account_id, grains_credited, ton_credited INTO v_kind, v_account, v_grains, v_ton;

    IF FOUND THEN
      IF v_kind = 'topup' THEN
        PERFORM sand_private.ledger_credit(v_account, 'topup_ton', v_ton, 'payment:' || v_transfer.payment_id::text);
      ELSE
        PERFORM sand_private.credit_grains(v_account, v_grains);
      END IF;
      v_applied := v_applied + 1;
    END IF;
  END LOOP;

  RETURN pg_catalog.jsonb_build_object('applied', v_applied);
END;
$$;

-- Trybit postback for an outstanding old 'grains' invoice: grains go to the account.
CREATE OR REPLACE FUNCTION public.confirm_payment(
  p_invoice_id text,
  p_received numeric,
  p_test_mode boolean,
  p_gateway_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payment_id uuid;
  v_account uuid;
  v_grains integer;
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  UPDATE sand_private.payments
  SET status = 'paid',
      received = p_received,
      test_mode = COALESCE(p_test_mode, false),
      grains_credited = grains,
      paid_at = pg_catalog.clock_timestamp()
  WHERE provider = 'trybit'
    AND provider_ref = p_invoice_id
    AND status = 'created'
    AND kind = 'grains'
  RETURNING id, account_id, grains INTO v_payment_id, v_account, v_grains;

  IF v_payment_id IS NOT NULL THEN
    PERFORM sand_private.credit_grains(v_account, v_grains);
    RETURN pg_catalog.jsonb_build_object('found', true, 'payment_id', v_payment_id, 'replayed', false);
  END IF;

  SELECT id INTO v_payment_id
  FROM sand_private.payments
  WHERE provider = 'trybit' AND provider_ref = p_invoice_id;

  IF v_payment_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('found', false);
  END IF;
  RETURN pg_catalog.jsonb_build_object('found', true, 'payment_id', v_payment_id, 'replayed', true);
END;
$$;

-- Browser, directly (read-only, own data): balances for the header and for
-- the payment dialog's 5-second poll.
CREATE OR REPLACE FUNCTION public.get_my_balances()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE WHEN s.account_id IS NULL THEN
    pg_catalog.jsonb_build_object('signed_in', false, 'ton_balance', '0', 'grain_balance', 0)
  ELSE pg_catalog.jsonb_build_object(
    'signed_in', true,
    'ton_balance', (SELECT a.ton_balance::text FROM sand_private.accounts AS a WHERE a.id = s.account_id),
    'grain_balance', COALESCE((SELECT g.balance FROM sand_private.grain_balances AS g WHERE g.account_id = s.account_id), 0)
  ) END
  FROM (SELECT auth.uid() AS user_id) AS me
  LEFT JOIN sand_private.account_sessions AS s ON s.user_id = me.user_id;
$$;

CREATE OR REPLACE FUNCTION public.get_my_grain_balance()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT g.balance
     FROM sand_private.account_sessions AS s
     JOIN sand_private.grain_balances AS g ON g.account_id = s.account_id
     WHERE s.user_id = auth.uid()),
    0
  );
$$;

-- Same as 010, spending the grains of the session's account.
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
  ELSE
    SELECT balance INTO v_balance
    FROM sand_private.grain_balances
    WHERE account_id = v_account;
  END IF;

  RETURN sand_private.throw_grain_impl(p_request_id)
    || pg_catalog.jsonb_build_object('grain_balance', COALESCE(v_balance, 0));
END;
$$;

REVOKE ALL ON FUNCTION public.get_profile(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sign_out_profile(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.link_wallet(text, boolean, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.buy_grains(uuid, integer, bigint, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_topup(uuid, text, numeric, bigint, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirm_ton_transfers(jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirm_payment(text, numeric, boolean, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_my_balances() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_my_grain_balance() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.throw_grain(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_profile(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sign_out_profile(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.link_wallet(text, boolean, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.buy_grains(uuid, integer, bigint, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.create_topup(uuid, text, numeric, bigint, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_ton_transfers(jsonb, text) TO anon;
GRANT EXECUTE ON FUNCTION public.confirm_payment(text, numeric, boolean, text) TO anon;
GRANT EXECUTE ON FUNCTION public.get_my_balances() TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_my_grain_balance() TO authenticated;
GRANT EXECUTE ON FUNCTION public.throw_grain(uuid, text) TO authenticated;

COMMIT;

-- Verification after applying (tests/db/accounts.test.mjs runs these against a
-- throwaway local Postgres):
-- 1. Every RPC above with a wrong gateway secret -> 42501.
-- 2. anon/authenticated cannot SELECT any sand_private table.
-- 3. buy_grains twice with one request_id -> second is replayed, charged once.
-- 4. Two buys that together exceed the balance -> one succeeds, one gets 402.
-- 5. confirm_ton_transfers twice with one batch -> credited once.
-- 6. For every account: ton_balance = SUM(ton_ledger.amount).
--    SELECT a.id FROM sand_private.accounts a LEFT JOIN sand_private.ton_ledger l ON l.account_id = a.id
--    GROUP BY a.id, a.ton_balance HAVING a.ton_balance <> COALESCE(SUM(l.amount), 0);  -- no rows
