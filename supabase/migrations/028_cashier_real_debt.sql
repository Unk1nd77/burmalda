-- The cashier's «Должны игрокам» counts REAL players only (owner, 22.10): test bots
-- (sand_private.test_bots) and test sign-in profiles (only 'test:*' identities) play
-- with money that never reached the game wallet, so they are never part of the debt.
-- Only public.admin_overview changes (read-only); apply after 027.

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_overview(p_gateway_secret text, p_limit integer DEFAULT 100)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c_dust_ton CONSTANT numeric := 10000000;
  c_dust_usdt CONSTANT numeric := 10000;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
BEGIN
  PERFORM sand_private.assert_worker_gateway(p_gateway_secret);
  RETURN pg_catalog.jsonb_build_object(
    'withdrawals', COALESCE((
      SELECT pg_catalog.jsonb_agg(sand_private.withdrawal_json(w) || pg_catalog.jsonb_build_object(
          'nickname', a.nickname,
          'account_id', w.account_id,
          'wallet_linked_at', w.wallet_linked_at,
          'usdt_micro', w.usdt_micro::text,
          'swap_sent_at', w.swap_sent_at,
          'swap_tx_hash', w.swap_tx_hash,
          'swapped_at', w.swapped_at,
          'pay_sent_at', w.pay_sent_at
        ) ORDER BY w.created_at DESC)
      FROM sand_private.withdrawals AS w
      JOIN sand_private.accounts AS a ON a.id = w.account_id
      WHERE w.id IN (SELECT n.id FROM sand_private.withdrawals AS n
                     ORDER BY (n.status = 'requested') DESC, n.created_at DESC LIMIT v_limit)
    ), '[]'::jsonb),
    'reviews', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'round_id', p.round_id,
          'winner_grain', p.winner_grain,
          'nickname', g.nickname,
          'currency', p.currency,
          'pot', p.pot::text,
          'winnings', p.winnings::text,
          'commission', p.commission::text,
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
          'currency', t.currency,
          'value', t.value::text,
          'comment', t.comment,
          'status', t.status,
          'note', t.note,
          'seen_at', t.seen_at,
          'refund_sent_at', t.refund_sent_at
        ) ORDER BY t.seen_at DESC, t.id DESC)
      FROM (SELECT * FROM sand_private.ton_transfers AS u
            WHERE u.status IN ('unmatched', 'ignored', 'failed')
              AND COALESCE(u.note, '') NOT LIKE 'swap %'
              AND u.value >= CASE WHEN u.currency = 'USDT' THEN c_dust_usdt ELSE c_dust_ton END
            ORDER BY u.seen_at DESC, u.id DESC LIMIT v_limit) AS t
    ), '[]'::jsonb),
    'dust', (SELECT pg_catalog.count(*) FROM sand_private.ton_transfers AS d
             WHERE d.status IN ('unmatched', 'ignored', 'failed')
               AND COALESCE(d.note, '') NOT LIKE 'swap %'
               AND d.value < CASE WHEN d.currency = 'USDT' THEN c_dust_usdt ELSE c_dust_ton END),
    -- What the game owes players, in nanoTON: balances + payouts/withdrawals not sent yet.
    'cash', pg_catalog.jsonb_build_object(
      'balances_nanoton', (SELECT COALESCE(pg_catalog.sum(a.ton_balance), 0)::text FROM sand_private.accounts AS a WHERE NOT EXISTS (SELECT 1 FROM sand_private.test_bots b WHERE b.account_id = a.id)
        AND EXISTS (SELECT 1 FROM sand_private.account_identities i WHERE i.account_id = a.id AND i.subject NOT LIKE 'test:%')),
      'pending_nanoton', (SELECT COALESCE(pg_catalog.sum(amount_to_send), 0)::text FROM sand_private.withdrawals
                          WHERE status = 'requested' AND currency = 'TON'
                            AND account_id NOT IN (SELECT account_id FROM sand_private.test_bots)
                            AND EXISTS (SELECT 1 FROM sand_private.account_identities i
                                        WHERE i.account_id = withdrawals.account_id AND i.subject NOT LIKE 'test:%')),
      'pending_usdt_micro', (SELECT COALESCE(pg_catalog.sum(amount_to_send), 0)::text FROM sand_private.withdrawals
                             WHERE status = 'requested' AND currency = 'USDT'),
      'usdt_balances_micro', (SELECT COALESCE(pg_catalog.sum(usdt_balance), 0)::text FROM sand_private.accounts),
      -- USDT of rounds whose payouts still wait for the swap.
      'usdt_to_swap_micro', (SELECT COALESCE(pg_catalog.sum(usdt_micro), 0)::text FROM sand_private.withdrawals
                             WHERE status = 'requested' AND swap_tx_hash IS NULL)
    ),
    'usdt_jetton_wallet', (SELECT s.usdt_jetton_wallet FROM sand_private.settings AS s WHERE s.id = 1),
    'ton_usd_rate', (SELECT pg_catalog.jsonb_build_object('rate', s.ton_usd_rate::text, 'at', s.ton_usd_rate_at,
                       'sources', s.ton_usd_rate_sources) FROM sand_private.settings AS s WHERE s.id = 1)
  );
END;
$$;


COMMIT;
