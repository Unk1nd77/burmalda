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

Privacy rollout специально разбит на две миграции.

### 002_privacy_hardening.sql — additive phase

Добавляет `list_public_grains`, но **ещё не отзывает** старый SELECT на `grains`.

Поэтому 002 можно применить до нового frontend/Worker без поломки текущего production
клиента.

### 003_restrict_grain_columns.sql — restrictive phase

Убирает table-level SELECT и возвращает authenticated только column-level SELECT на:

```text
id, round_id, number, nickname, created_at
```

Применять 003 **только после** того, как Worker/privacy-клиент уже развернут и проверен.
Иначе старый frontend, который ещё читает `user_id/request_id`, перестанет проходить
reconciliation.

Не объединять 002 и 003 в один production cutover.

## Baseline: замер до Worker

Перед применением 002/003 сохранить baseline на текущем `main`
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

Создать safe read contract, не меняя старые privileges.

### 3. Развернуть Worker/privacy branch

Worker route:

```text
POST /api/throw-grain
```

Принимает только:

```json
{ "request_id": "<uuid>" }
```

и Bearer JWT текущей Supabase session.

Проверить:

- throw идёт через `/api/throw-grain`;
- direct browser call к Supabase `throw_grain` приложением больше не используется;
- replay того же request_id остаётся идемпотентным;
- два браузера получают Realtime;
- history / «Мои» работают через `is_mine`;
- новые замеры RPC → UI и Realtime → UI.

### 4. Только после проверки применить 003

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

После 003 повторно проверить Realtime, reconnect, reload и polling fallback.

### 5. Только затем merge / production / domain

Домен и публичный запуск делать после:

- baseline сохранён;
- Worker-path проверен;
- 003 применён;
- sensitive columns недоступны;
- regression suite зелёный.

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
Приватных Supabase credentials в Worker не требуется.

## Deploy

Перед production:

```sh
npm run deploy:check
npx wrangler whoami
```

Не выполнять production deploy до завершения staged rollout 002 → Worker client → 003.

Документация:
- Supabase Postgres Changes / column selection
- Supabase column-level privileges
- Cloudflare Workers static assets selective Worker routing
