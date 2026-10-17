-- Money that cannot be got wrong by hand (owner, 17.10: «чтобы игрок при
-- пополнении указывал только сумму и ничего не мог напутать»). Apply after 024,
-- TOGETHER with the Worker and site of the same release (docs/account-setup.md).
--
-- 1. Top-ups go only through a connected wallet (TON Connect, site/profile.js):
--    nothing changes here for them; the comment still names the payment.
-- 2. Fallback by sender: an incoming transfer whose comment names no payment,
--    sent from a TON wallet linked to a profile (account_identities 'ton',
--    raw '0:<hex>', normalised by the Worker with @ton/core), is credited to
--    that profile as 'topup_ton' (what arrived; at least the minimum; once per
--    transaction hash: ledger reference 'tx:<hash>', as every TON top-up).
-- 3. Withdrawals are confirmed by the blockchain: the scan reads the game
--    wallet's OUTGOING messages; one to the request's wallet, of at least the
--    requested amount, with the comment 'w:<withdrawal id>' marks it 'sent'
--    with its transaction hash. admin_mark_withdrawal_sent is dropped.
-- 4. Unidentified incoming transfers (no payment, no linked sender, or below
--    the minimum) are never credited by hand: /admin lists them with one
--    action, a refund link (comment 'r:<transfer id>'); the scan sees that
--    outgoing refund and marks the transfer 'refunded'.
-- 5. The money journal cannot be edited: sand_private.ton_ledger takes no
--    UPDATE, DELETE or TRUNCATE at all, and no INSERT outside the game's
--    ledger functions; accounts.ton_balance and grain_balances.balance change
--    only inside them. BEFORE triggers read the call stack (PG_CONTEXT) and
--    refuse (42501) any such change not made by the game's money functions,
--    so a hand UPDATE in the SQL editor fails. No custom settings are used
--    (Supabase's postgres role is not a superuser).
--    NOTE for later migrations: a new function that moves money must be added
--    to the lists in sand_private.money_call_ok / the guards (part 5).
--    The pre-launch wipe (supabase/maintenance/wipe_test_money.sql) switches
--    the guard triggers off inside its own transaction, explicitly.

BEGIN;

-- ------------------------------------------------- incoming transfers (2, 4)

ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS id bigint GENERATED ALWAYS AS IDENTITY;
ALTER TABLE sand_private.ton_transfers DROP CONSTRAINT IF EXISTS ton_transfers_id_key;
ALTER TABLE sand_private.ton_transfers ADD CONSTRAINT ton_transfers_id_key UNIQUE (id);
-- Who sent it (raw 0:<hex>; NULL for transfers seen before 025) and its comment.
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS sender text
  CONSTRAINT ton_transfers_sender_check CHECK (sender IS NULL OR sender ~ '^-?[0-9]+:[0-9a-f]{64}$');
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS comment text
  CONSTRAINT ton_transfers_comment_check CHECK (comment IS NULL OR pg_catalog.char_length(comment) <= 120);
-- The profile it was credited to (by payment or by sender).
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS account_id uuid REFERENCES sand_private.accounts(id);
-- The outgoing transaction that sent it back.
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS refund_tx_hash text
  CONSTRAINT ton_transfers_refund_check CHECK (refund_tx_hash IS NULL OR pg_catalog.char_length(refund_tx_hash) BETWEEN 1 AND 128);
ALTER TABLE sand_private.ton_transfers ADD COLUMN IF NOT EXISTS refunded_at timestamptz;

ALTER TABLE sand_private.ton_transfers DROP CONSTRAINT IF EXISTS ton_transfers_status_check;
ALTER TABLE sand_private.ton_transfers ADD CONSTRAINT ton_transfers_status_check
  CHECK (status IN ('seen', 'credited', 'unmatched', 'ignored', 'failed', 'refunded'));
ALTER TABLE sand_private.ton_transfers DROP CONSTRAINT IF EXISTS ton_transfers_refunded_check;
ALTER TABLE sand_private.ton_transfers ADD CONSTRAINT ton_transfers_refunded_check
  CHECK ((status = 'refunded') = (refund_tx_hash IS NOT NULL AND refunded_at IS NOT NULL));

CREATE INDEX IF NOT EXISTS ton_transfers_unidentified_idx ON sand_private.ton_transfers (seen_at DESC)
  WHERE status IN ('unmatched', 'ignored', 'failed');

-- --------------------------------------- the scan: incoming and outgoing (2–4)

DROP FUNCTION IF EXISTS public.confirm_ton_transfers(jsonb, jsonb, text, bigint);

-- Worker (cron), without a player JWT.
-- p_transfers: incoming, [{"tx_hash", "lt", "value", "sender": "0:<hex>"|null,
--   "comment": text|null, "payment_id": uuid|null (the comment, when it is one)}].
-- p_outgoing: outgoing messages with the game's comments,
--   [{"kind": "w"|"r", "ref": withdrawal id | transfer id, "tx_hash", "lt",
--     "destination": "0:<hex>", "value"}].
-- p_scan_state: the scan position to save with all of it (NULL keeps it).
-- p_min_nanoton: the Worker's TOPUP_MIN_NANOTON.
CREATE OR REPLACE FUNCTION public.confirm_ton_transfers(
  p_transfers jsonb,
  p_scan_state jsonb,
  p_gateway_secret text,
  p_min_nanoton bigint DEFAULT 500000000,
  p_outgoing jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_transfer record;
  v_out record;
  v_payment sand_private.payments%ROWTYPE;
  v_withdrawal sand_private.withdrawals%ROWTYPE;
  v_refund sand_private.ton_transfers%ROWTYPE;
  v_found boolean;
  v_sender_account uuid;
  v_account uuid;
  v_status text;
  v_note text;
  v_applied integer := 0;
  v_by_sender integer := 0;
  v_failed integer := 0;
  v_sent integer := 0;
  v_refunded integer := 0;
  v_unsettled jsonb := '[]'::jsonb;
  v_grains integer;
  v_min bigint := GREATEST(COALESCE(p_min_nanoton, 500000000), 1);
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);

  -- ---- incoming
  FOR v_transfer IN
    SELECT t.payment_id, t.tx_hash, t.value, t.lt,
           CASE WHEN t.sender ~ '^-?[0-9]+:[0-9a-f]{64}$' THEN t.sender END AS sender,
           NULLIF(pg_catalog.left(t.comment, 120), '') AS comment
    FROM pg_catalog.jsonb_to_recordset(COALESCE(p_transfers, '[]'::jsonb))
      AS t(payment_id uuid, tx_hash text, value numeric, lt numeric, sender text, comment text)
    WHERE t.tx_hash IS NOT NULL AND t.value IS NOT NULL
      AND pg_catalog.char_length(t.tx_hash) BETWEEN 1 AND 128
    -- Oldest first: the order the money actually arrived in.
    ORDER BY t.lt ASC NULLS LAST, t.tx_hash
  LOOP
    -- Each transaction is looked at once, ever.
    INSERT INTO sand_private.ton_transfers (tx_hash, lt, payment_id, value, status, sender, comment)
    VALUES (v_transfer.tx_hash, v_transfer.lt, v_transfer.payment_id, pg_catalog.trunc(v_transfer.value), 'seen',
            v_transfer.sender, v_transfer.comment)
    ON CONFLICT (tx_hash) DO NOTHING;
    CONTINUE WHEN NOT FOUND;

    v_note := NULL;
    v_account := NULL;
    BEGIN
      v_found := false;
      IF v_transfer.payment_id IS NOT NULL THEN
        SELECT * INTO v_payment
        FROM sand_private.payments
        WHERE id = v_transfer.payment_id AND provider = 'ton'
        FOR UPDATE;
        v_found := FOUND;
      END IF;

      IF v_transfer.value <= 0 OR v_transfer.value > 9000000000000000000
         OR v_transfer.value <> pg_catalog.trunc(v_transfer.value) THEN
        v_status := 'ignored';
        v_note := 'invalid value';
      ELSIF v_found AND v_payment.kind = 'topup' AND v_transfer.value < v_min THEN
        -- Below the minimum top-up: not credited; /admin offers a refund (018 L1).
        v_status := 'ignored';
        v_note := 'below minimum ' || v_min::text;
      ELSIF v_found AND v_payment.kind = 'topup' THEN
        -- What arrived is what the balance gets; every transfer counts once.
        PERFORM sand_private.ledger_credit(v_payment.account_id, 'topup_ton', v_transfer.value::bigint, 'tx:' || v_transfer.tx_hash);
        UPDATE sand_private.payments
        SET status = 'paid',
            provider_ref = COALESCE(provider_ref, v_transfer.tx_hash),
            received = COALESCE(received, 0) + v_transfer.value,
            ton_credited = COALESCE(ton_credited, 0) + v_transfer.value::bigint,
            paid_at = COALESCE(paid_at, pg_catalog.clock_timestamp())
        WHERE id = v_payment.id;
        v_status := 'credited';
        v_account := v_payment.account_id;
      ELSIF v_found AND v_payment.account_id IS NULL THEN
        -- An old direct purchase with no profile to give the grains to (018 L6).
        v_status := 'ignored';
        v_note := 'grains payment without a profile';
      ELSIF v_found AND v_payment.status = 'created' THEN
        -- Old direct purchase (009/010 rule): grains in proportion to what arrived.
        v_grains := LEAST(pg_catalog.floor(v_transfer.value * v_payment.grains / v_payment.amount), 1000000)::integer;
        UPDATE sand_private.payments
        SET status = 'paid',
            provider_ref = v_transfer.tx_hash,
            received = v_transfer.value,
            grains_credited = v_grains,
            paid_at = pg_catalog.clock_timestamp()
        WHERE id = v_payment.id;
        PERFORM sand_private.credit_grains(v_payment.account_id, v_grains);
        v_status := 'credited';
        v_account := v_payment.account_id;
      ELSIF v_found THEN
        v_status := 'ignored';
        v_note := 'second transfer for an old grains payment';
      ELSE
        -- No payment named: the sender's linked wallet decides (part 2).
        v_sender_account := NULL;
        IF v_transfer.sender IS NOT NULL THEN
          SELECT account_id INTO v_sender_account
          FROM sand_private.account_identities
          WHERE provider = 'ton' AND subject = v_transfer.sender;
        END IF;
        IF v_sender_account IS NULL THEN
          v_status := 'unmatched';
        ELSIF v_transfer.value < v_min THEN
          v_status := 'ignored';
          v_note := 'below minimum ' || v_min::text;
        ELSE
          PERFORM sand_private.ledger_credit(v_sender_account, 'topup_ton', v_transfer.value::bigint, 'tx:' || v_transfer.tx_hash);
          v_status := 'credited';
          v_note := 'by sender wallet';
          v_account := v_sender_account;
          v_by_sender := v_by_sender + 1;
        END IF;
      END IF;

      UPDATE sand_private.ton_transfers
      SET status = v_status, note = v_note, account_id = v_account
      WHERE tx_hash = v_transfer.tx_hash;
      IF v_status = 'credited' THEN
        v_applied := v_applied + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- Kept (and offered for a refund in /admin); the rest of the batch goes on.
      UPDATE sand_private.ton_transfers
      SET status = 'failed', note = pg_catalog.left(SQLSTATE || ': ' || SQLERRM, 500)
      WHERE tx_hash = v_transfer.tx_hash;
      v_failed := v_failed + 1;
    END;
  END LOOP;

  -- ---- outgoing: withdrawals sent (part 3) and refunds (part 4)
  FOR v_out IN
    SELECT o.kind, o.ref, o.tx_hash, o.destination, o.value
    FROM pg_catalog.jsonb_to_recordset(COALESCE(p_outgoing, '[]'::jsonb))
      AS o(kind text, ref text, tx_hash text, destination text, value numeric, lt numeric)
    WHERE o.tx_hash IS NOT NULL AND pg_catalog.char_length(o.tx_hash) BETWEEN 1 AND 128
    ORDER BY o.lt ASC NULLS LAST, o.tx_hash
  LOOP
    BEGIN
      v_note := NULL;
      IF v_out.kind = 'w' AND v_out.ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT * INTO v_withdrawal FROM sand_private.withdrawals WHERE id = v_out.ref::uuid FOR UPDATE;
        IF NOT FOUND THEN
          v_note := 'no such withdrawal';
        ELSIF v_withdrawal.status = 'sent' AND v_withdrawal.tx_hash = v_out.tx_hash THEN
          NULL; -- seen before: already settled by this very transaction
        ELSIF v_withdrawal.status <> 'requested' THEN
          v_note := 'withdrawal is already ' || v_withdrawal.status || ' — paid twice?';
        ELSIF v_out.destination IS DISTINCT FROM v_withdrawal.destination THEN
          v_note := 'sent to another wallet';
        ELSIF v_out.value IS NULL OR v_out.value < v_withdrawal.amount_nanoton THEN
          v_note := 'sent less than requested';
        ELSE
          UPDATE sand_private.withdrawals
          SET status = 'sent', tx_hash = v_out.tx_hash, decided_at = pg_catalog.clock_timestamp()
          WHERE id = v_withdrawal.id;
          v_sent := v_sent + 1;
        END IF;
      ELSIF v_out.kind = 'r' AND v_out.ref ~ '^[0-9]{1,18}$' THEN
        SELECT * INTO v_refund FROM sand_private.ton_transfers WHERE id = v_out.ref::bigint FOR UPDATE;
        IF NOT FOUND THEN
          v_note := 'no such transfer';
        ELSIF v_refund.status = 'refunded' AND v_refund.refund_tx_hash = v_out.tx_hash THEN
          NULL; -- seen before
        ELSIF v_refund.status NOT IN ('unmatched', 'ignored', 'failed') THEN
          v_note := 'transfer is ' || v_refund.status || ' — refunded twice or after a credit?';
        ELSIF v_out.destination IS DISTINCT FROM v_refund.sender THEN
          v_note := 'refund sent to another wallet';
        ELSIF v_out.value IS NULL OR v_out.value < v_refund.value THEN
          v_note := 'refund smaller than the transfer';
        ELSE
          UPDATE sand_private.ton_transfers
          SET status = 'refunded', refund_tx_hash = v_out.tx_hash, refunded_at = pg_catalog.clock_timestamp()
          WHERE tx_hash = v_refund.tx_hash;
          v_refunded := v_refunded + 1;
        END IF;
      ELSE
        v_note := 'unknown comment';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_note := pg_catalog.left('error ' || SQLSTATE || ': ' || SQLERRM, 300);
    END;
    IF v_note IS NOT NULL THEN
      -- For the Worker's log: an outgoing transfer of the game that settled nothing.
      v_unsettled := v_unsettled || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'kind', v_out.kind, 'ref', pg_catalog.left(v_out.ref, 64), 'tx_hash', v_out.tx_hash, 'note', v_note));
    END IF;
  END LOOP;

  IF p_scan_state IS NOT NULL AND pg_catalog.jsonb_typeof(p_scan_state) = 'object' THEN
    INSERT INTO sand_private.ton_scan_state (id, state) VALUES (1, p_scan_state)
    ON CONFLICT (id) DO UPDATE
      SET state = EXCLUDED.state,
          updated_at = pg_catalog.clock_timestamp();
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'applied', v_applied, 'by_sender', v_by_sender, 'failed', v_failed,
    'withdrawals_sent', v_sent, 'refunded', v_refunded, 'unsettled', v_unsettled);
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_ton_transfers(jsonb, jsonb, text, bigint, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_ton_transfers(jsonb, jsonb, text, bigint, jsonb) TO anon;

-- --------------------------------------------------------- owner tools (3, 4)

-- No «Отправлено» button any more: only the blockchain marks a withdrawal sent.
DROP FUNCTION IF EXISTS public.admin_mark_withdrawal_sent(uuid, text, text);

-- As in 019, plus the unidentified incoming transfers (to refund, never to credit).
-- Transfers under 0.01 TON (dust, spam) are only counted: a refund costs more.
CREATE OR REPLACE FUNCTION public.admin_overview(p_gateway_secret text, p_limit integer DEFAULT 100)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c_dust CONSTANT numeric := 10000000;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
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
      WHERE w.id IN (SELECT n.id FROM sand_private.withdrawals AS n ORDER BY n.created_at DESC LIMIT v_limit)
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
    ), '[]'::jsonb),
    'unidentified', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'id', t.id::text,
          'tx_hash', t.tx_hash,
          'sender', t.sender,
          'value_nanoton', t.value::text,
          'comment', t.comment,
          'status', t.status,
          'note', t.note,
          'seen_at', t.seen_at
        ) ORDER BY t.seen_at DESC, t.id DESC)
      FROM (SELECT * FROM sand_private.ton_transfers AS u
            WHERE u.status IN ('unmatched', 'ignored', 'failed') AND u.value >= c_dust
            ORDER BY u.seen_at DESC, u.id DESC LIMIT v_limit) AS t
    ), '[]'::jsonb),
    'dust', (SELECT pg_catalog.count(*) FROM sand_private.ton_transfers AS d
             WHERE d.status IN ('unmatched', 'ignored', 'failed') AND d.value < c_dust)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_overview(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_overview(text, integer) TO anon;

-- ------------------------------------------------- the journal is final (5)
--
-- How a trigger knows the write comes from the game: it reads the call stack
-- (GET DIAGNOSTICS … PG_CONTEXT). Every function frame on it must be one of the
-- game's money functions listed below, and one of them must be a writer. A hand
-- UPDATE in the SQL editor has no such frame; a DO block or a function of one's
-- own adds a frame that is not on the list. Both are refused with 42501. No
-- settings (GUCs) are involved: Supabase's postgres role may not set them on
-- functions. Frames are printed schema-qualified because the guards run with
-- search_path = ''.

-- 011's credit_grains is LANGUAGE sql, whose frame carries no schema; same body in PL/pgSQL.
CREATE OR REPLACE FUNCTION sand_private.credit_grains(p_account uuid, p_grains integer)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
BEGIN
  INSERT INTO sand_private.grain_balances (account_id, balance)
  SELECT p_account, p_grains
  WHERE p_account IS NOT NULL AND p_grains > 0
  ON CONFLICT (account_id) DO UPDATE
    SET balance = sand_private.grain_balances.balance + EXCLUDED.balance,
        updated_at = pg_catalog.clock_timestamp();
END;
$$;

REVOKE ALL ON FUNCTION sand_private.credit_grains(uuid, integer) FROM PUBLIC, anon, authenticated;

-- True when the stack p_context (PG_CONTEXT) is made only of the game's money
-- functions (and the guards) and holds at least one of p_writers.
-- Keep these lists in step when a new function starts moving money.
CREATE OR REPLACE FUNCTION sand_private.money_call_ok(p_context text, p_writers text[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  WITH frames AS (
    -- One line per frame: "PL/pgSQL function <schema>.<name>(<args>) line N at …",
    -- "SQL function "<name>" statement N", "PL/… function …". Other lines are
    -- the text of SQL statements.
    SELECT pg_catalog.substring(line, '^\S+ function "?([^ ("]+)') AS name
    FROM pg_catalog.regexp_split_to_table(COALESCE(p_context, ''), E'\n') AS line
    WHERE line ~ '^\S+ function '
  )
  SELECT COALESCE(pg_catalog.bool_and(name = ANY (ARRAY[
           'sand_private.ton_ledger_guard', 'sand_private.ton_balance_guard', 'sand_private.grain_balance_guard',
           'sand_private.ledger_credit', 'sand_private.ledger_debit', 'sand_private.credit_grains',
           'sand_private.settle_round', 'sand_private.pay_round_manually',
           'public.buy_grains', 'public.throw_grain', 'public.bot_throw',
           'public.confirm_ton_transfers', 'public.confirm_stars_payment', 'public.confirm_payment',
           'public.grant_test_coins', 'public.request_withdrawal', 'public.admin_reject_withdrawal'
         ])), false)
     AND COALESCE(pg_catalog.bool_or(name = ANY (p_writers)), false)
  FROM frames;
$$;

REVOKE ALL ON FUNCTION sand_private.money_call_ok(text, text[]) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION sand_private.ton_ledger_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_context text;
BEGIN
  IF TG_OP = 'INSERT' AND TG_TABLE_NAME = 'ton_ledger' THEN
    GET DIAGNOSTICS v_context = PG_CONTEXT;
    IF sand_private.money_call_ok(v_context, ARRAY[
         'sand_private.ledger_credit', 'sand_private.ledger_debit', 'public.buy_grains', 'public.bot_throw']) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'ton_ledger: entries are written only by the game''s ledger functions'
      USING ERRCODE = '42501';
  END IF;
  -- UPDATE, DELETE, TRUNCATE: never, ledger functions included (the journal
  -- is append-only; grain_balances uses this for TRUNCATE only).
  RAISE EXCEPTION '%.%: % is not allowed, the money journal is final', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION sand_private.ton_ledger_guard() FROM PUBLIC, anon, authenticated;

-- 011's ton_ledger_append_only (UPDATE OR DELETE) is replaced by these.
DROP TRIGGER IF EXISTS ton_ledger_append_only ON sand_private.ton_ledger;
DROP TRIGGER IF EXISTS ton_ledger_guard_rows ON sand_private.ton_ledger;
DROP TRIGGER IF EXISTS ton_ledger_guard_truncate ON sand_private.ton_ledger;
CREATE TRIGGER ton_ledger_guard_rows
  BEFORE INSERT OR UPDATE OR DELETE ON sand_private.ton_ledger
  FOR EACH ROW EXECUTE FUNCTION sand_private.ton_ledger_guard();
CREATE TRIGGER ton_ledger_guard_truncate
  BEFORE TRUNCATE ON sand_private.ton_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION sand_private.ton_ledger_guard();

-- TON balance: changed (or born non-zero, or removed non-zero) only by a ledger function.
CREATE OR REPLACE FUNCTION sand_private.ton_balance_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_context text;
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.ton_balance <> 0)
     OR (TG_OP = 'UPDATE' AND (NEW.ton_balance IS DISTINCT FROM OLD.ton_balance OR NEW.id IS DISTINCT FROM OLD.id))
     OR (TG_OP = 'DELETE' AND OLD.ton_balance <> 0) THEN
    GET DIAGNOSTICS v_context = PG_CONTEXT;
    IF NOT sand_private.money_call_ok(v_context, ARRAY[
         'sand_private.ledger_credit', 'sand_private.ledger_debit', 'public.buy_grains', 'public.bot_throw']) THEN
      RAISE EXCEPTION 'accounts.ton_balance changes only through the ledger (sand_private.ledger_credit / ledger_debit)'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.ton_balance_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS accounts_ton_balance_guard ON sand_private.accounts;
CREATE TRIGGER accounts_ton_balance_guard
  BEFORE INSERT OR UPDATE OR DELETE ON sand_private.accounts
  FOR EACH ROW EXECUTE FUNCTION sand_private.ton_balance_guard();

-- Grain balance: the same rule (bought, thrown, credited by the game only).
CREATE OR REPLACE FUNCTION sand_private.grain_balance_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_context text;
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.balance <> 0)
     OR (TG_OP = 'UPDATE' AND (NEW.balance IS DISTINCT FROM OLD.balance OR NEW.account_id IS DISTINCT FROM OLD.account_id))
     OR (TG_OP = 'DELETE' AND OLD.balance <> 0) THEN
    GET DIAGNOSTICS v_context = PG_CONTEXT;
    IF NOT sand_private.money_call_ok(v_context, ARRAY[
         'sand_private.credit_grains', 'public.throw_grain', 'public.bot_throw']) THEN
      RAISE EXCEPTION 'grain_balances changes only through the game (buy, throw)'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION sand_private.grain_balance_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS grain_balances_guard ON sand_private.grain_balances;
CREATE TRIGGER grain_balances_guard
  BEFORE INSERT OR UPDATE OR DELETE ON sand_private.grain_balances
  FOR EACH ROW EXECUTE FUNCTION sand_private.grain_balance_guard();
DROP TRIGGER IF EXISTS grain_balances_guard_truncate ON sand_private.grain_balances;
CREATE TRIGGER grain_balances_guard_truncate
  BEFORE TRUNCATE ON sand_private.grain_balances
  FOR EACH STATEMENT EXECUTE FUNCTION sand_private.ton_ledger_guard();

COMMIT;

-- Verification after applying:
-- 1. A hand edit is refused (42501), e.g.
--    UPDATE sand_private.accounts SET ton_balance = ton_balance + 1 WHERE id = '<profile>';
--    DELETE FROM sand_private.ton_ledger WHERE id = <id>;
-- 2. The books still balance: no rows from
--    SELECT a.id FROM sand_private.accounts a LEFT JOIN sand_private.ton_ledger l ON l.account_id = a.id
--    GROUP BY a.id, a.ton_balance HAVING a.ton_balance <> COALESCE(sum(l.amount), 0);
-- 3. Credited by sender: SELECT * FROM sand_private.ton_transfers WHERE note = 'by sender wallet';
-- 4. Waiting for a refund: SELECT * FROM sand_private.ton_transfers WHERE status IN ('unmatched', 'ignored', 'failed');
