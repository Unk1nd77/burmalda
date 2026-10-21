import { UUID_RE, gatewayConfigured, json, logDependencyFailure, readUserJson } from './shared.js';
import { checkout, paymentPostback, scanTonWallet } from './payments.js';
import { tonConnectManifest, walletChallenge, walletLink } from './wallet.js';
import { telegramLogin } from './telegram.js';
import { starsInvoice, telegramWebhook } from './stars.js';
import {
  accountConfig, buyGrains, profileGet, profileNickname, profileSignOut, profileSignOutOthers, profileUnlink, topupTon,
} from './account.js';
import { isHtml, withSecurityHeaders } from './security-headers.js';
import { withdrawRequest, withdrawalsGet } from './withdrawals.js';
import { handleAdmin } from './admin.js';
import { testCoins, testLogin } from './test-coins.js';
import { runBots } from './bots.js';
import { isSupabaseProxyPath, supabaseProxy } from './supabase-proxy.js';
import { gaslessEstimate, gaslessSend, gaslessTestOn } from './gasless.js';

// Public custom domain stays closed until launch; the real application is
// served only on workers.dev. To launch: drop this hostname check (and its test).
//
// How the closed domain stays closed although static files skip this Worker
// (wrangler.jsonc, audit M6): the page itself ("/", "/index.html", "/index") is
// in `run_worker_first`, and `not_found_handling` is "none", so every path that
// is not a real file — deep links included — also reaches this Worker. Only the
// existing files (scripts, styles, memes, vendor libraries) are served without
// it, on both hostnames; they are public on workers.dev anyway.
const CLOSED_HOSTNAME = 'burmalda.fans';
const GASLESS_TEST_PAGES = new Set(['/gasless-test.html', '/gasless-test', '/gasless-test.js']);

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

const maintenancePage = () => withSecurityHeaders(new Response(MAINTENANCE_HTML, {
  status: 200,
  headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex, nofollow',
  },
}));

const isPageLoad = (request) => request.method === 'GET' &&
  (request.headers.get('sec-fetch-mode') === 'navigate' || /\btext\/html\b/.test(request.headers.get('accept') || ''));

// The page and anything that is not a file. A page load of an unknown path gets
// the game page (what "single-page-application" did before); the HTML always
// carries the security headers (CSP, no framing).
async function serveAsset(request, env) {
  let response = await env.ASSETS.fetch(request);
  if (response.status === 404 && isPageLoad(request)) {
    response = await env.ASSETS.fetch(new Request(new URL('/', request.url), request));
  }
  return isHtml(response) ? withSecurityHeaders(response) : response;
}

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
      if (url.pathname.startsWith('/api/') || isSupabaseProxyPath(url.pathname)) {
        return json({ code: 'SITE_NOT_LIVE', message: 'Site is not publicly available yet' }, 503);
      }
      return maintenancePage();
    }
    // The page reaches Supabase through this site (worker/supabase-proxy.js).
    if (isSupabaseProxyPath(url.pathname)) return supabaseProxy(request, env);
    if (url.pathname === '/api/throw-grain') return throwGrain(request, env);
    if (url.pathname === '/api/checkout') return checkout();
    if (url.pathname === '/api/wallet/challenge') return walletChallenge(request, env);
    if (url.pathname === '/api/wallet/link') return walletLink(request, env);
    if (url.pathname === '/api/config') return accountConfig(request, env);
    if (url.pathname === '/api/account/profile') return profileGet(request, env);
    if (url.pathname === '/api/account/logout') return profileSignOut(request, env);
    if (url.pathname === '/api/account/logout-others') return profileSignOutOthers(request, env);
    if (url.pathname === '/api/account/unlink') return profileUnlink(request, env);
    if (url.pathname === '/api/account/nickname') return profileNickname(request, env);
    if (url.pathname === '/api/account/telegram') return telegramLogin(request, env);
    if (url.pathname === '/api/account/test-login') return testLogin(request, env);
    if (url.pathname === '/api/account/stars') return starsInvoice(request, env);
    if (url.pathname === '/api/telegram/webhook') return telegramWebhook(request, env);
    if (url.pathname === '/api/account/buy') return buyGrains(request, env);
    if (url.pathname === '/api/account/topup') return topupTon(request, env);
    if (url.pathname === '/api/account/withdrawals') return withdrawalsGet(request, env);
    if (url.pathname === '/api/account/withdraw') return withdrawRequest(request, env);
    if (url.pathname === '/api/test-coins') return testCoins(request, env);
    if (url.pathname === '/api/payments/postback') return paymentPostback(request, env);
    // TEST ONLY (site/gasless-test.html): gasless USDT through TonAPI's relayer, *.workers.dev only.
    if (url.pathname === '/api/gasless/estimate') return gaslessEstimate(request, env);
    if (url.pathname === '/api/gasless/send') return gaslessSend(request, env);
    if (url.pathname.startsWith('/api/')) {
      return json({ code: 'NOT_FOUND', message: 'API route not found' }, 404);
    }
    if (url.pathname === '/tonconnect-manifest.json') return tonConnectManifest(request);
    // The gasless test page exists on *.workers.dev only (wrangler.jsonc sends it through here).
    if (GASLESS_TEST_PAGES.has(url.pathname) && !gaslessTestOn(request)) {
      return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
    }
    // The owner's withdrawal desk: 404 unless the ADMIN_TOKEN secret is set (worker/admin.js).
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return handleAdmin(request, env);
    return serveAsset(request, env);
  },
  async scheduled(controller, env, ctx) {
    // Dev site only (TEST_COINS = "on"): the fake viewers throw real grains over this
    // minute (worker/bots.js, migration 024). Started first and left to run on their
    // own: the scan below never waits for them, and their errors are only logged.
    const bots = runBots(env);
    if (bots) ctx?.waitUntil(bots);
    const result = await scanTonWallet(env);
    // Cloudflare sends no mail about failed cron runs, so each run pings the owner's
    // healthchecks.io check (secret HEALTHCHECK_URL): no ping for a while, or a /fail
    // ping, and healthchecks.io emails the owner.
    const ping = healthcheckPing(env, Boolean(result?.error));
    if (ping) ctx?.waitUntil(ping);
    // The run itself lasts the bots' minute (after the scan and the ping are done), so the
    // later throws are not cut off by the time a waitUntil gets after the handler returns.
    if (bots) await bots;
    // A failed scan is a failed cron run (audit M9): Cloudflare shows it among the
    // cron events, instead of one quiet log line.
    if (result?.error) throw new Error('TON wallet scan failed; top-ups wait for the next run (see the log above).');
  },
};

// Only an https address counts; without the secret there is no ping at all.
export function healthcheckPing(env, failed) {
  const base = String(env.HEALTHCHECK_URL || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/\S+$/.test(base)) return null;
  return fetch(failed ? `${base}/fail` : base, { method: 'POST', signal: AbortSignal.timeout(5000) })
    .catch((error) => console.error('[sand-jar healthcheck] ping failed', { message: error?.message }));
}
