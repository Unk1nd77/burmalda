export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  },
});

export const edgeUnavailable = (retryHint = 'Повторите бросок.') => json({
  code: 'EDGE_UNAVAILABLE',
  message: `Сервис временно недоступен. ${retryHint}`,
}, 503);

const redactText = (value, sensitive = []) => {
  let text = String(value ?? '').replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  for (const item of sensitive) {
    if (typeof item === 'string' && item) text = text.split(item).join('[REDACTED]');
  }
  return text;
};

export function logDependencyFailure(operation, error, sensitive = []) {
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

export async function readBodyText(request, limit = 4096) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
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
    return new TextDecoder().decode(bytes);
  } finally {
    reader.releaseLock();
  }
}

export async function readBody(request, limit = 4096) {
  const text = await readBodyText(request, limit);
  return text === null ? null : JSON.parse(text);
}

// Shared ingress checks for state-changing calls made by a signed-in browser:
// edge rate limit, Bearer token, same origin, JSON body. Returns a Response on
// rejection, otherwise the caller's authorization header and parsed body.
export async function readUserJson(request, env, { scope, retryHint }) {
  if (request.method !== 'POST') {
    return json({ code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, 405);
  }

  // Lightweight ingress protection only. No external verification participates
  // in the latency-sensitive throw path.
  if (typeof env.THROW_RATE_LIMITER?.limit !== 'function') return edgeUnavailable(retryHint);

  const ip = request.headers.get('cf-connecting-ip');
  try {
    const { success } = await env.THROW_RATE_LIMITER.limit({ key: `${scope}:${ip || 'unknown'}` });
    if (!success) {
      return json({
        code: 'RATE_LIMITED',
        message: 'Слишком много запросов с этой сети. Подождите минуту.',
        retry_after_seconds: 60,
      }, 429, { 'retry-after': '60' });
    }
  } catch (error) {
    logDependencyFailure('rate_limiter.limit', error);
    return edgeUnavailable(retryHint);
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

  try {
    return { authorization, body: await readBody(request) };
  } catch (error) {
    return error instanceof RangeError
      ? json({ code: 'BODY_TOO_LARGE', message: 'Body too large' }, 413)
      : json({ code: 'INVALID_JSON', message: 'Invalid JSON body' }, 400);
  }
}

export const gatewayConfigured = (env) => (
  typeof env.SAND_WORKER_SECRET === 'string' && env.SAND_WORKER_SECRET.length >= 32
);
