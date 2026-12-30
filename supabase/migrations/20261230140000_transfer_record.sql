-- Командная работа (аудит 2026-12-28, ADR-123, важная проблема #1): сотрудник не может передать клиента коллеге.
--
-- При видимости «Только свои» (умолчание «Сотрудника») смена ответственного через обычную выгрузку crm_push
-- отклоняется: после передачи сотрудник перестал бы видеть запись, и политика RLS (with check can_see(новая
-- строка)) считает это нарушением. То есть легальная передача своего клиента невозможна.
--
-- Починка: отдельная серверная операция transfer_record. Она SECURITY DEFINER (обходит RLS), но сама проверяет,
-- что передающий и так вправе менять эту карточку (private.can_edit по текущему состоянию), а новый ответственный —
-- активный участник. Меняется только owner_id; отдел карточки НЕ трогается — переезд клиента в отдел нового
-- ответственного оставлен решением владельца (аудит, пакет 2). Общий триггер crm_stamp поднимает version и
-- server_seq (клиенты увидят изменение при синхронизации), crm_audit пишет owner_change в журнал.
--
-- Только новая публичная функция; новых таблиц и столбцов нет. Повторное применение безопасно (create or replace).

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
    execute format('select to_jsonb(t) from public.%I t where id = $1', p_entity) into cur using p_id;
    if cur is null then
        raise exception 'record not found' using errcode = 'P0002';
    end if;
    ws := (cur ->> 'workspace_id')::uuid;
    if not private.is_member(ws) then
        raise exception 'not a member' using errcode = '42501';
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
revoke all on function public.transfer_record(text, uuid, uuid) from public, anon;
grant execute on function public.transfer_record(text, uuid, uuid) to authenticated;
