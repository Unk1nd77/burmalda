import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from './supabase-config.js';

let clientPromise;
export function getSupabaseClient() {
  if (!clientPromise) {
    clientPromise = (async () => {
      if (!SUPABASE_PUBLISHABLE_KEY.startsWith('sb_publishable_') ||
          SUPABASE_PUBLISHABLE_KEY.includes('...')) {
        throw new Error('Укажите publishable key в site/supabase-config.js.');
      }
      const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2.117.1');
      return createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
        global: { fetch: (url, options) => fetch(url, {
          ...options, signal: options?.signal ?? AbortSignal.timeout(15000),
        }) },
      });
    })().catch((error) => {
      clientPromise = undefined; // Allow retry after a failed SDK download/offline start.
      throw error;
    });
  }
  return clientPromise;
}
