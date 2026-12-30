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
