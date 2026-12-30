-- Доработки по ревью PR #230–#235 (аудит 2026-12-28). Исправляем реальные находки автопроверок по transfer_record.
-- Миграция применяется последней по времени, поэтому корректно переопределяет функцию из 20261230140000. Только
-- замена тела (create or replace); новых таблиц и столбцов нет, повторное применение безопасно.
--
-- transfer_record (#232):
--  - блокируем строку FOR UPDATE до проверки прав и чтения версии. Без блокировки параллельная передача могла
--    пройти проверку по устаревшему снимку и перезаписать уже чужую запись устаревшими данными (TOCTOU);
--  - на запись вне доступа отвечаем так же, как на несуществующую («record not found»): по разнице ответов
--    («not found» против «not a member») нельзя было узнать, существует ли UUID в другой организации;
--  - запрещаем пустого нового ответственного: при p_new_owner = null запись обесхозивалась (owner_id → null).
--
-- Приглашения по id (#233, accept_invitation_by_id/decline_invitation) проверены на тот же паттерн и оставлены как
-- есть: id приглашения — неугадываемый случайный UUID, виден только адресату в его же списке my_invitations, а
-- отдельный ответ «sent to another email» — намеренное поведение (есть его тест в #233). Практического вектора
-- перебора нет, поэтому поведение и тест не меняем.

create or replace function public.transfer_record(p_entity text, p_id uuid, p_new_owner uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
    uid uuid := private.uid();
    cur jsonb;
    ws uuid;
    ver bigint;
begin
    -- Передаются только карточки CRM (у них есть ответственный). Дочерние записи (заметки, задачи, звонки) — нет.
    if p_entity not in ('companies', 'contacts', 'crm_leads', 'deals') then
        raise exception 'record type % cannot be transferred', p_entity using errcode = '22023';
    end if;
    -- Новый ответственный обязателен: иначе запись осталась бы без владельца.
    if p_new_owner is null then
        raise exception 'new owner is required' using errcode = '22023';
    end if;
    -- FOR UPDATE: блокируем строку до проверки прав и версии, чтобы параллельная передача не проскочила проверку
    -- по устаревшему снимку и не перезаписала уже изменённую запись.
    execute format('select to_jsonb(t) from public.%I t where id = $1 for update', p_entity) into cur using p_id;
    -- Нет доступа — отвечаем как на несуществующую запись, чтобы нельзя было проверить существование UUID в чужой
    -- организации по разнице ответов.
    if cur is null then
        raise exception 'record not found' using errcode = 'P0002';
    end if;
    ws := (cur ->> 'workspace_id')::uuid;
    if not private.is_member(ws) then
        raise exception 'record not found' using errcode = 'P0002';
    end if;
    if (cur ->> 'deleted_at') is not null then
        raise exception 'record is deleted' using errcode = '22023';
    end if;
    -- Передать может тот, кто и так вправе менять эту карточку: при records.edit — любую, при records.edit_own —
    -- только свою (владеет ею, назначен на неё или создал бесхозную).
    if not private.can_edit(ws, (cur ->> 'created_by')::uuid, (cur ->> 'owner_id')::uuid, (cur ->> 'assignee_id')::uuid) then
        raise exception 'permission denied: records.edit' using errcode = '42501';
    end if;
    -- Новый ответственный — активный участник этого Workspace.
    perform private.check_member(ws, p_new_owner);
    if (cur ->> 'owner_id')::uuid is not distinct from p_new_owner then
        return jsonb_build_object('status', 'merged', 'version', (cur ->> 'version')::bigint);
    end if;
    ver := (cur ->> 'version')::bigint;
    -- Меняем только ответственного и отметки поля owner_id для синхронизации; version/server_seq поднимет crm_stamp.
    execute format(
        'update public.%I set owner_id = $1, '
        '  field_ts = field_ts || jsonb_build_object(''owner_id'', to_jsonb($2::timestamptz)), '
        '  field_ver = field_ver || jsonb_build_object(''owner_id'', $3::bigint) '
        'where id = $4', p_entity)
        using p_new_owner, now(), ver + 1, p_id;
    return jsonb_build_object('status', 'applied', 'version', ver + 1);
end;
$function$;
