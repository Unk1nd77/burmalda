# Turnstile и IP rate limit

## Контракт

`POST /api/throw-grain`: method → Cloudflare Rate Limiting binding → Authorization
presence (+ Origin) → JSON/request_id → наличие Turnstile token → Siteverify →
success/hostname/action/cdata → Supabase RPC с исходным пользовательским JWT и gateway secret.
JWT криптографически проверяет Supabase Data API; Worker не доверяет декодированным
claims/user_metadata и не подменяет пользователя. Service role не используется.
Gateway передаётся через `p_gateway_secret`, как в текущем production-контракте.

- `THROW_RATE_LIMITER`: 30 запросов / 60 секунд на `CF-Connecting-IP`, включая невалидные
  запросы; до авторизации, JSON, наличия token, Siteverify и Supabase. Ключ `throw:${ip}`.
  Без CF-Connecting-IP используется общий bucket `throw:unknown`, а необязательный
  remoteip не передаётся Siteverify. X-Forwarded-For и body IP не используются.
- `429 RATE_LIMITED`, `Retry-After: 60`. Лимит не заменяет DB cooldown.
- Siteverify: `success === true`, hostname текущего сайта, action `throw_grain`,
  cdata = UUID броска. Истёкший/повторный/поддельный токен не пропускается.
- Таймаут Siteverify 5 с, RPC 8 с. Без конфигурации/сервиса защиты — отказ, без bypass.
- JSON ограничен 4096 фактическими байтами; токен — 2048 символами.
- Браузер заранее загружает SDK/config; свежий токен получает при каждом броске.
  Managed widget виден, если нужна интерактивная проверка. Ошибки/expiry/timeout
  разблокируют UI для ручного повтора. Токен не хранится в local/sessionStorage.
- Потерян ответ: прежний request_id + свежий Turnstile-токен. Отказ CAPTCHA на повторе
  не стирает pending UUID ранее неопределённого запроса. Анимация только после RPC.
- `GET /api/client-config`: только публичный sitekey, `no-store`. Чтение и Realtime
  не проходят CAPTCHA/rate limiter бросков. Endpoint не зависит от наличия приватных
  secrets/limiter, но броски без них закрыты. Wrangler vars сами не попадают в static JS.

## Границы защиты

Workers Rate Limiting API — приблизительный eventually-consistent лимит на одну
Cloudflare location, не точный глобальный счётчик. NAT-пользователи делят IP-бюджет;
распределённые IP и автоматизация с валидной CAPTCHA остаются возможными. Атомарность,
cooldown, idempotency и winner по-прежнему обеспечиваются PostgreSQL.

Прямые Supabase anonymous signup и read API этим PR не защищены. Supabase Auth CAPTCHA
требует отдельной интеграции captchaToken в signInAnonymously(); не включать её без
такой интеграции. Одноразовый токен броска нельзя переиспользовать для Auth.

Gateway enforcement и private grants должны быть применены и проверены ранее. Если
прямой throw_grain/private implementation доступен без gateway, защиту можно обойти.
PR не меняет удалённые grants и не считает их автоматически проверенными.

## Перед merge / deployment

В wrangler.jsonc сохранены предоставленные публичные sitekeys production и preview.
Они не подтверждают наличие соответствующих secret keys или настройки hostname widget.
Не вливать PR, пока не готовы секреты и live preview-проверки. Bypass нет.

1. Создать Cloudflare Turnstile **Managed** widget. Разрешить точные hostname
   production (`burmalda.d-a-shahov1.workers.dev`) и выбранного preview. Не включать
   Any Hostname. Допустимы отдельные widgets/secrets для окружений.
2. Публичные ключи записать в `vars.TURNSTILE_SITE_KEY` и
   `previews.vars.TURNSTILE_SITE_KEY`. Secret — только Cloudflare Secrets, не git,
   frontend, логи или PR. Supabase Vault и текущий SAND_WORKER_SECRET не менять.
