// Security headers for HTML pages (night audit M8). The page's own code and the
// vendored libraries (site/vendor, npm run vendor) are the only scripts, plus
// Telegram's login widget when a player presses «Через Telegram».
//
// connect-src is deliberately broad (https:/wss:): TON Connect talks to the
// bridges of whichever wallet the player picks, and that list changes. Scripts,
// frames and the framing of this page are what the policy really locks down.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://telegram.org",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: data:",
  "connect-src 'self' https: wss:",
  "worker-src 'self' blob:",
  "frame-src https://oauth.telegram.org",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export const HTML_SECURITY_HEADERS = {
  'content-security-policy': CONTENT_SECURITY_POLICY,
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

// Same response with the headers above (HTML only; other files keep theirs).
export function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(HTML_SECURITY_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export const isHtml = (response) => /^text\/html\b/i.test(response.headers.get('content-type') || '');
