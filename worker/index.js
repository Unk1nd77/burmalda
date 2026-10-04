import { UUID_RE, gatewayConfigured, json, logDependencyFailure, readUserJson } from './shared.js';
import { checkout, paymentPostback, scanTonWallet } from './payments.js';
import { tonConnectManifest, walletChallenge, walletLink, walletUnlink } from './wallet.js';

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

async function throwGrain(request, env) {
  const input = await readUserJson(request, env, { scope: 'throw', retryHint: 'Повторите бросок.' });
  if (input instanceof Response) return input;
  const { authorization, body } = input;

  const requestId = body?.request_id;
  if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) {
    return json({ code: 'INVALID_REQUEST_ID', message: 'Valid request_id required' }, 400);
  }

  if (!gatewayConfigured(env)) {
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
    if (url.pathname === '/api/checkout') return checkout(request, env);
    if (url.pathname === '/api/wallet/challenge') return walletChallenge(request, env);
    if (url.pathname === '/api/wallet/link') return walletLink(request, env);
    if (url.pathname === '/api/wallet/unlink') return walletUnlink(request, env);
    if (url.pathname === '/api/payments/postback') return paymentPostback(request, env);
    if (url.pathname.startsWith('/api/')) {
      return json({ code: 'NOT_FOUND', message: 'API route not found' }, 404);
    }
    if (url.pathname === '/tonconnect-manifest.json') return tonConnectManifest(request);
    return env.ASSETS.fetch(request);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(scanTonWallet(env));
  },
};
