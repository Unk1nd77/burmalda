# Sand Jar: Supabase + Cloudflare Worker

Рабочий каталог: `/Users/dmitriy/Downloads/sand-jar`.

Актуальный frontend находится в `site/`. React/Vite-шаблон в `src/` не используется.
Cloudflare публикует статические assets из `site/`, а Worker-код находится в
`worker/index.js`.

## Архитектура

Публичный браузерный путь:

```text
browser
  ├─ Supabase Auth / Realtime / read-only rounds
  ├─ RPC list_public_grains → безопасная история без user_id/request_id
  └─ POST /api/throw-grain
          ↓
     Cloudflare Worker
          ↓ user Bearer JWT + publishable key
     Supabase throw_grain
```

Worker запускается только для `/api/*`. Статические assets остаются asset-first и не
получают дополнительный Worker hop.

Worker **не использует service_role**. Он передаёт пользовательский Bearer JWT дальше
в Supabase, поэтому `auth.uid()` внутри `throw_grain` остаётся идентичностью реального
анонимного пользователя.

Отдельно используется `SAND_WORKER_SECRET`: это не пользовательский credential и не
Supabase service role, а gateway-secret для доказательства, что RPC пришёл именно через
наш Worker. Его значение никогда не коммитится:

- Cloudflare: Worker Secret `SAND_WORKER_SECRET`;
- Supabase: Vault secret с именем `sand_worker_secret`.

Worker передаёт его только server-to-server как скрытый RPC-параметр `p_gateway_secret`. Значение не попадает во frontend.

## Публичные и приватные данные

`site/supabase-config.js` содержит только публичные browser credentials:

- Supabase URL;
- `sb_publishable_...` key.

Никогда не помещать в frontend или `wrangler.jsonc`:

- service_role;
- `sb_secret_...`;
- пароль Postgres;
- приватные API tokens.

После полного privacy cutover браузер не имеет SELECT-доступа к:

- `grains.user_id`;
- `grains.request_id`.

Realtime для `grains` запрашивает только:

```text
id, round_id, number, nickname, created_at
```

Для истории используется `public.list_public_grains(round_id)`, который возвращает
только эти поля плюс boolean `is_mine`. Сырые UUID пользователя и idempotency key
в клиентский snapshot не попадают.

## Миграции и безопасный rollout

`001_initial.sql` — уже выполненная исходная схема. **Не запускать повторно.**

`001_realtime_publication.sql` — idempotent-фиксация обязательного membership `public.rounds` и `public.grains` в `supabase_realtime`. Live-проект уже исправлен и проверен; файл нужен как source of truth для восстановления/нового окружения.

Privacy rollout специально разбит на две миграции.

### 002_privacy_hardening.sql — additive phase

Добавляет `list_public_grains`, но **ещё не отзывает** старый SELECT на `grains`.

Поэтому 002 можно применить до нового frontend/Worker без поломки текущего production
клиента.

### 003_require_worker_gateway.sql — historical header gate

Эта миграция была применена в live 2026-09-25, но реальный Worker→Supabase вызов после cutover получил `403`: custom header `x-sand-worker-key` не оказался надёжной security boundary для этого production path. Gate был оперативно откатан без отката privacy-ограничений `004`.

Файл сохраняется как неизменяемая история уже применённой миграции. Новые исправляющие этапы — `005` и `006`.

### 005_gateway_secret_rpc_parameter.sql — additive recovery + новый gateway overload

- явно восстанавливает one-arg `throw_grain(uuid)` на время staging;
- добавляет `throw_grain(uuid, text)` с параметром `p_gateway_secret`;
- двухаргументная функция сверяет secret с `vault.decrypted_secrets`;
- старый production продолжает работать, пока новый Worker preview проверяется на общей БД.

### 006_enforce_worker_gateway.sql — Worker-only enforcement

После smoke-test и production deploy нового Worker:

- `sand_private.throw_grain_impl` снова закрывается от `authenticated`;
- one-arg `throw_grain(uuid)` становится явным deny path → `42501`;
- Worker вызывает только `throw_grain(uuid, p_gateway_secret)`;
- пользовательский Bearer JWT всё ещё определяет `auth.uid()`.

### 007_progressive_throw_cooldown.sql — progressive anti-clicker policy

Introduces the 2/4/8/15/30 second server-side cooldown tiers based on successful throws in the rolling one-minute window.

