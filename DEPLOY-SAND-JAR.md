# Sand Jar deployment

## Защита fast path

Бросок не зависит от CAPTCHA или внешней anti-bot проверки. В latency-sensitive
пути остаются только Cloudflare ingress rate limit, Worker gateway и PostgreSQL
cooldown/idempotency. Turnstile отложен до входа или будущего checkout/payment flow.

Актуальная production-схема: Cloudflare Worker + static assets из `site/` + Supabase.

## Структура

```text
site/       browser frontend
worker/     Cloudflare API gateway
supabase/   PostgreSQL migrations
tests/      automated tests
scripts/    repository checks
```

`wrangler.jsonc` публикует `site/`. Worker запускается первым только для самой
страницы (`/`, `/index.html`, `/index`), `/api/*` и `/tonconnect-manifest.json`;
`not_found_handling: "none"` отправляет в Worker и любой адрес, которого нет среди
файлов, — поэтому на закрытом домене любая страница показывает заглушку, а
существующие файлы (скрипты, мемы, `site/vendor`) отдаются без вызова Worker.
Библиотеки в `site/vendor/` собирает `npm run vendor` (deploy-скрипты делают это сами).

## Закрытый домен до запуска

`burmalda.fans` пока закрыт: Worker отдаёт страницу-заглушку с `noindex`, а
`/api/*` на этом домене отвечает `503 SITE_NOT_LIVE`. Настоящее приложение
доступно только на `workers.dev` (`workers_dev: true`) — адрес публичный, это
не защита, а просто отсутствие ссылок.

Локально `wrangler dev` подставляет хост из `routes`, то есть `burmalda.fans`, и
показывал бы заглушку — поэтому `npm run dev` запускается с `--local-upstream`.

Чтобы открыть домен:

1. убрать проверку `CLOSED_HOSTNAME` и заглушку из `worker/index.js`;
2. по желанию вернуть `"not_found_handling": "single-page-application"` и
   `"run_worker_first": ["/api/*", "/tonconnect-manifest.json"]` в `wrangler.jsonc`
   (тогда HTML пойдёт без Worker — перенести заголовки CSP из
   `worker/security-headers.js` в `site/_headers`);
3. удалить тест закрытого домена из `tests/worker.test.mjs`;
4. решить, оставлять ли `workers_dev: true`.

## Supabase browser configuration

`site/supabase-config.js` содержит только публичные значения:

- `SUPABASE_URL`;
- `sb_publishable_...`.

Никогда не помещать во frontend, git или `wrangler.jsonc`:

- `service_role`;
- `sb_secret_...`;
- пароль Postgres;
- `SAND_WORKER_SECRET`.

## Worker gateway secret

Изменяющие игру запросы идут через:

```text
POST /api/throw-grain
```

Worker передаёт пользовательский Bearer JWT в Supabase, поэтому `auth.uid()`
остаётся идентичностью реального пользователя.

Отдельный `SAND_WORKER_SECRET` хранится:

- в Cloudflare Worker Secrets;
- в Supabase Vault под именем `sand_worker_secret`.

Значение должно совпадать и не должно попадать в клиентский код.

Cloudflare:

```sh
npx wrangler secret put SAND_WORKER_SECRET
```

## Покупка песчинок

Бесплатных бросков нет: игрок покупает песчинки, они зачисляются на баланс его
кошелька, и каждый бросок тратит одну (миграция 010). При пустом балансе
`/api/throw-grain` отвечает `402 PT402`, сайт в ответ начинает покупку. Кулдаун
между бросками из миграции 008 продолжает действовать.

```text
POST /api/checkout   { "grains": 25 } + Bearer JWT
```

Порядок выката: миграция 009 уже применена; миграцию 010 применять одновременно
с деплоем Worker и сайта — после неё старый сайт без покупки не сможет бросать.

### Аккаунт игрока = TON-кошелёк

Сессия Supabase остаётся анонимной, а личность игрока — его кошелёк, подключённый
через TON Connect. Поток: `POST /api/wallet/challenge` выдаёт одноразовую строку,
кошелёк подписывает её (`ton_proof`), `POST /api/wallet/link` проверяет подпись и
привязывает кошелёк к сессии (`sand_private.player_wallets`).

- Баланс (`sand_private.grain_balances`) принадлежит кошельку: подключив тот же
  кошелёк в другом браузере, игрок видит и тратит тот же баланс.
- Проверка в Worker: строка выдана нами этой сессии и не истекла; подпись сделана
  для нашего домена не более 15 минут назад; state init кошелька хешируется в его
  адрес и содержит публичный ключ, которым подписано доказательство. Только mainnet.
