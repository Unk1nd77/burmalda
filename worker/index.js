const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  },
});

const secretFingerprint = async (secret) => {
  const bytes = new TextEncoder().encode(secret || '');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};

async function throwGrain(request, env) {
  if (request.method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, 405);

  const authorization = request.headers.get('authorization') || '';
  if (!/^Bearer\s+\S+$/i.test(authorization)) {
    return json({ code: 'AUTH_REQUIRED', message: 'Authorization required' }, 401);
  }

  let body;
  try { body = await request.json(); }
  catch { return json({ code: 'INVALID_JSON', message: 'Invalid JSON body' }, 400); }

  const requestId = body?.request_id;
  if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) {
    return json({ code: 'INVALID_REQUEST_ID', message: 'Valid request_id required' }, 400);
  }

  if (typeof env.SAND_WORKER_SECRET !== 'string' || env.SAND_WORKER_SECRET.length < 32) {
    return json({ code: 'GATEWAY_NOT_CONFIGURED', message: 'Worker gateway is not configured' }, 503);
  }

  const upstream = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/throw_grain`, {
    method: 'POST',
    headers: {
      authorization,
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ p_request_id: requestId, p_gateway_secret: env.SAND_WORKER_SECRET }),
  });

  const headers = new Headers();
  headers.set('content-type', upstream.headers.get('content-type') || 'application/json; charset=utf-8');
  headers.set('cache-control', 'no-store');
  return new Response(upstream.body, { status: upstream.status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/_debug/secret-fingerprint') {
      if (!url.hostname.startsWith('pr3-gateway-param-burmalda.')) {
        return json({ code: 'NOT_FOUND', message: 'API route not found' }, 404);
      }
      return json({ fingerprint: await secretFingerprint(env.SAND_WORKER_SECRET) });
    }
    if (url.pathname === '/api/throw-grain') return throwGrain(request, env);
    if (url.pathname.startsWith('/api/')) return json({ code: 'NOT_FOUND', message: 'API route not found' }, 404);
    return env.ASSETS.fetch(request);
  },
};
