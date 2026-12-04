import { SUPABASE_BROWSER_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_STORAGE_KEY } from './supabase-config.js';

let clientPromise;
export function getSupabaseClient() {
  if (!clientPromise) {
    clientPromise = (async () => {
      if (!SUPABASE_PUBLISHABLE_KEY.startsWith('sb_publishable_') ||
          SUPABASE_PUBLISHABLE_KEY.includes('...')) {
        throw new Error('Укажите publishable key в site/supabase-config.js.');
      }
      // Vendored (scripts/vendor.mjs, exact version in package.json): no CDN at start-up.
      const { createClient } = await import('./vendor/supabase.js');
      return createClient(SUPABASE_BROWSER_URL, SUPABASE_PUBLISHABLE_KEY, {
        // PKCE + detectSessionInUrl: coming back from Google sign-in (profile.js)
        // exchanges the ?code= for the session before anything else runs.
        auth: {
          persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'pkce', storageKey: SUPABASE_STORAGE_KEY,
        },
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
