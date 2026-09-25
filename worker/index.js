const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  },
});

const securityReady = (env) => typeof env.TURNSTILE_SITE_KEY === 'string' && env.TURNSTILE_SITE_KEY.length > 0 &&
  typeof env.TURNSTILE_SECRET_KEY === 'string' && env.TURNSTILE_SECRET_KEY.length > 0 &&
  typeof env.THROW_IP_LIMITER?.limit === 'function';
const unavailable = () => json({ code: 'SECURITY_UNAVAILABLE', message: 'Проверка безопасности временно недоступна.' }, 503);

// Bound actual streamed bytes, not just the untrusted Content-Length header.
async function readBody(request) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) {
        await reader.cancel();
        throw new RangeError('Body too large');
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(bytes));
  } finally {
    reader.releaseLock();
  }
}

async function throwGrain(request, env) {
  if (request.method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, 405);

  if (!securityReady(env)) return unavailable();
  // Only Cloudflare's edge-owned client IP; never X-Forwarded-For or body/user claims.
  const ip = request.headers.get('cf-connecting-ip');
  if (!ip) return unavailable();
  try {
    const { success } = await env.THROW_IP_LIMITER.limit({ key: `throw-grain:${ip}` });
    if (!success) return json({
      code: 'IP_RATE_LIMITED', message: 'Слишком много запросов с этой сети. Подождите минуту.', retry_after_seconds: 60,
    }, 429, { 'retry-after': '60' });
  } catch { return unavailable(); }

  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) {
    return json({ code: 'ORIGIN_REJECTED', message: 'Same-origin request required' }, 403);
  }

  const authorization = request.headers.get('authorization') || '';
  if (!/^Bearer\s+\S+$/i.test(authorization)) {
    return json({ code: 'AUTH_REQUIRED', message: 'Authorization required' }, 401);
  }

  let body;
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
    return json({ code: 'INVALID_CONTENT_TYPE', message: 'JSON required' }, 415);
  }
  try { body = await readBody(request); }
  catch (error) {
    return error instanceof RangeError
      ? json({ code: 'BODY_TOO_LARGE', message: 'Body too large' }, 413)
      : json({ code: 'INVALID_JSON', message: 'Invalid JSON body' }, 400);
  }

  const requestId = body?.request_id;
  if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) {
    return json({ code: 'INVALID_REQUEST_ID', message: 'Valid request_id required' }, 400);
  }

  if (typeof env.SAND_WORKER_SECRET !== 'string' || env.SAND_WORKER_SECRET.length < 32) {
    return json({ code: 'GATEWAY_NOT_CONFIGURED', message: 'Worker gateway is not configured' }, 503);
  }

  const token = body?.turnstile_token;
  if (typeof token !== 'string' || !token.length || token.length > 2048) {
    return json({ code: 'TURNSTILE_REQUIRED', message: 'Пройдите проверку безопасности и повторите бросок.' }, 403);
  }
  let validation;
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return unavailable();
    validation = await response.json();
  } catch { return unavailable(); }
  if (validation?.success !== true || validation.action !== 'throw_grain' ||
      validation.hostname !== new URL(request.url).hostname || validation.cdata !== requestId) {
    return json({ code: 'TURNSTILE_REJECTED', message: 'Проверка безопасности не пройдена или устарела. Повторите бросок.' }, 403);
  }

  // Supabase verifies the original user's JWT; no decoded claims are trusted here.
  // No retry here: an upstream timeout may already have committed. The client keeps its UUID.
  let upstream;
  try {
    upstream = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/throw_grain`, {
      method: 'POST',
      headers: {
        authorization,
        apikey: env.SUPABASE_PUBLISHABLE_KEY,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ p_request_id: requestId, p_gateway_secret: env.SAND_WORKER_SECRET }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return json({ code: 'UPSTREAM_UNAVAILABLE', message: 'Бросок не подтверждён. Повторите тот же запрос.' }, 502);
  }

  const headers = new Headers();
  headers.set('content-type', upstream.headers.get('content-type') || 'application/json; charset=utf-8');
  headers.set('cache-control', 'no-store');
  return new Response(upstream.body, { status: upstream.status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/public-config') {
      if (request.method !== 'GET') return json({ code: 'METHOD_NOT_ALLOWED' }, 405);
      if (!securityReady(env)) return unavailable();
      return json({ turnstile_site_key: env.TURNSTILE_SITE_KEY });
    }
    if (url.pathname === '/api/throw-grain') return throwGrain(request, env);
    if (url.pathname.startsWith('/api/')) return json({ code: 'NOT_FOUND', message: 'API route not found' }, 404);
    return env.ASSETS.fetch(request);
  },
};
