export function createThrowRequest(client) {
  return async function throwRequest(requestId) {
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
        body: JSON.stringify({ request_id: requestId }),
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      return { data: null, error: { message: error?.message || 'Network error' }, status: 0 };
    }

    let payload = null;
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
