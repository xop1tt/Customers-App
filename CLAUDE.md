# CLAUDE.md — правила работы в репозитории Customers

Customers — бесплатная CRM со встроенным поиском клиентов для Windows (macOS убран, ADR-115). Владелец и единственный разработчик —
Maksim (не программист); код пишет Claude Code. Отвечать и писать документацию — по-русски.

## 1. Что где

| Путь | Что |
|---|---|
| `desktop/src` | интерфейс: React + TypeScript (`app/` экраны, `state/` хранилище, `api/` вызовы ядра, веб-слой `api/web` (ADR-109) и демо-бэкенды `mock*.ts`, `lib/` чистая логика, `ui/` кит, `styles/` токены) |
| `desktop/src-tauri/src` | Rust-ядро `customers_lib`: `commands.rs` (тонкие команды) → `app/` (Core), `workspace/` (CRM, команды `ws_*`), `search/` (генератор лидов), `cloud/` (Auth, синхронизация, Realtime), `secrets.rs` (DPAPI), `db.rs`/`store.rs` (SQLCipher) |
| `supabase/migrations` | схема PostgreSQL: RLS, RPC, триггеры. Источник истины для прав и инвариантов CRM |
| `supabase/functions` | Edge Functions на Deno (письма, удаление аккаунта, неактивные аккаунты) |
| `supabase/tests` | pytest на одноразовом стенде Supabase (`supabase/tests/stack/up.sh`) |
| `tests/` | pytest-проверки репозитория: workflow, release-check, иконки, миграции, гигиена (генератор на Python удалён, ADR-051) |
| `docs/` | для разработки: ARCHITECTURE, DECISIONS (журнал ADR), ROADMAP, SECURITY_MODEL, TESTING, ci |
| `wiki/` | для пользователей, публикуется workflow `wiki.yml` |

Прочитать перед крупной задачей: `docs/ROADMAP.md`, `docs/DECISIONS.md`, `docs/ARCHITECTURE.md`.

## 2. Согласование (обязательно)

* Работа идёт пакетами из `docs/ROADMAP.md` по порядку, один пакет за раз. Новые функции вне списка не начинаются.
* Без явного «да» Maksim в треде задачи нельзя: слияние в `main`, публикация релиза, любые запросы на запись в рабочий
  проект Supabase (`ldbbbssoevprnrbhcnjy`), удаление данных пользователей, изменение бизнес-логики, прав,
  авторизации, лицензии, платные сервисы. Молчание и уточняющий вопрос — не согласие.
* Проект Supabase «Mirada» не трогать никогда.
* Запись в Supabase Maksim делает сам по инструкции (SQL Editor / Dashboard): подтверждения инструментов Supabase
  ему недоступны. Чтение (`select`, advisors, список таблиц) можно выполнять самому.
* Не делаем: мобильные приложения, Beta/Preview, AI-функции, enterprise-домены (ADR-033, 034, 039). Веб-версия
  делается пакетами W1–W5 (ADR-109, `docs/WEB.md`); её развёртывание и хостинг — только с «да» Maksim.
* Этап 3 «Бизнес-CRM в приложении» (ADR-053, пакеты G0–G8): только приложение. Не добавлять миграции, Edge Functions,
  новые столбцы, сущности и RPC; не давать Maksim шагов по Supabase. Исключение — пакеты веб-версии, на которые
  Maksim дал «да» (W2: миграция серверного поиска, ADR-110). `supabase/scripts/migrate.sh` исправлен (ADR-110):
  `push` отказывает при пустой истории, пропусках и неизвестных версиях и применяет только новые миграции.

## 3. Ветки и PR

* Ветка от `main`, PR в `main`. Прямой push в `main` запрещён; слияние — Maksim (Approve владельца кода + CodeQL).
* Из контейнера нельзя удалять ветки и пушить теги (403): об этом просить Maksim.
* Перед словами «PR готов» проверить, что CI зелёный: Maksim сливает быстро.

## 4. Проверки перед push

Из `desktop/` (нужен `npm ci`; `desktop/dist` должен существовать до сборки Rust — сначала `npm run build`):

