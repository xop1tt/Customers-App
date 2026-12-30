-- Командная работа (аудит 2026-12-28, ADR-123): две исправленные ошибки.
--
-- #6 После увольнения создателя групповой чат оставался без хозяина. Уход или удаление из Workspace убирали права
--    на записи, но участником чатов человек оставался: уволенный числился владельцем группы, рядовые не могли её
--    переименовать или убрать его. Теперь при уходе и удалении человека выводят из всех групповых чатов Workspace;
--    если он был владельцем — владение переходит следующему (админ, иначе самый ранний участник), пустой чат
--    удаляется. Личные чаты не трогаются (там и так нельзя писать выбывшему).
--
-- #7 Использованную роль нельзя было удалить. delete_role падал с ошибкой базы, если на роль ещё ссылались
--    уволенные участники или закрытые (принятые/отозванные) приглашения — хотя активно роль никто не носит.
--    Теперь такие исторические ссылки переводятся на системную роль «Наблюдатель», и роль удаляется. Активный
--    участник и открытое приглашение по-прежнему удалять роль не дают.
--
-- Только замена тел функций и одна новая функция в схеме private. Повторное применение безопасно (create or
-- replace). Права системных ролей и видимость записей не меняются.

-- ------------------------------------------------------------------ #6 вывод из чатов при уходе

-- Убрать человека из всех групповых чатов Workspace с передачей владения и удалением опустевших бесед.
-- Вызывается только из remove_member/leave_workspace под уже проверенными правами.
create or replace function private.detach_member_from_chats(p_workspace uuid, p_user uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    c record;
    heir uuid;
    was_owner boolean;
begin
    -- Последовательная чистка чатов Workspace: одновременные уходы не гонятся за владельцем и участниками.
    perform pg_advisory_xact_lock(hashtextextended('ws-chats:' || p_workspace::text, 0));
    for c in select cc.id from public.chat_conversations cc
             join public.chat_participants p on p.conversation_id = cc.id and p.user_id = p_user
             where cc.workspace_id = p_workspace and cc.kind = 'group' loop
        select (role = 'owner') into was_owner from public.chat_participants
            where conversation_id = c.id and user_id = p_user;
        delete from public.chat_participants where conversation_id = c.id and user_id = p_user;
        if not exists (select 1 from public.chat_participants where conversation_id = c.id) then
            delete from public.chat_conversations where id = c.id;
            continue;
        end if;
        if was_owner then
            -- Владение переходит активному участнику Workspace (админ, иначе самый ранний): уже выбывший
            -- участник владельцем стать не может (ADR-123).
            select cp.user_id into heir from public.chat_participants cp
                join public.workspace_members wm
                    on wm.workspace_id = p_workspace and wm.user_id = cp.user_id and wm.status = 'active'
                where cp.conversation_id = c.id
                order by (cp.role = 'admin') desc, cp.joined_at limit 1;
            if heir is null then
                -- Активных участников в беседе не осталось — она заброшена, удаляем вместе с участниками.
                delete from public.chat_participants where conversation_id = c.id;
                delete from public.chat_conversations where id = c.id;
            else
                update public.chat_participants set role = 'owner' where conversation_id = c.id and user_id = heir;
            end if;
        end if;
    end loop;
end;
$$;
revoke all on function private.detach_member_from_chats(uuid, uuid) from public, anon;

create or replace function public.remove_member(p_workspace uuid, p_user uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
    u uuid := private.uid();
    theirs int;
begin
    perform private.require_perm(p_workspace, 'members.manage');
    if p_user = u then
        raise exception 'use leave_workspace to leave' using errcode = '22023';
    end if;
    theirs := private.rank_of(p_workspace, p_user);
    if theirs is null then
        raise exception 'not a member' using errcode = 'P0002';
    end if;
    if theirs >= private.rank_of(p_workspace, u) then
        raise exception 'cannot remove a member at or above your own role' using errcode = '42501';
    end if;
    update public.workspace_members set status = 'removed', removed_at = now()
    where workspace_id = p_workspace and user_id = p_user;
    -- Открытые приглашения ушедшего больше не действуют, и из групповых чатов его выводят (ADR-123).
    perform private.revoke_member_invitations(p_workspace, p_user);
    perform private.detach_member_from_chats(p_workspace, p_user);
end;
$function$;

create or replace function public.leave_workspace(p_workspace uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
    u uuid := private.uid();
begin
    if private.rank_of(p_workspace, u) is null then
        raise exception 'not a member' using errcode = 'P0002';
    end if;
    -- Последнего владельца при других участниках не отпускает отложенный триггер workspace_members_owner.
    update public.workspace_members set status = 'left', removed_at = now() where workspace_id = p_workspace and user_id = u;
    perform private.revoke_member_invitations(p_workspace, u);
    perform private.detach_member_from_chats(p_workspace, u);
end;
$function$;

-- ------------------------------------------------------------------ #7 удаление использованной роли

create or replace function public.delete_role(p_workspace uuid, p_key text)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
    r public.roles;
    fallback uuid;
begin
    perform private.require_perm(p_workspace, 'roles.manage');
    select * into r from public.roles where workspace_id = p_workspace and key = p_key;
    if r.id is null then
        raise exception 'role not found' using errcode = 'P0002';
    end if;
    if r.rank >= private.rank_of(p_workspace, private.uid()) then
        raise exception 'role rank must be below your own' using errcode = '42501';
    end if;
    -- Активный участник или живое открытое приглашение по-прежнему удалять роль не дают. Просроченное
    -- приглашение принять уже нельзя — удалению роли оно не мешает.
    if exists (select 1 from public.workspace_members where role_id = r.id and status = 'active')
       or exists (select 1 from public.workspace_invitations
                  where role_id = r.id and accepted_at is null and revoked_at is null and expires_at > now()) then
        raise exception 'role is in use' using errcode = '23503';
    end if;
    -- Исторические ссылки (уволенные участники, закрытые и просроченные приглашения) переводятся на
    -- «Наблюдатель» (ADR-123), иначе внешний ключ не даёт удалить роль и пользователь видит ошибку базы.
    fallback := (private.role_for(p_workspace, 'viewer')).id;
    update public.workspace_members set role_id = fallback
        where workspace_id = p_workspace and role_id = r.id and status <> 'active';
    update public.workspace_invitations set role_id = fallback
        where workspace_id = p_workspace and role_id = r.id;
    delete from public.roles where id = r.id;
end;
$function$;
