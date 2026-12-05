# Sand Jar

Небольшая многопользовательская демо-игра с общей банкой песка.

## Актуальная архитектура

```text
browser
  ├─ site/                 статический frontend
  ├─ Supabase Auth         anonymous session
  ├─ Supabase Realtime     live updates
  └─ POST /api/throw-grain
           ↓
       worker/             Cloudflare Worker gateway
           ↓
       Supabase RPC
           ↓
       PostgreSQL
```

- `site/` — единственный frontend, публикуемый Cloudflare.
- `worker/` — API gateway для изменяющих состояние команд.
- `supabase/migrations/` — история схемы БД; применённые миграции не удалять и не переигрывать.
- `tests/` — unit/integration/browser tests.
- `scripts/` — проверки репозитория перед deploy.

React/Vite/TypeScript в runtime не используются.

## Локальная разработка

```sh
npm ci
npm run dev
```

Сайт будет доступен через локальный Wrangler Worker.

## Проверки

```sh
npm run lint
npm run check:site
npm run test:site
npm run test:browser
npm run deploy:check
git diff --check
```

## Deploy

```sh
npx wrangler whoami
npm run deploy:site
```

Подробности по секретам, Supabase и production-проверкам:
[DEPLOY-SAND-JAR.md](./DEPLOY-SAND-JAR.md).

## Как ведётся работа

Проект ведёт один человек, но через pull request: от него зависят деньги и выкладка.

- Любое изменение — в короткой ветке `тема/что-делаем`, затем pull request в `main`; сливается только при зелёном CI,
  после слияния ветка удаляется.
- Выкладка в Cloudflare — только из `main` и только после того, как прошли тесты.
- Выпуск — аннотированный тег `vX.Y.Z` с описанием и Release на GitHub.
- Push, слияние и выкладка — только по команде владельца.
- Временные ветки и worktree после работы удаляются.