### 008_authoritative_throw_cooldown.sql — authoritative cooldown contract

- stores the accepted throw's `next_allowed_at` in private server state;
- returns `cooldown_ms`, `cooldown_remaining_ms` and `next_allowed_at` on successful/replayed throws;
- returns structured `remaining_ms` / `next_allowed_at` in the `P0001` error `DETAIL`;
- keeps the Worker as a transparent pass-through, so cooldown metadata never needs to be duplicated in edge code;
- lets all tabs persist the server-provided remaining duration in shared localStorage and display the same countdown.

Apply 008 before deploying the frontend that requires the new cooldown response fields. The old frontend ignores the additive success fields and continues to work during the short rollout window.

### 004_restrict_grain_columns.sql — restrictive read phase

Убирает table-level SELECT и возвращает authenticated только column-level SELECT на:

```text
id, round_id, number, nickname, created_at
```

Применять 004 **только после** того, как Worker/privacy-клиент уже развернут и Worker-gate 003 проверен.
Иначе старый frontend, который ещё читает `user_id/request_id`, перестанет проходить
reconciliation.

Не объединять 002, 003 и 004 в один production cutover. Каждый этап проверяется отдельно.

## Baseline: замер до Worker

Перед применением 002/003/004 сохранить baseline на текущем `main`
(`d61a85b9fd4daf799a7887233ed3daed49d8d98a`).

Открыть deployed страницу с:

```text
?debugTiming=1
```

Перед каждым замером очистить trace:

```js
window.__sandJarTiming = [];
```

После броска получить durations:

```js
(() => {
  const trace = window.__sandJarTiming || [];
  const pair = (start, end) => {
    let latestStart = null;
    const values = [];
    for (const entry of trace) {
      if (entry.name === start) latestStart = entry.at;
      if (entry.name === end && latestStart != null) {
        values.push(Number((entry.at - latestStart).toFixed(2)));
        latestStart = null;
      }
    }
    return values;
  };
  return {
    rpcToUiMs: pair('throw.rpc-confirmed', 'throw.ui-applied'),
    realtimeToUiMs: pair('realtime.received', 'realtime.ui-applied'),
  };
})()
```

Для `RPC → UI` мерить браузер, который сделал бросок.
Для `Realtime → UI` открыть второй независимый browser/profile и смотреть его trace.

Сделать несколько одиночных бросков, а не массово заполнять рабочий round.

## Rollout Worker + privacy

### 1. Сначала baseline current main

Ничего не менять в Supabase. Развернуть/проверить текущий main и записать реальные:

- RPC confirmed → UI;
- Realtime received → UI.

### 2. Применить только 002

Создать safe read contract, не меняя старые privileges. На live-проекте `privacy_hardening` применена 2026-09-25 и проверена: `list_public_grains` работает под `authenticated`, старые direct SELECT остаются доступны до restrictive phase.

### 3. Создать один gateway secret и положить его в оба хранилища

Сгенерировать случайный secret локально, например:

```sh
openssl rand -hex 32
```

Значение не добавлять в git, сообщения, логи или `wrangler.jsonc`.

Cloudflare production Worker:

```sh
npx wrangler secret put SAND_WORKER_SECRET
```

Для Preview base config Wrangler 4.x:

```sh
npx wrangler preview base-config secret put SAND_WORKER_SECRET
```

В Supabase SQL Editor сохранить **то же значение** в Vault:

```sql
select vault.create_secret(
  '<SAME_SECRET>',
  'sand_worker_secret',
  'Cloudflare Worker gateway for Sand Jar'
);
```

Если secret с таким именем уже существует, обновить существующий Vault secret, а не
создавать второй.

### 4. Развернуть Worker/privacy branch как preview/staging

Worker route:

```text
POST /api/throw-grain
```

Проверить до 003:

- throw идёт через `/api/throw-grain`;
- replay того же request_id остаётся идемпотентным;
- два браузера получают Realtime;
- history / «Мои» работают через `is_mine`;
- Worker реально отправляет `p_gateway_secret` в server-to-server RPC body;
- новые замеры RPC → UI и Realtime → UI.

На этом этапе старый direct RPC ещё технически работает: это намеренное rollout-окно.

### 5. Применить 005 — добавить новый gateway overload без cutover

Проверить Preview Worker на общей БД:

- Worker вызывает двухаргументный RPC и получает `200`;
- неправильный `p_gateway_secret` → `42501`;
- текущий production one-arg path всё ещё работает.

