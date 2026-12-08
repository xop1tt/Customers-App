#!/bin/bash
# Учёт и применение миграций рабочего проекта (workflow migrate.yml, docs/MIGRATIONS.md).
# Использование: DB_URL=… supabase/scripts/migrate.sh status|push|register
# DB_URL — строка подключения Session pooler; в журнал не выводится.
set -euo pipefail
cd "$(dirname "$0")/../.."
ACTION="${1:-status}"
CLI="npx --yes ${SUPABASE_CLI:-supabase@2.122.1}"

versions() { ls supabase/migrations/*.sql | xargs -n1 basename | cut -d_ -f1; }
# Последняя миграция, применённая вручную до пакета A2 (read-only проверка рабочего проекта 2026-11-11).
# register записывает в историю только миграции до неё включительно: более новые применяет push.
MANUAL_UNTIL=20261111100000

applied_versions() {
  # Версии из истории CLI, по одной в строке (пусто, если истории нет).
  psql "$DB_URL" -At -v ON_ERROR_STOP=1 -c \
    "select case when to_regclass('supabase_migrations.schema_migrations') is null then ''
             else (select coalesce(string_agg(version, E'\\n' order by version), '') from supabase_migrations.schema_migrations) end"
}

# Сверка истории рабочего проекта с файлами перед push. Отказ, если:
#  * история пуста — db push применил бы все миграции заново (нужен register);
#  * в истории есть версия, которой нет в репозитории — база новее этой ветки или её меняли в обход;
#  * файл старее последней записанной версии отсутствует в истории — его, скорее всего, применили вручную
#    (SQL Editor) или пропустили; db push молча применил бы его не по порядку.
# Иначе печатает ждущие миграции (новее последней записанной).
check_history() {
  local applied local_list unknown gaps last
  applied="$(applied_versions | sed '/^$/d' | sort -u)"
  if [[ -z "$applied" ]]; then
    echo "::error::История миграций пуста: сначала запустите action=register (один раз), иначе db push применит все миграции заново."
    return 1
  fi
  local_list="$(versions | sort -u)"
  unknown="$(comm -23 <(echo "$applied") <(echo "$local_list"))"
  if [[ -n "$unknown" ]]; then
    echo "::error::В истории рабочего проекта есть миграции, которых нет в репозитории: $(echo "$unknown" | tr '\n' ' ')— запускайте Migrate из актуального main."
    return 1
  fi
  last="$(echo "$applied" | tail -n 1)"
  gaps="$(comm -13 <(echo "$applied") <(echo "$local_list") | awk -v m="$last" '$1 < m')"
  if [[ -n "$gaps" ]]; then
    echo "::error::Миграции старее последней применённой ($last) не записаны в истории: $(echo "$gaps" | tr '\n' ' ')— проверьте схему read-only запросом и запишите их через migration repair (docs/MIGRATIONS.md), push их не применит."
    return 1
  fi
  PENDING="$(comm -13 <(echo "$applied") <(echo "$local_list"))"
  return 0
}

applied_count() {
  # История CLI: supabase_migrations.schema_migrations. Нет схемы — истории нет.
  psql "$DB_URL" -At -v ON_ERROR_STOP=1 -c \
    "select case when to_regclass('supabase_migrations.schema_migrations') is null then 0
             else (select count(*) from supabase_migrations.schema_migrations) end"
}

case "$ACTION" in
  status)
    $CLI migration list --db-url "$DB_URL"
    ;;
  push)
    check_history
    if [[ -z "$PENDING" ]]; then
      echo "Новых миграций нет: история совпадает с репозиторием."
      exit 0
    fi
    echo "Ждут применения: $(echo "$PENDING" | tr '\n' ' ')"
    $CLI db push --db-url "$DB_URL" --dry-run
    $CLI db push --db-url "$DB_URL"
    $CLI migration list --db-url "$DB_URL"
    ;;
  register)
    if [[ "$(applied_count)" != "0" ]]; then
      echo "::error::История уже есть — register нужен только один раз. Используйте status или push."
      exit 1
    fi
    # Все файлы применены вручную до пакета A2 (проверено read-only запросом 2026-11-11, docs/MIGRATIONS.md).
    # shellcheck disable=SC2046
    $CLI migration repair --status applied $(versions | awk -v m="$MANUAL_UNTIL" '$1 <= m') --db-url "$DB_URL"
    $CLI migration list --db-url "$DB_URL"
    ;;
  *)
    echo "Нужно: status | push | register"; exit 2 ;;
esac
