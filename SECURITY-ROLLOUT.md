# Защита throw fast path

## Контракт

`POST /api/throw-grain` остаётся latency-sensitive операцией:

```text
method
→ Cloudflare Rate Limiting binding
→ Authorization / same-origin / JSON / request_id
→ Supabase RPC
```

Turnstile, CAPTCHA, Siteverify и любые другие внешние anti-bot round-trips в этот
путь не входят.

## Что остаётся

- `THROW_RATE_LIMITER`: 30 запросов / 60 секунд на Cloudflare edge IP.
- Пользовательский Bearer JWT передаётся в Supabase без подмены пользователя.
- `SAND_WORKER_SECRET` остаётся только в Cloudflare Worker Secrets и Supabase Vault.
- PostgreSQL обеспечивает progressive cooldown, idempotency request UUID и winner rules.
- Realtime и read-only endpoints не проходят через limiter бросков.

Workers Rate Limiting API является приблизительным edge limiter и не заменяет
авторитетные ограничения PostgreSQL.

## Turnstile

Turnstile намеренно отвязан от броска. Если CAPTCHA понадобится позже, её следует
ставить на отдельное действие вне throw fast path — например, создание защищённой
сессии при входе или будущий checkout/payment flow.

Существующий `TURNSTILE_SECRET_KEY` в аккаунте Cloudflare может оставаться
неиспользуемым; он больше не является обязательным runtime secret Worker.

## Перед merge / deployment

```sh
npm ci
npm run lint
npm run check:site
npm test
npm run deploy:check
git diff --check
```

Live smoke:

1. `POST /api/throw-grain` проходит без Turnstile token.
2. Один разрешённый бросок не делает запросов к `challenges.cloudflare.com`/Siteverify.
3. RPC confirmation сразу применяется к UI.
4. 429 от edge limiter показывает `Retry-After` и не создаёт grain.
5. DB cooldown и idempotent replay продолжают работать.
