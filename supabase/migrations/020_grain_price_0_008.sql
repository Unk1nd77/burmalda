-- Grain price 0.008 TON (15.10, the owner's decision).
--
-- One grain costs 8 000 000 nanoTON = 0.008 TON, and one Telegram Star tops up
-- the balance by the same 0.008 TON (the Worker's STAR_PRICE_NANOTON): 1 star =
-- 1 grain. A round's pot is 500 × 0.008 = 4 TON, the winner gets 90% = 3.6 TON.
--
-- As 018 set it up: buy_grains charges the price of the moment, and every NEW
-- round takes it (rounds.grain_price_nanoton DEFAULT sand_private.grain_price()).
-- The round open when this is applied keeps its own price to the end, the next
-- one is at 0.008 — with one exception: an open round with no grain in it yet
-- is moved to 0.008 too. Nobody has thrown into it, so nothing changes for
-- anyone, and its pot will not count grains bought at 0.008 as 0.01 each
-- (500 × 0.01 = 5 TON paid out of 4 TON taken in).
--
-- Nothing else changes in the database: create_topup takes any whole number of
-- stars from 1 (the Worker's smallest Stars pack, 10 stars, is the minimum), and
-- 0.008 TON per star is under the 0.1 TON typo limit. The 0.5 TON minimum is for
-- TON transfers only (confirm_ton_transfers), as before.
--
-- Apply after 019, together with the Worker release that sets
-- GRAIN_PRICE_NANOTON = STAR_PRICE_NANOTON = 8000000 (wrangler.jsonc).

BEGIN;

UPDATE sand_private.settings
SET grain_price_nanoton = 8000000,
    updated_at = pg_catalog.clock_timestamp()
WHERE id = 1;

-- An open round nobody has thrown into yet: the new price as well.
UPDATE public.rounds AS r
SET grain_price_nanoton = 8000000
WHERE r.status = 'open'
  AND r.grain_count = 0
  AND NOT EXISTS (SELECT 1 FROM public.grains AS g WHERE g.round_id = r.id);

DO $$
BEGIN
  IF (SELECT grain_price_nanoton FROM sand_private.settings WHERE id = 1) IS DISTINCT FROM 8000000 THEN
    RAISE EXCEPTION 'sand_private.settings has no price row (apply 018 first)';
  END IF;
END;
$$;

COMMIT;

-- Verification after applying:
-- 1. SELECT grain_price_nanoton FROM sand_private.settings;                       -- 8000000
-- 2. SELECT id, status, grain_count, grain_price_nanoton FROM public.rounds ORDER BY id DESC LIMIT 2;
--    an open round with grains keeps its price (10000000) to the end; an empty
--    one is already 8000000; every round after it is 8000000.
-- 3. Buying 10 grains costs 80000000 (0.08 TON).