### 6. Развернуть новый Worker в production, затем применить 006

После production smoke применить `006_enforce_worker_gateway.sql` и проверить:

- вызов через Worker проходит;
- прямой authenticated one-arg `public.throw_grain` падает с `42501`;
- пользовательская identity/rate limit/replay продолжают работать от `auth.uid()`.

### 7. 004 — закрытие internal grain columns

Проверить authenticated session:

```sql
SELECT id, round_id, number, nickname, created_at
FROM public.grains
LIMIT 1;
-- allowed

SELECT user_id FROM public.grains LIMIT 1;
-- must fail 42501

SELECT request_id FROM public.grains LIMIT 1;
-- must fail 42501

SELECT * FROM public.grains LIMIT 1;
-- must fail 42501
```

После 004 повторно проверить Realtime, reconnect, reload и polling fallback.

### 8. Regression + повторные реальные замеры

Сравнить с baseline:

- RPC confirmed → UI;
- Realtime received → UI;
- общий click → RPC confirmed, чтобы увидеть стоимость Worker hop.

### 9. Только затем domain/public launch

Домен и публичный запуск делать после:

- baseline сохранён;
- Worker-path проверен;
- 006 применён и direct one-arg RPC закрыт;
- 004 применён;
- sensitive columns недоступны;
- regression suite зелёный.

## Realtime fast path и recovery

Нормальное последовательное Realtime-событие не запускает полный REST reconciliation.
Клиент применяет `grains INSERT` / `rounds UPDATE` напрямую к snapshot и UI.

Полный `refresh()` используется только как recovery:

- обнаружен gap в номерах grains;
- `rounds.grain_count` ушёл вперёд, а соответствующий grain metadata не пришёл за ~600 мс;
- Realtime переподключился;
- visibility/online recovery;
- 5-секундный polling safety net.

Это предотвращает прежний request storm, где каждый Realtime event запускал несколько
`rounds` SELECT + `list_public_grains` + verification SELECT.

## Общий cooldown между вкладками

Серверный rate-limit применяется к `auth.uid()`, а anonymous Supabase session общая
между вкладками одного origin. Поэтому cooldown также общий:

- timestamp хранится в `localStorage` под user-scoped key;
- `storage` event сразу обновляет кнопку в других вкладках;
- `navigator.locks` сериализует гонку двух одновременных кликов;
- retry уже существующего pending `request_id` не блокируется cooldown, потому что replay идемпотентен;
- серверный `P0001` показывается как «Между бросками нужно подождать 2 секунды», а не как generic failure.

## Realtime

В Supabase publication должны быть включены:

- `public.rounds`;
- `public.grains`.

Клиент использует Postgres Changes с column selection для `grains`.
Успешный статус WebSocket `SUBSCRIBED` сам по себе не доказывает доставку изменений;
нужно проверить реальный INSERT/UPDATE двумя независимыми сессиями.

## Локальная проверка

```sh
cd /Users/dmitriy/Downloads/sand-jar

npm ci
npm run check:site
npm run test:site
npm run test:browser
npm run deploy:check
git diff --check
```

`test:site` включает GameStore/SceneSync и Worker proxy tests.

Browser mock проверяет в том числе:

- write идёт через `/api/throw-grain`;
- direct Supabase `throw_grain` не используется frontend-кодом;
- Realtime payload не содержит `user_id/request_id`;
- history читается через safe projection;
- replay/idempotency;
- RPC fast-path;
- Realtime fast-path;
- two-client concurrency;
- reconnect / visibility / polling recovery;
- 499 → 500 и server winner.

## Локальный Worker

```sh
npm run dev:site
```

Открыть:

```text
http://localhost:8787/?debugTiming=1
```

Wrangler получает `SUPABASE_URL` и публичный publishable key из `wrangler.jsonc`.
`SAND_WORKER_SECRET` объявлен как required secret и должен приходить из Cloudflare
Secrets (или из локального `.dev.vars`, который игнорируется git). Service-role/DB
credentials Worker не использует.

## Deploy

Перед production:

```sh
npm run deploy:check
npx wrangler whoami
```

Не выполнять production deploy до завершения staged rollout 002 → Worker/privacy client → 004 → 005 → new Worker → 006.

Документация:
- Supabase Postgres Changes / column selection
- Supabase column-level privileges
- Cloudflare Workers static assets selective Worker routing
