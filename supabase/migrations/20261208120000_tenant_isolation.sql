-- Изоляция организаций (Workspace = организация): исправление по матричному аудиту 2026-12-08 (ADR-108,
-- docs/MULTI_TENANCY.md, тест supabase/tests/test_tenant_isolation.py).
--
-- Журнал конфликтов public.sync_conflicts принимал прямую вставку (POST /rest/v1/sync_conflicts) со ссылкой
-- entity_type/entity_id на запись ДРУГОЙ организации: политика проверяла только членство в workspace_id строки.
-- Прочитать чужие данные так было нельзя, но в журнале организации B появлялась строка про запись организации A
-- с произвольными kept/lost — нарушение правила «ссылки только внутри своей организации», которое для всех
-- остальных таблиц держит private.check_ref. Теперь строка журнала ссылается только на запись своего Workspace.
--
-- Сервер (crm_push) пишет в журнал только записи того же Workspace, поэтому его поведение не меняется.
-- Только create or replace и замена политики; повторное применение безопасно, прежние версии приложения
-- работают как раньше (expand/contract: новых таблиц, столбцов и RPC нет).

create or replace function private.in_workspace(p_table text, p_id uuid, p_workspace uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
    ws uuid;
begin
    if p_id is null or p_workspace is null
       or not exists (select 1 from private.crm_entities e where e.entity = p_table) then
        return false;
    end if;
    execute format('select workspace_id from public.%I where id = $1', p_table) into ws using p_id;
    return ws is not distinct from p_workspace;
end;
$$;
revoke all on function private.in_workspace(text, uuid, uuid) from public, anon;
grant execute on function private.in_workspace(text, uuid, uuid) to authenticated;

drop policy if exists sync_conflicts_insert on public.sync_conflicts;
create policy sync_conflicts_insert on public.sync_conflicts for insert to authenticated
    with check (private.is_member(workspace_id)
                and (lost_by = (select auth.uid()) or kept_by = (select auth.uid()))
                and private.in_workspace(entity_type, entity_id, workspace_id));

-- ------------------------------------------------------------------ присутствие «Сейчас смотрят»
-- touch_presence сохраняла любой entity_id: участник организации B мог записать в её список присутствия id
-- сделки организации A, а коллеги по отделу видели id записей, скрытых от них областью роли (ADR-096).
-- Теперь запоминается только запись своего Workspace (иначе — просто «онлайн», без карточки), а в ответе
-- карточка коллеги показывается, только если вызывающий сам может её видеть. Формат ответа прежний.

create or replace function private.presence_entity_visible(p_workspace uuid, p_type text, p_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
    t text := coalesce(private.entity_table(p_type), case p_type when 'task' then 'tasks' end);
    r jsonb;
begin
    if t is null or p_id is null then
        return false;
    end if;
    execute format('select to_jsonb(x) from public.%I x where x.id = $1 and x.workspace_id = $2 and x.deleted_at is null', t)
        into r using p_id, p_workspace;
    return r is not null and private.can_see(p_workspace, (r ->> 'department_id')::uuid, (r ->> 'created_by')::uuid,
                                             (r ->> 'owner_id')::uuid, (r ->> 'assignee_id')::uuid);
end;
$$;
revoke all on function private.presence_entity_visible(uuid, text, uuid) from public, anon, authenticated;

create or replace function public.touch_presence(p_workspace uuid, p_entity_type text default null, p_entity_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    u uuid := private.uid();
begin
    perform private.require_perm(p_workspace, 'members.view');
    if not private.presence_entity_visible(p_workspace, p_entity_type, p_entity_id) then
        p_entity_type := null;
        p_entity_id := null;
    end if;
    insert into public.workspace_presence (workspace_id, user_id, entity_type, entity_id, seen_at)
    values (p_workspace, u, p_entity_type, p_entity_id, now())
    on conflict (workspace_id, user_id) do update
        set entity_type = excluded.entity_type, entity_id = excluded.entity_id, seen_at = excluded.seen_at;
    delete from public.workspace_presence where workspace_id = p_workspace and seen_at < now() - interval '1 day';
    return (
        select coalesce(jsonb_agg(jsonb_build_object(
            'user_id', pr.user_id, 'entity_type', case when v.ok then pr.entity_type end,
            'entity_id', case when v.ok then pr.entity_id end, 'seen_at', pr.seen_at
        ) order by pr.seen_at desc), '[]'::jsonb)
        from public.workspace_presence pr
        join public.workspace_members m on m.workspace_id = pr.workspace_id and m.user_id = pr.user_id and m.status = 'active'
        cross join lateral (select pr.entity_id is not null
                                   and private.presence_entity_visible(pr.workspace_id, pr.entity_type, pr.entity_id) as ok) v
        where pr.workspace_id = p_workspace and pr.seen_at > now() - interval '90 seconds'
    );
end;
$$;
revoke all on function public.touch_presence(uuid, text, uuid) from public, anon;
grant execute on function public.touch_presence(uuid, text, uuid) to authenticated;

-- ------------------------------------------------------------------ RLS по индексу: свои организации — первыми
-- Замер на стенде (1 000 000 компаний и 1 000 сотрудников в одной организации, docs/MULTI_TENANCY.md §7):
-- функции прав (can_see, has_perm) вычислялись для КАЖДОЙ строки таблицы. Запрос пользователя ЛЮБОЙ другой
-- организации к большой (`GET /rest/v1/companies?workspace_id=eq.<чужая>` или без фильтра) проходил весь
-- миллион строк дольше 120 с — один пользователь мог нагрузить общую базу для всех организаций.
-- Теперь каждая политика начинается с `workspace_id = any((select private.my_workspace_ids()))`: список
-- организаций пользователя вычисляется один раз на запрос, PostgreSQL берёт индекс (workspace_id, …) и
-- чужие организации даже не читает. Для ролей с областью «все» (ADR-096) проверка строки сводится к тому же
-- сравнению с массивом, функции видимости вызываются только для областей «свой отдел» и «только свои».
-- Смысл политик прежний (каждая прежняя проверка уже требовала активного членства): это проверяют все тесты
-- supabase/tests и test_tenant_isolation.py.

create or replace function private.my_workspace_ids()
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
    select coalesce(array_agg(m.workspace_id), '{}')
    from public.workspace_members m
    join public.workspaces w on w.id = m.workspace_id and w.deleted_at is null
    where m.user_id = (select auth.uid()) and m.status = 'active';
$$;
revoke all on function private.my_workspace_ids() from public, anon;
grant execute on function private.my_workspace_ids() to authenticated;

-- Организации, где пользователь видит все записи: есть records.view и область роли «все» (владелец — всегда).
create or replace function private.my_view_all_workspace_ids()
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
    select coalesce(array_agg(m.workspace_id), '{}')
    from public.workspace_members m
    join public.workspaces w on w.id = m.workspace_id and w.deleted_at is null
    join public.roles r on r.id = m.role_id
    join public.role_permissions rp on rp.role_id = m.role_id and rp.permission_key = 'records.view'
    left join public.role_scopes rs on rs.workspace_id = m.workspace_id and rs.role_id = m.role_id
    where m.user_id = (select auth.uid()) and m.status = 'active'
      and (r.rank >= 100 or coalesce(rs.scope, 'all') = 'all');
$$;
revoke all on function private.my_view_all_workspace_ids() from public, anon;
grant execute on function private.my_view_all_workspace_ids() to authenticated;

do $$
declare
    t text;
    mine constant text := 'workspace_id = any ((select private.my_workspace_ids())::uuid[])';
    all_ws constant text := 'workspace_id = any ((select private.my_view_all_workspace_ids())::uuid[])';
begin
    -- Карточки с отделом и ответственным.
    foreach t in array array['companies', 'contacts', 'crm_leads', 'deals'] loop
        execute format('drop policy if exists %I on public.%I', t || '_select', t);
        execute format('create policy %I on public.%I for select to authenticated using (%s and (%s or '
                       'private.can_see(workspace_id, department_id, created_by, owner_id, null)))', t || '_select', t, mine, all_ws);
        execute format('drop policy if exists %I on public.%I', t || '_update', t);
        execute format('create policy %I on public.%I for update to authenticated using (%s and '
                       'private.can_edit(workspace_id, created_by, owner_id, null)) with check (private.can_write(workspace_id))',
                       t || '_update', t, mine);
    end loop;
    -- Записи, привязанные к карточке (видны вместе с ней).
    foreach t in array array['activities', 'attachments', 'comments', 'notes', 'custom_field_values'] loop
        execute format('drop policy if exists %I on public.%I', t || '_select', t);
        execute format('create policy %I on public.%I for select to authenticated using (%s and (%s or '
                       'private.can_see_entity(workspace_id, entity_type, entity_id)))', t || '_select', t, mine, all_ws);
    end loop;
    foreach t in array array['activities', 'attachments', 'comments', 'notes'] loop
        execute format('drop policy if exists %I on public.%I', t || '_update', t);
        execute format('create policy %I on public.%I for update to authenticated using (%s and '
                       'private.can_edit(workspace_id, created_by, null, null)) with check (private.can_write(workspace_id))',
                       t || '_update', t, mine);
    end loop;
    foreach t in array array['deal_contacts', 'deal_stage_history'] loop
        execute format('drop policy if exists %I on public.%I', t || '_select', t);
        execute format('create policy %I on public.%I for select to authenticated using (%s and (%s or '
                       'private.can_see_entity(workspace_id, ''deal'', deal_id)))', t || '_select', t, mine, all_ws);
    end loop;
    -- Справочники организации: воронки, этапы, поля — читают все с records.view.
    foreach t in array array['pipelines', 'pipeline_stages', 'custom_fields'] loop
        execute format('drop policy if exists %I on public.%I', t || '_select', t);
        execute format('create policy %I on public.%I for select to authenticated using (%s and '
                       'private.has_perm(workspace_id, ''records.view''))', t || '_select', t, mine);
    end loop;
    foreach t in array array['pipelines', 'pipeline_stages'] loop
        execute format('drop policy if exists %I on public.%I', t || '_update', t);
        execute format('create policy %I on public.%I for update to authenticated using (%s and '
                       'private.has_perm(workspace_id, ''pipelines.manage'')) with check (private.has_perm(workspace_id, ''pipelines.manage''))',
                       t || '_update', t, mine);
    end loop;
    execute format('drop policy if exists custom_fields_update on public.custom_fields');
    execute format('create policy custom_fields_update on public.custom_fields for update to authenticated using (%s and '
                   'private.has_perm(workspace_id, ''fields.manage'')) with check (private.has_perm(workspace_id, ''fields.manage''))', mine);
    execute 'drop policy if exists custom_field_values_update on public.custom_field_values';
    execute format('create policy custom_field_values_update on public.custom_field_values for update to authenticated using (%s and '
                   'private.can_edit_entity(workspace_id, entity_type, entity_id)) '
                   'with check (private.can_edit_entity(workspace_id, entity_type, entity_id))', mine);
    execute 'drop policy if exists deal_contacts_update on public.deal_contacts';
    execute format('create policy deal_contacts_update on public.deal_contacts for update to authenticated using (%s and '
                   'private.can_edit_entity(workspace_id, ''deal'', deal_id)) '
                   'with check (private.can_edit_entity(workspace_id, ''deal'', deal_id))', mine);
    -- Задачи: видимость задачи и (если привязана) её карточки.
    execute 'drop policy if exists tasks_select on public.tasks';
    execute format('create policy tasks_select on public.tasks for select to authenticated using (%s and (%s or '
                   '(private.can_see(workspace_id, department_id, created_by, null, assignee_id) and (entity_id is null '
                   'or assignee_id = (select auth.uid()) or private.can_see_entity(workspace_id, entity_type, entity_id)))))',
                   mine, all_ws);
    execute 'drop policy if exists tasks_update on public.tasks';
    execute format('create policy tasks_update on public.tasks for update to authenticated using (%s and '
                   'private.can_edit(workspace_id, created_by, null, assignee_id)) with check (private.can_write(workspace_id))', mine);
    -- Журналы и личные настройки коллекций.
    execute 'drop policy if exists audit_log_select on public.audit_log';
    execute format('create policy audit_log_select on public.audit_log for select to authenticated using (%s and '
                   'private.has_perm(workspace_id, ''audit.view''))', mine);
    execute 'drop policy if exists sync_conflicts_select on public.sync_conflicts';
    execute format('create policy sync_conflicts_select on public.sync_conflicts for select to authenticated using (%s and '
                   'private.has_perm(workspace_id, ''records.view'') and (entity_type <> ''collections'' '
                   'or lost_by = (select auth.uid()) or kept_by = (select auth.uid())) and private.row_visible(entity_type, entity_id))', mine);
    execute 'drop policy if exists sync_conflicts_update on public.sync_conflicts';
    execute format('create policy sync_conflicts_update on public.sync_conflicts for update to authenticated using (%s and '
                   'private.has_perm(workspace_id, ''records.view'') and (lost_by = (select auth.uid()) or kept_by = (select auth.uid()))) '
                   'with check (private.is_member(workspace_id))', mine);
    execute 'drop policy if exists collections_select on public.collections';
    execute format('create policy collections_select on public.collections for select to authenticated using (%s and '
                   'private.has_perm(workspace_id, ''records.view'') and (visibility = ''workspace'' or created_by = (select auth.uid())))', mine);
    execute 'drop policy if exists collections_update on public.collections';
    execute format('create policy collections_update on public.collections for update to authenticated using (%s and '
                   'private.has_perm(workspace_id, ''records.view'') and (created_by = (select auth.uid()) '
                   'or (visibility = ''workspace'' and private.has_perm(workspace_id, ''collections.manage'')))) '
                   'with check ((visibility = ''private'' and created_by = (select auth.uid())) '
                   'or private.has_perm(workspace_id, ''collections.manage''))', mine);
    execute 'drop policy if exists attachment_blobs_select on public.attachment_blobs';
    execute format('create policy attachment_blobs_select on public.attachment_blobs for select to authenticated using (%s and '
                   'exists (select 1 from public.attachments a where a.id = attachment_blobs.attachment_id '
                   'and a.workspace_id = attachment_blobs.workspace_id))', mine);
    -- Членство вместо is_member(...) построчно.
    foreach t in array array['departments', 'role_scopes'] loop
        execute format('drop policy if exists %I on public.%I', t || '_select', t);
        execute format('create policy %I on public.%I for select to authenticated using (%s)', t || '_select', t, mine);
    end loop;
    execute 'drop policy if exists crm_scope_events_select on public.crm_scope_events';
    execute format('create policy crm_scope_events_select on public.crm_scope_events for select to authenticated using (%s and '
                   '(user_id is null or user_id = (select auth.uid())))', mine);
    execute 'drop policy if exists roles_select on public.roles';
    execute format('create policy roles_select on public.roles for select to authenticated using (workspace_id is null or %s)', mine);
end;
$$;
