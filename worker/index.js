const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  },
});

// Public custom domain stays closed until launch; the real application is
// served only on workers.dev. To launch: drop this hostname check and restore
// `run_worker_first: ["/api/*"]` in wrangler.jsonc.
const CLOSED_HOSTNAME = 'burmalda.fans';

const MAINTENANCE_HTML = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>Burmalda</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; }
    body {
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: #111;
      color: #f3f3f3;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    main { max-width: 640px; text-align: center; }
    h1 { margin: 0 0 12px; font-size: clamp(42px, 10vw, 88px); line-height: 1; letter-spacing: -0.04em; }
    p { margin: 0; font-size: 18px; opacity: 0.65; }
  </style>
</head>
<body>
  <main>
    <h1>Burmalda</h1>
    <p>Скоро здесь что-то будет.</p>
  </main>
</body>
</html>
`;

const maintenancePage = () => new Response(MAINTENANCE_HTML, {
  status: 200,
  headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex, nofollow',
  },
});

const edgeUnavailable = () => json({
  code: 'EDGE_UNAVAILABLE',
  message: 'Сервис временно недоступен. Повторите бросок.',
}, 503);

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
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  } finally {
    reader.releaseLock();
  }
}

async function throwGrain(request, env) {
  if (request.method !== 'POST') {
    return json({ code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, 405);
  }

  // Lightweight ingress protection only. No external verification participates
  // in the latency-sensitive throw path.
  if (typeof env.THROW_RATE_LIMITER?.limit !== 'function') return edgeUnavailable();

  const ip = request.headers.get('cf-connecting-ip');
  try {
    const { success } = await env.THROW_RATE_LIMITER.limit({ key: `throw:${ip || 'unknown'}` });
    if (!success) {
      return json({
        code: 'RATE_LIMITED',
        message: 'Слишком много запросов с этой сети. Подождите минуту.',
        retry_after_seconds: 60,
      }, 429, { 'retry-after': '60' });
    }
  } catch (error) {
    logDependencyFailure('rate_limiter.limit', error);
    return edgeUnavailable();
  }

  const authorization = request.headers.get('authorization') || '';
  if (!/^Bearer\s+\S+$/i.test(authorization)) {
    return json({ code: 'AUTH_REQUIRED', message: 'Authorization required' }, 401);
  }

  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) {
    return json({ code: 'ORIGIN_REJECTED', message: 'Same-origin request required' }, 403);
  }

  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
    return json({ code: 'INVALID_CONTENT_TYPE', message: 'JSON required' }, 415);
  }

  let body;
  try {
    body = await readBody(request);
  } catch (error) {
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
  } catch (error) {
    logDependencyFailure('supabase.throw_grain.fetch', error, [authorization, env.SAND_WORKER_SECRET]);
    return json({
      code: 'UPSTREAM_UNAVAILABLE',
      message: 'Бросок не подтверждён. Повторите тот же запрос.',
    }, 502);
  }

  const headers = new Headers();
  headers.set('content-type', upstream.headers.get('content-type') || 'application/json; charset=utf-8');
  headers.set('cache-control', 'no-store');
  return new Response(upstream.body, { status: upstream.status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === CLOSED_HOSTNAME) {
      if (url.pathname.startsWith('/api/')) {
        return json({ code: 'SITE_NOT_LIVE', message: 'Site is not publicly available yet' }, 503);
      }
      return maintenancePage();
    }
    if (url.pathname === '/api/throw-grain') return throwGrain(request, env);
    if (url.pathname.startsWith('/api/')) {
      return json({ code: 'NOT_FOUND', message: 'API route not found' }, 404);
    }
    return env.ASSETS.fetch(request);
  },
};
