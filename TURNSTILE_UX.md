# Turnstile UX / latency

## Contract

- After session/state restoration, prepare one UUID and Managed challenge in the background.
- The prepared UUID is memory-only, **not** `pending`, and does not bypass cooldowns.
- Before each throw, persist its UUID using the existing pending/idempotency flow.
- A ready token is removed from memory and its widget is removed **before** returning it to the HTTP caller. Auth failures, rejected requests, lost responses and replays cannot reuse it.
- After the attempt settles, prepare the next pair. If the outcome is ambiguous, use the pending UUID again with a new token. Reload restores only the UUID, never the token.
- Automatic retry/expiry/timeout refresh stays enabled. Error callbacks invalidate cached tokens but keep the widget alive for SDK recovery. Foreground waiting is bounded to 60 seconds.
- Refresh cached tokens after four minutes, ahead of Cloudflare's five-minute TTL. A wall-clock check also handles suspended tabs. Offline invalidates the pair; online prepares it again.
- No automatic throws: background activity only obtains challenge tokens.
- Worker Siteverify, hostname/action/cdata validation, rate limiting, JWT, gateway, SQL and physics are unchanged.

## Diagnostics and timing

Open `?debugTiming=1`. `window.__sandJarTiming` contains event names and local monotonic timestamps only; no UUIDs, tokens, or credentials.

| Interval | Meaning |
| --- | --- |
| `challenge.start → challenge.ready` | Initial SDK/config/challenge preparation (may include interaction) |
| `challenge.expired/error/timeout → challenge.ready` | Automatic recovery/refresh |
| `throw.click → challenge.consumed` | Waiting for readiness, if any |
| `throw.request-start → throw.response-received` | HTTP body received, including Worker/Siteverify/RPC, not isolated SQL time |
| `throw.rpc-confirmed → throw.ui-applied` | Confirmed server result applied to local core state |
| `realtime.received → realtime.ui-applied` | Realtime state application |

Next challenge preparation may overlap unrelated Realtime events. Match events within a single attempt; do not pair the first event of one attempt with the last of another. Automatic refresh uses `challenge.expired`, not another user click. To capture prefetch timing, retain the initial trace rather than clearing it after readiness.

Before interpreting a hanging throw, clear **Network**, filter `throw-grain`, then perform one new throw. Inspect its fresh entry and response `code`: no entry means the POST has not started; 200 means Worker accepted it; 403 `TURNSTILE_REJECTED`, 503 `SECURITY_UNAVAILABLE`, 429 and other 5xx distinguish the failure paths. A Cloudflare iframe/PAT 401 is not the game API status.

During investigation, a production 200 was reported but could not be tied to the hanging click. A definitive production failure classification and Token validation analytics remain unverified. No production latency claim is made by this PR.

## Verification / rollout

1. Run `npm run lint`, `npm run check:site`, `npm test`, `npm run deploy:check` (dry-run only).
2. Push the PR branch and use its Cloudflare Preview. Keep the preview site key/secret and rate namespace `229402`; do not change production secrets or deploy manually to production.
3. Ensure the **exact new preview hostname** is permitted on the preview Managed widget. The old `turnstile-hardening-…` hostname alone does not authorize a new branch preview. Do not relax Worker hostname checks.
4. In Preview, verify background readiness/interactive prompt before clicking. Confirm `/api/throw-grain` 200, confirmation, history, second-browser Realtime, reload and offline/online.
5. Verify an ambiguous response retains the pending UUID; the next attempt uses a fresh challenge token and returns `replayed: true` without another grain. Do not replay the previous token in DevTools.
6. Compare the timing intervals above only after a real Managed challenge succeeds. Local tests mock Turnstile and Supabase; they are not live Cloudflare performance measurements.
7. Merge only after review and live Preview smoke-test. No migrations are needed.

References: [widget configuration](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/widget-configurations/), [server-side validation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/), [token validation analytics](https://developers.cloudflare.com/turnstile/turnstile-analytics/token-validation/).
