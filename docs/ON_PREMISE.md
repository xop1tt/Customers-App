# Свой сервер (On-Premise) и переезд к другому провайдеру

Технический документ (ADR-108). Почему это возможно — [MULTI_TENANCY.md §6](MULTI_TENANCY.md): вся бизнес-логика и
права — в SQL-функциях и RLS PostgreSQL, Supabase Storage не используется, Realtime и `pg_net` необязательны.

## 1. Что доказано автоматически

Облачные тесты (`supabase/tests`, 436 проверок, включая изоляцию организаций) проходят на **чистом PostgreSQL 16 без
Supabase** с тремя открытыми серверами:

| Компонент | Что это | Лицензия |
|---|---|---|
| PostgreSQL 16 | основная база, все миграции `supabase/migrations` | PostgreSQL |
| Supabase Auth (GoTrue) v2.180 | учётные записи, JWT; сам создаёт схему `auth` | MIT |
| PostgREST v13 | REST и RPC для приложения, без состояния | MIT |
| Deno 2.5 | функции писем, удаления учётной записи, обслуживания (`supabase/functions`) | MIT |

В CI (`cloud.yml`) Auth и PostgREST идут в Docker, в контейнере разработки — готовыми бинарниками:

```bash
# бинарники из релизов GitHub (supabase/auth, PostgREST/postgrest) и deno — в одну папку
export STACK_BIN=/var/tmp/stackbin DENO=$STACK_BIN/deno/node_modules/.bin/deno
supabase/tests/stack/up.sh        # роли, Auth, все миграции с нуля, PostgREST, функции
source supabase/tests/stack/env.sh && python -m pytest supabase/tests
supabase/tests/stack/down.sh
```

Тестовый стенд **не** рабочий сервер: в `env.sh` известные всем секреты, а `gateway.ts` — тестовый шлюз
(принимает подменный IP из заголовка). Для настоящего сервера — §2 или §3.

## 2. Вариант А: самостоятельный Supabase (рекомендуется)

Открытая сборка Supabase в Docker на своём Linux-сервере: тот же Auth, PostgREST, Realtime и Edge Functions, что
в облаке, поэтому приложение и миграции работают без изменений. Порядок (по
supabase.com/docs/guides/self-hosting/docker, проверено 2026-12-08):

1. Сервер Linux с Docker, домен и TLS (обратный прокси, например Caddy, на порт шлюза 8000).
2. Сборка Supabase:
   ```bash
   git clone --depth 1 --branch self-hosted/v0.8.6 https://github.com/supabase/supabase
   mkdir supabase-project && cp -rf supabase/docker/. supabase-project
   cd supabase-project && cp .env.example .env
   sh utils/generate-keys.sh && sh utils/add-new-auth-keys.sh
   ```
   В `.env` задать `SUPABASE_PUBLIC_URL`, `API_EXTERNAL_URL`, `SITE_URL=leadgenerator://auth/callback`,
   `POSTGRES_PASSWORD`, `DASHBOARD_PASSWORD`, SMTP (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`,
   `SMTP_ADMIN_EMAIL`, `SMTP_SENDER_NAME`). Запуск: `sh run.sh start`.
3. Схема CRM: применить миграции по порядку (первый раз — на пустую базу):
   ```bash
   for f in supabase/migrations/*.sql; do psql "$DB_URL" -v ON_ERROR_STOP=1 -q -f "$f"; done
   ```
   или `supabase db push --db-url "$DB_URL"` (тогда история миграций ведётся как в облаке, `supabase/scripts/migrate.sh`).
4. Функции: скопировать `supabase/functions/*` в `volumes/functions/`, задать их секреты (docs/cloud-setup.md:
   `SEND_EMAIL_HOOK_SECRET`, `CRON_SECRET`, SMTP), `sh run.sh recreate functions`; включить хук отправки писем Auth
   на `send-email`, как в облаке.
5. Приложение: собрать с `SUPABASE_URL=https://<домен>` и публичным ключом (`sb_publishable_…` или JWT с ролью
   `anon`; секретный ключ приложение отвергает, `CloudConfig::is_public_key`).
6. Резервные копии: `pg_dump` по расписанию (docs/BACKUP.md), их нет «из коробки».

## 3. Вариант Б: без Supabase вообще

PostgreSQL + Auth + PostgREST + Deno, как в §1, но с настоящими секретами и своим шлюзом:

* роли из `supabase/tests/stack/init-roles.sql` с **новыми паролями** (`alter role authenticator password …`,
  `alter role supabase_auth_admin password …`);
* Auth с переменными как в `up.sh` (`GOTRUE_JWT_SECRET` — случайные ≥ 32 символа, реальный SMTP и `API_EXTERNAL_URL`);
* PostgREST: `PGRST_DB_SCHEMAS=public`, `PGRST_DB_ANON_ROLE=anon`, тот же JWT-секрет; несколько копий за
  балансировщиком — состояния у него нет;
* шлюз (Caddy/nginx) с TLS: `/auth/v1/*` → Auth, `/rest/v1/*` → PostgREST, `/functions/v1/<fn>` → Deno-сервер
  функций; проверка заголовка `apikey` и передача IP клиента в `x-forwarded-for`. Такого шлюза в репозитории
  пока нет — это работа пакета «свой сервер»;
* Realtime не нужен: без него приложение узнаёт о новых данных опросом.

## 4. Другой облачный провайдер PostgreSQL

Любой управляемый PostgreSQL 15+ с правом создавать роли (расширения не обязательны: стенд работает на голом PostgreSQL, `pgcrypto` и `pg_net` нужны только для подписи событий коннекторов): миграции, Auth и PostgREST
те же, что в §3. Данные переносятся `pg_dump`/`pg_restore` схем `public`, `private` и `auth` (пароли пользователей —
хеши bcrypt в `auth.users`, переносятся вместе с ними).

## 5. Что ещё не сделано

* Выбор сервера в самом приложении (сейчас адрес встраивается при сборке) и мастер установки сервера —
  пакет «свой сервер» (решение Maksim 2026-11-22, план — память проекта).
* Рабочий шлюз для варианта Б (§3).
* Ни один вариант ещё не разворачивался на реальном сервере: проверены только миграции и API на стенде.