3. Владелец provision-ит TURNSTILE_SECRET_KEY отдельно для preview и production:

   ```sh
   npx wrangler preview base-config secret put TURNSTILE_SECRET_KEY
   npx wrangler versions secret put TURNSTILE_SECRET_KEY
   ```

   Versioned secret создаёт НЕАКТИВНУЮ версию. Сохранить ID, убедиться, что выбранная
   для публикации полная версия Worker+assets содержит оба секрета. Обычный
   `wrangler secret put` сразу публикует версию — это не read-only подготовка.
   Не запускать ручной production deploy параллельно автоматическому CI.
4. Проверить уникальность namespaces в аккаунте: `229401` production, `229402`
   preview; при конфликте выбрать свободные positive-integer IDs. Не использовать
   тот же namespace для постороннего Worker. Preview не расходует production бюджет.
5. Локально: `npm ci`, `npm run lint`, `npm run check:site`, `npm test`,
   `npm run deploy:check`, `git diff --check`. Dry-run проверяет упаковку, не реальные
   ключи/Cloudflare/Supabase. Browser suite мокирует Supabase/Auth/Realtime/Turnstile;
   никакие реальные grains при этих тестах не создаются.
6. В preview вручную пройти живой challenge, сделать бесплатный бросок, проверить
   `/api/throw-grain`, confirmation, историю, две сессии/Realtime, reload/reconnect.
   Pending UUID + новый токен должны давать replay без дополнительного grain.
7. Негативные проверки: отсутствующий/повторный токен, неверные hostname/action/cdata,
   невалидный JWT → нет нового grain. Для rate limit — 31 запрос с ОТСУТСТВУЮЩИМ
   токеном за минуту с одного IP в preview: ожидается 429 RATE_LIMITED + Retry-After: 60.
   Unit-тест точно проверяет 30 × 403, затем 429 на mock limiter; в Cloudflare лимит
   приблизительный, поэтому это не гарантия точного номера отклонённого запроса. Не делать
   31 настоящий бросок и не проводить нагрузочный тест production.
8. Сравнить latency: challenge отдельно, Network Siteverify+RPC и confirmed→UI.
   Прежняя click→confirmed не гарантируется: теперь есть проверка Siteverify.
9. Только после preview — согласованный merge/production deployment. Сохранить
   deployment ID для отката. Открытые старые вкладки должны перезагрузиться:
   теперь запрос без Turnstile получает 403. Домен/публичный запуск не входят в PR.

## Откат

SQL не меняется. Откат Worker+frontend на прежнюю совместимую версию технически
возможен, но снимает Turnstile/IP-защиту: выполнять только осознанно и согласованно.
Не открывать прямой Supabase RPC и не ослаблять RLS/grants. Предпочтительно исправить
конфигурацию: до исправления броски fail closed, чтение остаётся доступным.

## Проверено локально (2026-09-26)

- 35 unit-тестов и 14 browser-тестов пройдены; lint, JS syntax/DOM checks,
  `git diff --check` и Wrangler deploy dry-run — без ошибок.
- Через `wrangler dev --local`: `/api/client-config` → 200 и только sitekey;
  31 POST с валидным UUID, фиктивным Bearer и без Turnstile token → 30 ответов
  403 TURNSTILE_REQUIRED, затем 429 RATE_LIMITED, Retry-After: 60 и no-store.
  Секреты локально не заданы: это также проверило порядок до security config.
  Siteverify/Supabase RPC в этом сценарии не вызываются.
- Это не live-проверка Cloudflare: hostname widgets, соответствие secret/sitekey,
  настоящая CAPTCHA и поведение edge limiter ещё требуют проверки в preview.

## Источники

- [Siteverify: серверная проверка, одноразовые токены, expiry](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/)
- [Widget callbacks и cData](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/widget-configurations/)
- [Workers Rate Limiting: locality и точность](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- [Cloudflare Secrets/versioned workflow](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Supabase JWT verification](https://supabase.com/docs/guides/auth/jwts)
