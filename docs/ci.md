# CI, Dependabot и автослияние

Описание того, что проверяется в каждом PR, как обновляются зависимости и что нужно включить в настройках GitHub.

## Workflow

| Файл | Когда запускается | Что делает |
| --- | --- | --- |
| `desktop.yml` | PR в любую ветку, push в `main` по путям `desktop/**` (кроме `*.md`) | Интерфейс (типы, тесты, release-check, сборка) — при любом изменении в `desktop/`. Только если менялось ядро (`desktop/src-tauri/**`, `supabase/migrations/**`, сам workflow): Rust на Ubuntu и Windows (`cargo test --locked`, на Ubuntu ещё `cargo fmt --check`, `cargo clippy -D warnings`, `cargo deny` и проверка актуальности `Cargo.lock`) и, параллельно, сборка Windows (exe). Задач на macOS в PR нет (ADR-114): код под macOS компилирует только сборка релиза `release.yml`. Итог: проверка **Desktop gate**. |
| `cloud.yml` | то же для `supabase/**`, облачного модуля, веб-слоя и зависимостей npm (`desktop/package*.json`) | Миграции, функции и клиент на одноразовом стенде. Итог: **Cloud gate**. |
| `tests.yml` | каждый PR и push в `main` | Проверки репозитория на Python (workflow, release-check, иконки, миграции, гигиена). Проверка называется `test`. |
| `codeql.yml` | каждый PR, push в `main`, раз в неделю | Статический анализ: actions, python, javascript-typescript, rust. Все языки в каждом PR: правило «Code scanning» в защите `main` ждёт результата CodeQL для каждого коммита, пропуск языка блокирует слияние. |
| `secret-scan.yml` | каждый PR, push в `main`, раз в неделю, вручную | gitleaks: в PR — все коммиты PR, в `main` и по расписанию — вся история всех веток. Значения в журнале скрыты. Исключения только для тестовых заглушек (`.gitleaks.toml`); в PR действуют исключения из `main`, чтобы PR не мог разрешить себе утёкший секрет. Проверка **Secret scan**. |
| `dependency-review.yml` | каждый PR | Блокирует PR с новой зависимостью с известной уязвимостью (high и выше). Проверка называется `review`. |
| `dependabot-automerge.yml` | PR от Dependabot | Включает автослияние по политике ниже. Сам ничего не сливает. |
| `e2e.yml` | PR с изменениями собранного приложения в `desktop/**` (документация, `*.test.ts(x)` и снимки не в счёт), push в `main`, по понедельникам 03:23 UTC, вручную (галочка `live`) | Приёмочные сценарии на настоящем приложении (Tauri, признак `e2e`) на Windows (macOS убран, ADR-114), сверка с эталонами; в еженедельном прогоне ещё настоящая сеть (сценарии, зависящие от подменённого сервера, там пропускаются). Итог: **E2E gate** (необязательная, пока не стабилизируется). docs/E2E.md. |
| `release.yml` | вручную или по тегу `v*` (кроме `v*-*`) | Единственный workflow, который публикует Stable-релиз; задача `publish` ждёт подтверждения в окружении `production`. PR и Dependabot его не запускают. |
| `wiki.yml` | push в `main` по путям `wiki/**` | Публикация wiki. |
| `maintenance.yml` | каждый день 03:41 UTC, вручную | Очистка облачной базы через Edge Function `maintenance` (docs/MAINTENANCE.md). Нужны переменная `SUPABASE_URL` и секрет `CRON_SECRET`; без них пропускается. |
| `cloud-backup.yml` | каждый день 02:23 UTC, вручную | Снимок облачной базы (`supabase/cloud-backup/backup.py`), проверка восстановления на чистом PostgreSQL 17 со сверкой строк, шифрование gpg, артефакт на 90 дней. Нужны секреты `SUPABASE_DB_URL`, `BACKUP_PASSPHRASE` (docs/BACKUP.md). Только читает базу. |
| `migrate.yml` | только вручную из `main` | `status` / `push` / `register` миграций рабочего проекта: стенд и `test_migrations.py`, затем подтверждение в окружении `database` и Supabase CLI (`supabase/scripts/migrate.sh`). docs/MIGRATIONS.md. |

**Почему «gate».** У `desktop.yml` и `cloud.yml` нет фильтра путей на уровне workflow: его заменяет задача `changes`. Если PR не трогает `desktop/` (например, обновление pip), тяжёлые задачи пропускаются, а `Desktop gate` всё равно сообщает «успех». Иначе обязательная проверка висела бы в ожидании и PR нельзя было бы слить. Пропущенные матричные задачи отображаются с неразвёрнутым именем, поэтому обязательными делают именно gate, а не отдельные задачи матрицы.

Все workflow используют `permissions: contents: read`; повышенные права только в задачах `release.yml/publish`, `wiki.yml/publish`, `codeql.yml/analyze` и `dependabot-automerge.yml/automerge`. Секреты нужны `release.yml` и облачным `maintenance.yml`, `cloud-backup.yml`, `migrate.yml`; PR из форков их не получают. `pull_request_target` используется один раз (автослияние), код PR там не скачивается и не запускается. Действия закреплены полными SHA, это проверяет `tests/test_workflows.py`. Устаревшие запуски PR отменяются (`concurrency`).

## Dependabot

