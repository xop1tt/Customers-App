-- Доработки по ревью PR #230–#235 (аудит 2026-12-28). Исправляем реальные находки автопроверок. Миграция
-- применяется последней по времени, поэтому корректно переопределяет функции из 20261230140000 (transfer_record)
-- и 20261230150000 (accept_invitation_by_id, decline_invitation). Только замена тел (create or replace); новых
-- таблиц и столбцов нет, повторное применение безопасно.
--
-- 1. transfer_record (#232):
--    - блокируем строку FOR UPDATE до проверки прав и чтения версии. Без блокировки параллельная передача могла
--      пройти проверку по устаревшему снимку и перезаписать уже чужую запись устаревшими данными (TOCTOU);
--    - на запись вне доступа отвечаем так же, как на несуществующую («record not found»): по разнице ответов
--      («not found» против «not a member») нельзя было узнать, существует ли UUID в другой организации;
--    - запрещаем пустого нового ответственного: при p_new_owner = null запись обесхозивалась (owner_id → null).
-- 2. accept_invitation_by_id / decline_invitation (#233): на приглашение, адресованное другой почте, отвечаем так
--    же, как на несуществующее. Иначе по id можно было отличить живое чужое приглашение («sent to another email»)
--    от отсутствующего и узнать о его существовании. По токену (accept_invitation) этого вектора нет — токен виден
--    только адресату письма, поэтому её не трогаем.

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

-- Принять приглашение по id: без токена, но только на своё подтверждённое письмо. Проверки — как у accept_invitation.
create or replace function public.accept_invitation_by_id(p_invitation uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
    u uuid := private.uid();
    inv public.workspace_invitations;
    me auth.users;
begin
    select * into me from auth.users where id = u;
    if me.id is null or me.email_confirmed_at is null then
        raise exception 'email is not confirmed' using errcode = '42501';
    end if;
    select * into inv from public.workspace_invitations where id = p_invitation for update;
    -- Приглашение на другую почту отвечает так же, как несуществующее/просроченное: по id нельзя узнать о
    -- существовании чужого приглашения.
    if inv.id is null or inv.revoked_at is not null or inv.accepted_at is not null or inv.expires_at <= now()
       or lower(btrim(me.email)) is distinct from inv.email_norm then
        raise exception 'invitation is invalid or expired' using errcode = '22023';
    end if;
    if not exists (select 1 from public.workspaces where id = inv.workspace_id and deleted_at is null) then
        raise exception 'invitation is invalid or expired' using errcode = '22023';
    end if;
    if exists (select 1 from public.workspace_members where workspace_id = inv.workspace_id and user_id = u and status = 'active') then
        raise exception 'already a member' using errcode = '23505';
    end if;
    insert into public.workspace_members (workspace_id, user_id, role_id, invited_by)
    values (inv.workspace_id, u, inv.role_id, inv.invited_by)
    on conflict (workspace_id, user_id) do update set role_id = excluded.role_id, status = 'active',
        invited_by = excluded.invited_by, joined_at = now(), removed_at = null;
    insert into public.user_profiles (user_id) values (u) on conflict do nothing;
    update public.workspace_invitations set accepted_at = now(), accepted_by = u where id = inv.id;
    return inv.workspace_id;
end;
$$;

revoke all on function public.accept_invitation_by_id(uuid) from public, anon;
grant execute on function public.accept_invitation_by_id(uuid) to authenticated;

-- Отклонить приглашение: приглашённый сам закрывает его (по подтверждённой почте). Руководитель сможет пригласить снова.
create or replace function public.decline_invitation(p_invitation uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    u uuid := private.uid();
    inv public.workspace_invitations;
    me auth.users;
begin
    select * into me from auth.users where id = u;
    if me.id is null or me.email_confirmed_at is null then
        raise exception 'email is not confirmed' using errcode = '42501';
    end if;
    select * into inv from public.workspace_invitations where id = p_invitation for update;
    -- Чужое приглашение отвечает так же, как несуществующее: по id нельзя узнать о существовании чужого.
    if inv.id is null or lower(btrim(me.email)) is distinct from inv.email_norm then
        raise exception 'invitation not found' using errcode = 'P0002';
    end if;
    update public.workspace_invitations set revoked_at = now()
    where id = inv.id and accepted_at is null and revoked_at is null;
end;
$$;

revoke all on function public.decline_invitation(uuid) from public, anon;
grant execute on function public.decline_invitation(uuid) to authenticated;
