-- Realtime publication membership required by the browser Postgres Changes subscriptions.
-- The initial schema intentionally did not configure publication membership.
-- This migration is idempotent so it can safely document/repair the live requirement.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'rounds'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.rounds;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'grains'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.grains;
  END IF;
END
$$;
