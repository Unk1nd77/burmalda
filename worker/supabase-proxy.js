// The page talks to Supabase through this site: /sb/<rest|auth|realtime>/v1/... is
// forwarded to SUPABASE_URL as is. A player whose DNS or provider cannot reach
// *.supabase.co (owner, 16.10: an operator's DNS failed the whole .co zone) still
// plays, because he only needs this site. The upstream host is fixed (no open
// proxy), only the three APIs the page uses pass, and nothing is added: the
// request carries the player's own publishable key and session, as before.
// Realtime is a WebSocket; fetch() hands the upgrade through.

const ALLOWED = /^\/(rest|auth|realtime)\/v1(\/|$)/;
// Hop-by-hop and Cloudflare's own headers stay here.
const DROP = ['host', 'cookie', 'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'x-forwarded-proto', 'x-real-ip'];

export function isSupabaseProxyPath(pathname) {
  return pathname.startsWith('/sb/');
}

export async function supabaseProxy(request, env) {
  const url = new URL(request.url);
  const rest = url.pathname.slice('/sb'.length);
  if (!ALLOWED.test(rest) || typeof env.SUPABASE_URL !== 'string' || !env.SUPABASE_URL.startsWith('https://')) {
    return new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'Not found' }), {
      status: 404, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  const upstream = new URL(rest + url.search, env.SUPABASE_URL);
  const headers = new Headers(request.headers);
  for (const name of DROP) headers.delete(name);

  if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
    return fetch(upstream.toString(), { headers });
  }
  const response = await fetch(upstream.toString(), {
    method: request.method,
    headers,
    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
    redirect: 'manual',
  });
  const out = new Headers(response.headers);
  out.delete('set-cookie');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: out });
}