- Без привязанного кошелька `create_payment` отказывает (`403 WALLET_REQUIRED`).
- `GET /tonconnect-manifest.json` отдаёт Worker — в нём всегда тот origin, с
  которого открыт сайт. Иконка — `site/icon.png`.
- `POST /api/wallet/unlink` отвязывает кошелёк от сессии; баланс остаётся за кошельком.

Провайдер оплаты выбирает переменная `PAYMENT_PROVIDER`; оба пишут в одну таблицу
`sand_private.payments`.

### `ton` — перевод на один кошелёк (сейчас)

Чекаут возвращает адрес, сумму и комментарий (номер платежа). Сайт передаёт их
подключённому кошельку через TON Connect: игрок видит готовый перевод и только
подтверждает его, комментарий вручную не вводит.
Worker раз в минуту (Cron Trigger) читает входящие переводы кошелька через
toncenter и зачисляет песчинки по комментарию.

- Недоплата и переплата: песчинки начисляются пропорционально пришедшей сумме
  по цене, зафиксированной при создании платежа, с округлением вниз.
- Засчитывается только первый перевод на платёж; второй перевод с тем же
  комментарием и перевод без комментария остаются на кошельке и разбираются вручную.
- Принимается только TON; USDT и другие жетоны сканер не видит.
- Сканер смотрит последние 100 транзакций кошелька — для теста достаточно.

Настройка в `wrangler.jsonc` (`vars`):

- `TON_WALLET_ADDRESS` — адрес кошелька (48 символов, `UQ...`/`EQ...`); пока он
  пустой, чекаут отвечает `503 PAYMENTS_NOT_CONFIGURED`, а сканер ничего не делает.
  Кошелёк должен быть активирован (хотя бы одна исходящая транзакция), иначе
  входящие переводы могут возвращаться отправителю;
- `GRAIN_PRICE_NANOTON` — цена одной песчинки в нанотонах (`8000000` = 0,008 TON; равна цене в базе, миграция 020);
- необязательный секрет `TONCENTER_API_KEY` — без него toncenter ограничивает
  частоту запросов, одного запроса в минуту это не касается.

### `trybit` — криптоэквайринг, бывший CryptoCloud (на потом)

Код готов, но выключен. Для включения: проект на `app.trybit.com` с пройденной
модерацией, `PAYMENT_PROVIDER=trybit`, `GRAIN_PRICE_USD`, секреты `TRYBIT_API_KEY`,
`TRYBIT_SHOP_ID`, `TRYBIT_SECRET_KEY` и URL уведомлений
`https://<worker>.workers.dev/api/payments/postback`. Postback подписан JWT, но
подпись не привязана к телу запроса, поэтому Worker перечитывает состояние счёта
у Trybit и зачисляет песчинки только при статусе `paid` или `overpaid`.

Пока `burmalda.fans` закрыт, `/api/*` на нём отвечает 503 — чекаут и postback
работают только на `workers.dev`.

## Database migrations

`supabase/migrations/` — последовательная история production schema.

Файлы 001–008 не являются мусорными дублями: поздние миграции исправляют и усиливают
предыдущие. Уже применённые миграции не удалять, не переименовывать и не запускать
повторно вручную на существующей production БД.

Текущий итоговый контракт включает:

- shared rounds/grains;
- Realtime publication;
- privacy-safe public grain history;
- Worker-only throw gateway;
- restricted grain columns;
- progressive server-side cooldown;
- authoritative `cooldown_ms`, `cooldown_remaining_ms` и `next_allowed_at`.

## Realtime

В publication `supabase_realtime` должны находиться:

- `public.rounds`;
- `public.grains`.

Клиент использует Realtime как fast path, а `refresh()` — только для recovery:
gap detection, reconnect, visibility/online recovery и 5-секундный safety polling.

## Local verification

```sh
cd /Users/dmitriy/Downloads/sand-jar
npm ci
npm run lint
npm run check:site
npm run test:site
npm run test:browser
npm run deploy:check
git diff --check
```

Browser tests перехватывают Supabase HTTP/WebSocket и не должны писать в live DB.

## Production smoke test

После deploy:

1. открыть production в двух независимых browser sessions;
2. убедиться, что бросок проходит через `/api/throw-grain`;
3. проверить мгновенное Realtime-обновление второго клиента;
4. проверить reload/reconnect;
5. проверить server-authoritative cooldown;
6. не набивать 500 реальных бросков только ради smoke-test.

Для latency debug открыть страницу с `?debugTiming=1` и использовать
`window.__sandJarTiming`.

## Deploy

```sh
npx wrangler whoami
npm run deploy:check
npm run deploy:site
```

Production assets — только `site/`; SQL, tests и локальные секреты наружу не публикуются.
