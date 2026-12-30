-- Видимость записей по умолчанию для нового рабочего пространства (аудит 2026-12-28, важная проблема #3).
--
-- По замыслу (ADR-096) сотрудник видит только свои записи, менеджер и наблюдатель — свой отдел, администратор — всё.
-- Но record_scope без строки role_scopes отдаёт 'all', а строки появлялись только когда владелец или администратор
-- открывал экран ролей и сохранял его. До этого сотрудники нового пространства видели ВСЕ записи. Здесь умолчания
-- закрепляются сразу при создании пространства, через штатный хук private.seed_workspace. Совпадает с тем, что
-- записал бы экран ролей (missingDefaults в приложении).
--
-- Затрагивает только вновь создаваемые пространства. Уже существующие не трогаем: у кого нет строк role_scopes,
-- у того поведение прежнее (record_scope по-прежнему отдаёт 'all') — это проверяет test_role_scope_defaults.py.
create or replace function private.seed_workspace(p_workspace uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
    perform private.seed_pipeline(p_workspace);
    perform private.seed_collections(p_workspace);
    insert into public.role_scopes (workspace_id, role_id, scope)
    select p_workspace, r.id,
           case
               -- Совпадает с defaultScope экрана ролей (desktop/src/lib/roleScope.ts).
               when r.key = 'employee' then 'own'
               when r.key in ('manager', 'viewer') then 'department'
               when r.rank >= 80 then 'all'
               when r.rank >= 60 then 'department'
               else 'own'
           end
    from public.roles r
    where r.workspace_id is null and r.is_system and r.key <> 'owner'
    on conflict (workspace_id, role_id) do nothing;
end;
$$;

-- Очистка брошенных пространств должна убрать role_scopes до самого пространства. Их триггер role_scopes_scope
-- (private.scope_changed) на удалении вставляет строку в public.crm_scope_events со ссылкой на workspace_id. Если
-- строки role_scopes удаляются каскадом внутри DELETE самого пространства, вставка события приходится на уже
-- удаляемое пространство и падает по внешнему ключу — а теперь role_scopes есть у каждого пространства (не только у
-- тех, где открывали экран ролей), поэтому private.purge_orphan_workspaces роняет функцию обслуживания. Удаляем
-- role_scopes заранее, пока пространство ещё существует (как уже делается с chat_participants, чей триггер пишет в
-- аудит). Тело функции повторяет оригинал из 20261111130000_security_fixes.sql с одной добавленной строкой.
create or replace function private.purge_orphan_workspaces()
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
    w record;
    total int := 0;
begin
    for w in select ws.id from public.workspaces ws
             where ws.deleted_at < now() - interval '30 days'
               and not exists (select 1 from public.workspace_members m
                               where m.workspace_id = ws.id and m.status = 'active')
             order by ws.deleted_at
             limit 200 loop
        -- Сначала участники обсуждений: их триггер пишет в журнал аудита, пока Workspace ещё существует.
        delete from public.chat_participants p using public.chat_conversations c
            where c.id = p.conversation_id and c.workspace_id = w.id;
        -- Затем role_scopes: их триггер пишет в crm_scope_events, пока Workspace ещё существует (см. выше).
        delete from public.role_scopes where workspace_id = w.id;
        delete from public.workspaces where id = w.id;
        total := total + 1;
    end loop;
    return total;
end;
$$;
revoke all on function private.purge_orphan_workspaces() from public, anon, authenticated;