Экосистемы: `github-actions` (`/`), `npm` (`/desktop`), `cargo` (`/desktop/src-tauri`), `pip` (`/` и `/supabase/tests`). npm и Cargo — раз в неделю по понедельникам в 06:00 по Москве, Actions и pip — раз в месяц; не больше 5 открытых PR на экосистему (3 для pip). `cooldown`: новая версия предлагается не раньше чем через 3 дня (patch), 7 (minor), 14 (major) после выхода (у Actions — 7 дней для всех) — защита от сломанных и вредоносных релизов; на security-обновления не действует. Обновления сгруппированы:

* Actions: одна группа minor и patch.
* npm: `tauri-js` (`@tauri-apps/*`, любые версии), `npm-dev`, `npm-prod` (minor и patch).
* Cargo: `tauri-rust` (`tauri`, `tauri-*`, `wry`, `tao`), `storage-crypto` (`rusqlite`, `sha2`, `hmac`, `pbkdf2`, `rand`…), остальное minor и patch одной группой.
* pip: одна группа minor и patch.
* Security-обновления идут отдельными группами `*-security`, вне расписания и лимита.
* `@types/node` major игнорируется: типы должны совпадать с Node 22 из CI.

Major-обновления вне групп приходят отдельными PR. Зависимости Deno функций Supabase (`supabase/functions/deno.lock`) Dependabot не обновляет, их меняют вручную.

## Политика автослияния Dependabot

Автослияние включается, только если одновременно: PR создан `dependabot[bot]` из этого же репозитория, не черновик, в нём один коммит Dependabot с блоком `updated-dependencies`, и в `main` настроены обязательные проверки (иначе GitHub слил бы PR сразу).

Сливаются все обновления Dependabot (решение Maksim 2026-12-24, ADR-112, как в HR-Assistant): patch, minor и major, включая Tauri, базу данных, криптографию и TLS. Защита — обязательные проверки `main` (сборка, типы, тесты ядра на Ubuntu и Windows, E2E): упала проверка — PR остаётся открытым. macOS в проверках PR нет (ADR-114): обновление, которое ломает только macOS, вольётся и проявится при сборке релиза. Обновления npm запускают и стенд `cloud.yml`: веб-тесты на нём работают в jsdom и vitest (ADR-113).

Только вручную — PR без данных об обновлении: в нём больше одного коммита (кто-то дописал ветку) или коммит не от `dependabot[bot]`.

Если после нового коммита PR перестал подходить, ранее включённое автослияние снимается. Слияние происходит только после зелёных обязательных проверок; security-обновления проходят те же проверки. Релиз автослиянием не публикуется: `release.yml` запускается только вручную или тегом.

## Что нужно включить в настройках GitHub

Эти настройки сделать из workflow нельзя, они в **Settings** репозитория.

1. **General → Pull Requests**: включить *Allow auto-merge*; по желанию включить *Automatically delete head branches*.
2. **Rules → Rulesets → New branch ruleset** (или Branches → Add branch protection rule) для `main`, Enforcement *Active*:
   * *Restrict deletions* и *Block force pushes*;
   * *Require a pull request before merging* (запрет прямого push);
   * *Require status checks to pass* (без *Require branches to be up to date*: иначе каждый следующий PR Dependabot ждёт ручного «Update branch» и автослияние встаёт; push в `main` всё равно перепроверяет итог), обязательные проверки:
     `Desktop gate`, `Cloud gate`, `test`, `review`, `Secret scan`, `Analyze (actions)`, `Analyze (python)`, `Analyze (javascript-typescript)`, `Analyze (rust)`;
   * *Require conversation resolution before merging*;
   * не добавлять ботов и Dependabot в *Bypass list*, а в классической защите включить *Do not allow bypassing the above settings*.
   Merge при конфликтах и при красных проверках GitHub блокирует сам, как только включены обязательные проверки.
3. **Code security**: включить *Dependabot alerts* и *Dependabot security updates*; *Code scanning → default setup* оставить выключенным (его заменяет `codeql.yml`).
4. **Actions → General**: *Workflow permissions* = *Read repository contents* и *Allow GitHub Actions to create and approve pull requests* выключено; *Fork pull request workflows* = *Require approval for first-time contributors*.
5. После включения защиты один раз открыть любой PR, дождаться запуска проверок и только тогда выбирать их в списке обязательных (GitHub предлагает только те имена, которые уже встречались).

## Ограничения

* Раньше `dependabot-automerge.yml` был привязан к старому имени репозитория `xop1tt/Customers-App` и не срабатывал; теперь проверяется владелец, а не имя.
* С 2026-12-08 настройки Actions разрешают только действия GitHub (`actions/*`, `github/*`). `dependabot-automerge.yml` использовал `dependabot/fetch-metadata` и с тех пор не запускался (startup_failure), автослияние не включалось ни разу. Теперь данные об обновлении берутся из блока `updated-dependencies` в сообщении коммита Dependabot, без сторонних действий; `tests/test_workflows.py` проверяет, что в workflow только действия GitHub (ADR-112).
* Работа workflow на GitHub проверяется только реальными запусками: локально проверены синтаксис, политика автослияния и условия `tests/test_workflows.py`.
* В `main` могла остаться устаревшая конфигурация CodeQL `swift` от старого Swift-приложения: сообщение «1 configuration not found» безвредно, отдельная проверка для Swift не нужна.
