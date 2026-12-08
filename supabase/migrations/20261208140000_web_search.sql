-- Веб-версия, пакет W2 (ADR-109, ADR-110, docs/WEB.md): серверный поиск по подстроке и сводка CRM одной RPC.
--
-- 1. Поиск. Браузер не держит копию данных, поэтому поиск выполняет база. Поле `search_text` — вычисляемое поле
--    PostgREST (функция от строки таблицы): текст полей поиска записи одной строкой в нижнем регистре, включая
--    телефоны (как записаны и только цифрами) и почту. Веб ищет `search_text=ilike.*текст*` — подстрокой, в том
--    числе по части телефона или адреса почты (раньше массивы искались только точным совпадением элемента).
--    Индекс GIN pg_trgm по тому же выражению: поиск по 200 000 компаний — миллисекунды, без полного перебора.
--    Права не меняются: функция вызывается внутри обычного запроса к таблице, и RLS отбирает строки как раньше.
--    `select=*` вычисляемое поле не возвращает, поэтому синхронизация приложения его не видит.
-- 2. Сводка `crm_stats(p_workspace)`: счётчики записей, открытые и просроченные задачи, открытые сделки по этапам
--    и валютам — одним запросом с одной проверкой членства. security invoker: каждая цифра считается по строкам,
--    которые пользователю разрешено видеть (RLS, видимость роли), поэтому сводка не раскрывает чужих записей.
--
-- Только добавление (расширение, функции, индексы); повторное применение безопасно; прежние версии приложения
-- работают как раньше (expand/contract).

create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;
-- В облаке Supabase схема extensions уже открыта ролям; на своём сервере и стенде — открываем (только если нужно,
-- чтобы не требовать права выдачи на чужую схему).
do $$
begin
    if not has_schema_privilege('authenticated', 'extensions', 'usage') then
        grant usage on schema extensions to anon, authenticated, service_role;
    end if;
end;
$$;

-- Склейка частей в одну строку поиска. immutable: результат зависит только от аргумента (нужно для индекса).
-- Без set search_path: функция не security definer, все имена указаны со схемой.
create or replace function private.crm_search_blob(parts text[])
returns text
language sql
immutable
parallel safe
as $$ select pg_catalog.lower(pg_catalog.array_to_string(parts, ' ')) $$;
revoke all on function private.crm_search_blob(text[]) from public, anon;
grant execute on function private.crm_search_blob(text[]) to authenticated, service_role;

-- Телефоны «как записаны» и только цифрами: «+7 (916) 123-45-67» находится и по «916123», и по «123-45».
create or replace function private.crm_phones_blob(phones text[])
returns text
language sql
immutable
parallel safe
as $$
    select pg_catalog.array_to_string(phones, ' ') || ' '
        || pg_catalog.array_to_string(array(select pg_catalog.regexp_replace(p, '[^0-9]', '', 'g') from pg_catalog.unnest(phones) p), ' ')
$$;
revoke all on function private.crm_phones_blob(text[]) from public, anon;
grant execute on function private.crm_phones_blob(text[]) to authenticated, service_role;

create or replace function public.search_text(r public.companies)
returns text language sql immutable parallel safe
as $$ select private.crm_search_blob(array[r.name, r.legal_name, r.inn, r.domain, r.website, r.address, r.industry,
                                           private.crm_phones_blob(r.phones), pg_catalog.array_to_string(r.emails, ' ')]) $$;

create or replace function public.search_text(r public.contacts)
returns text language sql immutable parallel safe
as $$ select private.crm_search_blob(array[r.full_name, r.position,
                                           private.crm_phones_blob(r.phones), pg_catalog.array_to_string(r.emails, ' ')]) $$;

create or replace function public.search_text(r public.crm_leads)
returns text language sql immutable parallel safe
as $$ select private.crm_search_blob(array[r.title, r.person_name, r.company_name,
                                           private.crm_phones_blob(r.phones), pg_catalog.array_to_string(r.emails, ' ')]) $$;

create or replace function public.search_text(r public.deals)
returns text language sql immutable parallel safe
as $$ select private.crm_search_blob(array[r.title, r.lost_reason]) $$;

create or replace function public.search_text(r public.tasks)
returns text language sql immutable parallel safe
as $$ select private.crm_search_blob(array[r.title, r.description]) $$;

revoke all on function public.search_text(public.companies) from public, anon;
revoke all on function public.search_text(public.contacts) from public, anon;
revoke all on function public.search_text(public.crm_leads) from public, anon;
revoke all on function public.search_text(public.deals) from public, anon;
revoke all on function public.search_text(public.tasks) from public, anon;
grant execute on function public.search_text(public.companies) to authenticated, service_role;
grant execute on function public.search_text(public.contacts) to authenticated, service_role;
grant execute on function public.search_text(public.crm_leads) to authenticated, service_role;
grant execute on function public.search_text(public.deals) to authenticated, service_role;
grant execute on function public.search_text(public.tasks) to authenticated, service_role;

create index if not exists companies_search_trgm on public.companies using gin (public.search_text(companies) extensions.gin_trgm_ops);
create index if not exists contacts_search_trgm on public.contacts using gin (public.search_text(contacts) extensions.gin_trgm_ops);
create index if not exists crm_leads_search_trgm on public.crm_leads using gin (public.search_text(crm_leads) extensions.gin_trgm_ops);
create index if not exists deals_search_trgm on public.deals using gin (public.search_text(deals) extensions.gin_trgm_ops);
create index if not exists tasks_search_trgm on public.tasks using gin (public.search_text(tasks) extensions.gin_trgm_ops);

-- Сводка CRM для веб-версии. Счёт по видимым пользователю строкам (RLS), «сейчас» — время сервера.
create or replace function public.crm_stats(p_workspace uuid)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
    out jsonb;
begin
    if not private.is_member(p_workspace) then
        raise exception 'not a member' using errcode = '42501';
    end if;
    select jsonb_build_object(
        'companies', (select count(*) from public.companies where workspace_id = p_workspace and deleted_at is null and archived_at is null),
        'contacts', (select count(*) from public.contacts where workspace_id = p_workspace and deleted_at is null and archived_at is null),
        'crm_leads', (select count(*) from public.crm_leads where workspace_id = p_workspace and deleted_at is null and archived_at is null),
        'deals_open', (select count(*) from public.deals where workspace_id = p_workspace and deleted_at is null and archived_at is null and status = 'open'),
        'tasks_open', (select count(*) from public.tasks where workspace_id = p_workspace and deleted_at is null and archived_at is null
                           and status not in ('done', 'cancelled')),
        'tasks_overdue', (select count(*) from public.tasks where workspace_id = p_workspace and deleted_at is null and archived_at is null
                              and status not in ('done', 'cancelled') and due_at < now()),
        'deals_by_stage', coalesce((
            select jsonb_agg(jsonb_build_object('stage_id', s.stage_id, 'currency', s.currency, 'count', s.n, 'amount', s.amount)
                             order by s.stage_id, s.currency)
            from (select d.stage_id, d.currency, count(*) as n, coalesce(sum(d.amount), 0) as amount
                  from public.deals d
                  where d.workspace_id = p_workspace and d.deleted_at is null and d.archived_at is null and d.status = 'open'
                  group by d.stage_id, d.currency) s), '[]'::jsonb)
    ) into out;
    return out;
end;
$$;
revoke all on function public.crm_stats(uuid) from public, anon;
grant execute on function public.crm_stats(uuid) to authenticated;