| Что | Команда |
|---|---|
| типы, тесты интерфейса, ядро, release-check | `npm run check` |
| только интерфейс | `npm run typecheck && npm test` |
| веб-сборка | `npm run build:web` (→ `dist-web`; тесты веба на стенде — `docs/WEB.md` §5) |
| только ядро | `npm run test:core` |
| стиль Rust | `cargo fmt --check` и `cargo clippy --lib --bins -D warnings` (в `src-tauri`) |
| зависимости Rust | `cargo deny check` (в `src-tauri`, настройки `deny.toml`; в CI обязательно) |

Из корня: `python -m pytest` (проверки репозитория, `requirements-dev.txt`). Облачные тесты: `python -m pytest supabase/tests` при запущенном
стенде. В контейнере нет Docker: стенд поднимается без него (Postgres 16 + бинарники GoTrue/PostgREST/Deno в
`/var/tmp`, см. память проекта) или проверяется только в CI `cloud.yml`. Windows-код (DPAPI,
установщик) проверяется только в CI.

## 5. Тесты

* Тесты — эталон. Не отключать, не ослаблять, не удалять ради зелёного CI; SKIPPED ≠ PASS. Упал тест — чинить код.
* Новое поведение — новые тесты; старые меняются только если иначе нельзя подключить функцию, и без ослабления.
* CodeQL ругается на пароли-литералы в тестах: собирать их во время выполнения.
* `supabase/tests/test_sync_rls.py` ищет имя серверной роли в `desktop/scripts` — не писать его там буквально.

## 6. Миграции Supabase

* Только добавляющие: старые файлы в `supabase/migrations` не меняются, `drop function` запрещён тестом
  (`test_migrations.py`). Повторное применение должно быть безопасным (`if not exists`, `create or replace`).
* Каждая таблица `public` — `enable` + `force row level security`; security definer функции — `set search_path = ''`
  и проверка прав (`private.require_perm` / `private.is_member`); у `anon` нет прав на таблицы.
* Новая CRM-таблица подключается через `private.crm_attach(...)` (ADR-027).
* Порядок: стенд и CI зелёные → PR слит → Maksim запускает **Actions → Migrate → push** и подтверждает окружение
  `database` → проверка read-only запросом (docs/MIGRATIONS.md).
* Откат приложения не откатывает базу: схема должна работать с предыдущей версией клиента (expand/contract).

## 7. Кроссплатформенность и интерфейс

* Приложение только для Windows 10+ (ADR-115): код и сборки для macOS не добавлять. Linux — только для разработки и
  тестов (ядро на Ubuntu в CI), не выпускается. Масштабы Windows 100–200 % и минимальное окно
  880×560 должны работать.
* Дизайн Flat Dark: непрозрачные плоские поверхности, без стекла, размытия и градиентов. Цвета и размеры — токены
  `styles/tokens.css`. Тексты интерфейса — русские в коде, переводы по
  русской строке: `lib/i18n.en.ts` и `lib/locales/*.json`. Новый текст — сразу на все языки, иначе упадёт тест (docs/I18N.md, ADR-120).
* Существенные изменения интерфейса — сначала макеты на согласование (пакет C1).
* Демо в браузере: `npm run dev`, флаги URL `?team ?auth ?welcome ?cloud ?local ?update ?whatsnew ?reports ?splash` (`?splash=download`, `?splash=install` — этапы заставки обновления).

## 8. Релизы

* Версия берётся из тега `vX.Y.Z` (`release.yml`, ручной запуск или тег от Maksim); файлы между релизами не
  обязаны совпадать с версией релиза.
* Публикация ждёт подтверждения в окружении `production`. Сначала слияние исправления, потом релиз.
* Заметки релиза — `.github/release-notes/vX.Y.Z.md`, обязательны: без них и вне `main` `release.yml` не собирает (ADR-060).

## 9. Известные ловушки

* `tokio::spawn` на главном потоке без рантайма роняет приложение в release (`panic = abort`): использовать
  `shell::enter_async_runtime()`.
* GitHub Actions закреплены по полному SHA (`tests/test_workflows.py`); SHA узнавать через `git ls-remote`.
* Windows не даёт переименовать открытый файл SQLite.
* Обязательные проверки CI — агрегаторы `Desktop gate` и `Cloud gate`.

## 10. Definition of Done

Требование выполнено; тесты на новое поведение есть и зелёные локально и в CI; миграции проверены на стенде;
документация (`docs/`, при необходимости `wiki/`, ADR) обновлена; в отчёте Maksim — что сделано, что проверено,
что не проверено и почему, что нужно сделать ему.
