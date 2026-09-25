export function createThrowRequest(client, challenge) {
  return async function throwRequest(requestId) {
    let token;
    try { token = await challenge.getToken(requestId); }
    catch (error) {
      return { data: null, error: { code: 'TURNSTILE_CLIENT_ERROR', message: error.message }, status: 403 };
    }
    // Re-read the session after a potentially interactive challenge (JWT may have refreshed).
    const { data: sessionData, error: sessionError } = await client.auth.getSession();
    const accessToken = sessionData?.session?.access_token;
    if (sessionError || !accessToken) {
      return { data: null, error: sessionError || { message: 'Missing access token' }, status: 401 };
    }

    let response;
    try {
      response = await fetch('/api/throw-grain', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ request_id: requestId, turnstile_token: token }),
        signal: AbortSignal.timeout(20000),
      });
    } catch (error) {
      return { data: null, error: { message: error?.message || 'Network error' }, status: 0 };
    }

    let payload;
    try { payload = await response.json(); }
    catch { payload = null; }

    if (!response.ok) {
      return {
        data: null,
        error: payload && typeof payload === 'object' ? payload : { message: `HTTP ${response.status}` },
        status: response.status,
      };
    }
    return { data: payload, error: null, status: response.status };
  };
}
