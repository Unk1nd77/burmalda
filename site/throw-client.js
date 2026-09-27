import { timingMark } from './timing.js';

const retryAfterSeconds = (response, payload, now = Date.now()) => {
  const direct = Number(payload?.retry_after_seconds);
  if (Number.isFinite(direct) && direct >= 0) return Math.ceil(direct);

  const header = response.headers.get('retry-after');
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);

  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : null;
};

export function createThrowRequest(client) {
  return async function throwRequest(requestId) {
    const { data: sessionData, error: sessionError } = await client.auth.getSession();
    const accessToken = sessionData?.session?.access_token;
    if (sessionError || !accessToken) {
      return { data: null, error: sessionError || { message: 'Missing access token' }, status: 401 };
    }

    let response;
    try {
      timingMark('throw.http-start');
      response = await fetch('/api/throw-grain', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ request_id: requestId }),
        signal: AbortSignal.timeout(15000),
      });
      timingMark('throw.http-end');
    } catch (error) {
      timingMark('throw.http-end');
      return { data: null, error: { message: error?.message || 'Network error' }, status: 0 };
    }

    let payload;
    try { payload = await response.json(); }
    catch { payload = null; }

    if (!response.ok) {
      const normalizedError = payload && typeof payload === 'object'
        ? { ...payload } : { message: `HTTP ${response.status}` };
      const retryAfter = retryAfterSeconds(response, normalizedError);
      if (retryAfter != null) normalizedError.retry_after_seconds = retryAfter;
      return { data: null, error: normalizedError, status: response.status };
    }
    return { data: payload, error: null, status: response.status };
  };
}
