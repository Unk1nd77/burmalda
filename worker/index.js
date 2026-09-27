const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  },
});

const unavailable = () => json({ code: 'SECURITY_UNAVAILABLE', message: 'Проверка безопасности временно недоступна.' }, 503);

const redactText = (value, sensitive = []) => {
  let text = String(value ?? '').replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  for (const item of sensitive) {
    if (typeof item === 'string' && item) text = text.split(item).join('[REDACTED]');
  }
  return text;
};

function logDependencyFailure(operation, error, sensitive = []) {
  const original = error instanceof Error ? error : new Error(String(error));
  console.error('[sand-jar dependency failure]', {
    operation,
    error: {
      name: redactText(original.name, sensitive),
      message: redactText(original.message, sensitive),
      stack: redactText(original.stack || '', sensitive),
    },
  });
}

function logDependencyStatus(operation, status) {
  console.error('[sand-jar dependency failure]', { operation, status });
}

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

  // Every POST spends the ingress budget, even without auth, JSON or a challenge.
  if (typeof env.THROW_RATE_LIMITER?.limit !== 'function') return unavailable();
  // Only Cloudflare's edge-owned client IP; never X-Forwarded-For or body/user claims.
  const ip = request.headers.get('cf-connecting-ip');
  try {
    const { success } = await env.THROW_RATE_LIMITER.limit({ key: `throw:${ip || 'unknown'}` });
    if (!success) return json({
      code: 'RATE_LIMITED', message: 'Слишком много запросов с этой сети. Подождите минуту.', retry_after_seconds: 60,
    }, 429, { 'retry-after': '60' });
  } catch (error) {
    logDependencyFailure('rate_limiter.limit', error);
    return unavailable();
  }

  const authorization = request.headers.get('authorization') || '';
  if (!/^Bearer\s+\S+$/i.test(authorization)) {
    return json({ code: 'AUTH_REQUIRED', message: 'Authorization required' }, 401);
  }

  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) {
    return json({ code: 'ORIGIN_REJECTED', message: 'Same-origin request required' }, 403);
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

  const token = body?.turnstile_token;
  if (typeof token !== 'string' || !token.trim().length || token.length > 2048) {
    return json({ code: 'TURNSTILE_REQUIRED', message: 'Пройдите проверку безопасности и повторите бросок.' }, 403);
  }
  if (typeof env.TURNSTILE_SECRET_KEY !== 'string' || !env.TURNSTILE_SECRET_KEY.trim()) return unavailable();
  if (typeof env.SAND_WORKER_SECRET !== 'string' || env.SAND_WORKER_SECRET.length < 32) {
    return json({ code: 'GATEWAY_NOT_CONFIGURED', message: 'Worker gateway is not configured' }, 503);
  }
  let siteverifyResponse;
  const siteverifyStarted = performance.now();
  try {
    siteverifyResponse = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // remoteip is optional; the shared unknown bucket is never sent as an IP.
      body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token, ...(ip ? { remoteip: ip } : {}) }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    logDependencyFailure('turnstile.siteverify.fetch', error, [env.TURNSTILE_SECRET_KEY, token]);
    return unavailable();
  }
  if (!siteverifyResponse.ok) {
    logDependencyStatus('turnstile.siteverify.http', siteverifyResponse.status);
    return unavailable();
  }

  let validation;
  try {
    validation = await siteverifyResponse.json();
  } catch (error) {
    logDependencyFailure('turnstile.siteverify.decode', error, [env.TURNSTILE_SECRET_KEY, token]);
    return unavailable();
  }
  const siteverifyMs = performance.now() - siteverifyStarted;
  if (validation?.success !== true || validation.action !== 'throw_grain' ||
      validation.hostname !== new URL(request.url).hostname || validation.cdata !== requestId) {
    return json({ code: 'TURNSTILE_REJECTED', message: 'Проверка безопасности не пройдена или устарела. Повторите бросок.' }, 403);
  }

  // Supabase verifies the original user's JWT; no decoded claims are trusted here.
  // No retry here: an upstream timeout may already have committed. The client keeps its UUID.
  let upstream;
  const upstreamStarted = performance.now();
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
  } catch (error) {
    logDependencyFailure('supabase.throw_grain.fetch', error,
      [authorization, env.SAND_WORKER_SECRET]);
    return json({ code: 'UPSTREAM_UNAVAILABLE', message: 'Бросок не подтверждён. Повторите тот же запрос.' }, 502);
  }

  const upstreamMs = performance.now() - upstreamStarted;
  const headers = new Headers();
  headers.set('content-type', upstream.headers.get('content-type') || 'application/json; charset=utf-8');
  headers.set('cache-control', 'no-store');
  headers.set('server-timing',
    `turnstile;dur=${siteverifyMs.toFixed(1)}, supabase;dur=${upstreamMs.toFixed(1)}`);
  return new Response(upstream.body, { status: upstream.status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/client-config') {
      if (request.method !== 'GET') return json({ code: 'METHOD_NOT_ALLOWED' }, 405);
      if (typeof env.TURNSTILE_SITE_KEY !== 'string' || !env.TURNSTILE_SITE_KEY.trim()) return unavailable();
      return json({ turnstile_site_key: env.TURNSTILE_SITE_KEY });
    }
    if (url.pathname === '/api/throw-grain') return throwGrain(request, env);
    if (url.pathname.startsWith('/api/')) return json({ code: 'NOT_FOUND', message: 'API route not found' }, 404);
    return env.ASSETS.fetch(request);
  },
};
