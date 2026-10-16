// Public browser configuration ONLY. Never put service_role / sb_secret_ keys here.
export const SUPABASE_URL = "https://owxsetpqaonywaiwsnrb.supabase.co";
export const SUPABASE_PUBLISHABLE_KEY =
  "sb_publishable_pByrXo7IF8Y1-UvgV7QJFw_Y0xWymNt";

// What the page actually uses: Supabase through this site (/sb/…, worker/supabase-proxy.js),
// so a player whose network cannot reach *.supabase.co still plays. Outside a browser
// (scripts, tests without a page) it is the direct address.
export const SUPABASE_BROWSER_URL = typeof location !== 'undefined' && /^https?:$/.test(location.protocol)
  ? `${location.origin}/sb` : SUPABASE_URL;
// The session's storage key stays the one the direct address used, so nobody is signed out.
export const SUPABASE_STORAGE_KEY = `sb-${new URL(SUPABASE_URL).hostname.split('.')[0]}-auth-token`;
