#!/usr/bin/env bash
# Поднимает локальный тестовый стенд: PostgreSQL (уже запущенный), Supabase Auth и PostgREST
# в Docker (или бинарниками из $STACK_BIN), функции и шлюз в Deno, тестовый SMTP. Облачный Supabase не используется.
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$STACK_DIR"
mkdir -p "$STACK_MAIL_DIR" .run

psql -v ON_ERROR_STOP=1 -q -d postgres -c "drop database if exists $STACK_DB with (force)" -c "create database $STACK_DB"
psql -v ON_ERROR_STOP=1 -q -d "$STACK_DB" -f init-roles.sql

# Auth: в Docker (CI) или бинарником из $STACK_BIN, если он задан (без Docker: контейнер разработки и
# свой сервер, docs/ON_PREMISE.md). Переменные одни и те же.
auth_env() {
  printf '%s\n' \
    GOTRUE_API_HOST=127.0.0.1 \
    PORT=9999 \
    API_EXTERNAL_URL="$SUPABASE_URL/auth/v1" \
    GOTRUE_DB_DRIVER=postgres \
    "DATABASE_URL=postgres://supabase_auth_admin:auth_admin@$PGHOST:$PGPORT/$STACK_DB?search_path=auth" \
    GOTRUE_SITE_URL=leadgenerator://auth/callback \
    "GOTRUE_URI_ALLOW_LIST=leadgenerator://auth/**" \
    GOTRUE_JWT_SECRET="$JWT_SECRET" \
    GOTRUE_JWT_EXP="${STACK_JWT_EXP:-3600}" \
    GOTRUE_JWT_AUD=authenticated \
    GOTRUE_JWT_ADMIN_ROLES=service_role \
    GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated \
    GOTRUE_DISABLE_SIGNUP=false \
    GOTRUE_EXTERNAL_EMAIL_ENABLED=true \
    GOTRUE_MAILER_AUTOCONFIRM=false \
    GOTRUE_MAILER_SECURE_EMAIL_CHANGE_ENABLED=true \
    GOTRUE_MAILER_OTP_EXP=3600 \
    GOTRUE_MAILER_OTP_LENGTH=6 \
    GOTRUE_HOOK_SEND_EMAIL_ENABLED=true \
    GOTRUE_HOOK_SEND_EMAIL_URI="$SUPABASE_URL/functions/v1/send-email" \
    GOTRUE_HOOK_SEND_EMAIL_SECRETS="$SEND_EMAIL_HOOK_SECRET" \
    GOTRUE_PASSWORD_MIN_LENGTH=8 \
    "GOTRUE_PASSWORD_REQUIRED_CHARACTERS=abcdefghijklmnopqrstuvwxyz:ABCDEFGHIJKLMNOPQRSTUVWXYZ:0123456789" \
    GOTRUE_SMTP_MAX_FREQUENCY=1s \
    GOTRUE_RATE_LIMIT_EMAIL_SENT=1000 \
    GOTRUE_RATE_LIMIT_HEADER=X-Forwarded-For \
    GOTRUE_RATE_LIMIT_TOKEN_REFRESH="${STACK_RATE_LIMIT_TOKEN:-150}" \
    GOTRUE_RATE_LIMIT_VERIFY="${STACK_RATE_LIMIT_VERIFY:-1000}" \
    GOTRUE_SECURITY_REFRESH_TOKEN_ROTATION_ENABLED=true \
    GOTRUE_SECURITY_REFRESH_TOKEN_REUSE_INTERVAL=0 \
    ;
}
docker_stop() { command -v docker >/dev/null && docker rm -f lg-gotrue lg-rest >/dev/null 2>&1 || true; }
if [ -n "${STACK_BIN:-}" ]; then
  pkill -f "$STACK_BIN/auth" 2>/dev/null || true
  pkill -f "$STACK_BIN/postgrest" 2>/dev/null || true
  mapfile -t AE < <(auth_env)
  # Auth ищет свои миграции схемы auth в ./migrations рядом с бинарником (так он лежит в архиве релиза).
  (cd "$STACK_BIN" && exec env "${AE[@]}" nohup "$STACK_BIN/auth") > .run/auth.log 2>&1 &
else
  docker_stop
  mapfile -t AE < <(auth_env)
  DOCKER_ENV=(); for e in "${AE[@]}"; do DOCKER_ENV+=(-e "$e"); done
  docker run -d --name lg-gotrue --network host "${DOCKER_ENV[@]}" "$GOTRUE_IMAGE" >/dev/null
fi

for i in $(seq 1 60); do curl -sf http://127.0.0.1:9999/health >/dev/null && break; sleep 1; done
curl -sf http://127.0.0.1:9999/health >/dev/null || { if [ -n "${STACK_BIN:-}" ]; then tail -30 .run/auth.log; else docker logs lg-gotrue | tail -30; fi; exit 1; }

# Миграции проекта — после того, как Auth создал схему auth.
for f in "$REPO_ROOT"/supabase/migrations/*.sql; do
  PGOPTIONS='--client-min-messages=warning' psql -v ON_ERROR_STOP=1 -q -d "$STACK_DB" -f "$f"
done

REST_ENV=(PGRST_DB_URI="postgres://authenticator:authenticator@$PGHOST:$PGPORT/$STACK_DB" PGRST_DB_SCHEMAS=public PGRST_DB_ANON_ROLE=anon PGRST_JWT_SECRET="$JWT_SECRET" PGRST_SERVER_PORT=54330 PGRST_SERVER_HOST=127.0.0.1)
if [ -n "${STACK_BIN:-}" ]; then
  env "${REST_ENV[@]}" nohup "$STACK_BIN/postgrest" > .run/rest.log 2>&1 &
else
  DOCKER_ENV=(); for e in "${REST_ENV[@]}"; do DOCKER_ENV+=(-e "$e"); done
  docker run -d --name lg-rest --network host "${DOCKER_ENV[@]}" "$POSTGREST_IMAGE" >/dev/null
fi

pkill -f "smtp_sink.py" 2>/dev/null || true
pkill -f "stack/gateway.ts" 2>/dev/null || true
nohup python3 smtp_sink.py "$STACK_MAIL_DIR" 2525 > .run/smtp.log 2>&1 &
LEADGEN_INTERNAL_URL="$SUPABASE_URL" nohup "$DENO" run --allow-net --allow-env "$STACK_DIR/gateway.ts" > .run/gateway.log 2>&1 &

for i in $(seq 1 60); do
  curl -sf "http://127.0.0.1:54330/" -H "apikey: x" >/dev/null 2>&1 && \
  curl -s -o /dev/null "$SUPABASE_URL/functions/v1/nope" && break
  sleep 1
done
echo "stack is up: $SUPABASE_URL"
