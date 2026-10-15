// Same-origin Worker calls made with this session's Supabase access token.
// A refusal throws an Error carrying the API code, HTTP status and body.
export function createApi(client) {
  return async function api(path, body = {}) {
    const { data } = await client.auth.getSession();
    const accessToken = data?.session?.access_token;
    if (!accessToken) throw Object.assign(new Error('Сессия не готова. Обновите страницу.'), { code: 'AUTH_REQUIRED' });
    let response;
    try {
      response = await fetch(path, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw Object.assign(new Error('Нет связи с сервером. Повторите попытку.'), { code: 'NETWORK', ambiguous: true });
    }
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw Object.assign(new Error(payload?.message || 'Не удалось связаться с сервером.'), {
        code: payload?.code ?? null, status: response.status, payload, ambiguous: response.status >= 500,
      });
    }
    return payload;
  };
}
