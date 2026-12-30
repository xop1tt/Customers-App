-- Безопасность команды (аудит 2026-12-28, ADR-123). Две дыры эскалации прав, воспроизведённые на стенде:
--
-- 1. Выдача прав, которых нет у самого (privilege escalation). invite_member и set_member_role сверяли только
--    ранг роли, а не набор прав. Своя роль «Кадры» (только invitations.manage/members.manage) приглашала и
--    повышала людей до «Менеджера» с records.edit/delete/export — то есть выдавала права, которых у неё нет.
--    Теперь выдать можно только роль, все права которой есть у выдающего (как уже делает save_role).
--
-- 2. Приглашение уволенного продолжало работать. accept_invitation проверял само приглашение, но не того, кто
--    его отправил: уволенный или понижённый менеджер успевал пригласить человека, и тот входил по ссылке уже
--    после увольнения. Теперь приглашение принимается, только если пригласивший всё ещё активный участник с
--    правом invitations.manage И роль приглашения по-прежнему в пределах его прав; открытые приглашения
--    ушедшего/понижённого/потерявшего право приглашать отзываются сразу.
--
-- Только замена тел функций и новые функции в схеме private; новых таблиц, столбцов и публичных RPC нет.
-- Повторное применение безопасно (create or replace). Состав прав системных ролей не меняется: owner и admin
-- имеют все выдаваемые права, обычная цепочка ролей — подмножества, поэтому штатные приглашения не ломаются.

-- ------------------------------------------------------------------ вспомогательные функции

-- Все ли права роли p_role_id есть у участника p_user в этом Workspace. Owner/admin имеют все права,
-- поэтому для них всегда true. SECURITY DEFINER: читает role_permissions и членство мимо RLS, но решение —
-- только булево про роль, которую участник и так собирается выдать. Execute не выдаётся authenticated:
-- функцию вызывают только определяющие (SECURITY DEFINER) публичные RPC от имени владельца.
create or replace function private.user_can_grant_role(p_workspace uuid, p_user uuid, p_role_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select not exists (
        select 1 from public.role_permissions rp
        where rp.role_id = p_role_id
          and not exists (
              select 1 from public.workspace_members m
              join public.role_permissions mine on mine.role_id = m.role_id and mine.permission_key = rp.permission_key
              where m.workspace_id = p_workspace and m.user_id = p_user and m.status = 'active'
          )
    );
$$;
revoke all on function private.user_can_grant_role(uuid, uuid, uuid) from public, anon, authenticated;

-- Удобная обёртка для текущего пользователя.
create or replace function private.caller_can_grant_role(p_workspace uuid, p_role_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select private.user_can_grant_role(p_workspace, (select auth.uid()), p_role_id);
$$;
revoke all on function private.caller_can_grant_role(uuid, uuid) from public, anon, authenticated;

-- Отозвать открытые приглашения, отправленные этим пользователем в этом Workspace (при уходе, удалении,
-- понижении). Вызывается только из функций ниже под проверенными правами.
create or replace function private.revoke_member_invitations(p_workspace uuid, p_user uuid)
returns void
language sql
security definer
set search_path = ''
as $$
    update public.workspace_invitations set revoked_at = now()
    where workspace_id = p_workspace and invited_by = p_user and accepted_at is null and revoked_at is null;
$$;
revoke all on function private.revoke_member_invitations(uuid, uuid) from public, anon;

-- Общий «хвост» ухода участника (уход, удаление). Здесь — только отзыв приглашений; следующая миграция
-- расширяет его отвязкой от чатов, поэтому remove_member/leave_workspace её больше не переопределяют.
create or replace function private.after_member_departs(p_workspace uuid, p_user uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
    perform private.revoke_member_invitations(p_workspace, p_user);
end;
$$;
revoke all on function private.after_member_departs(uuid, uuid) from public, anon;

-- ------------------------------------------------------------------ 1. выдача прав не выше своих

create or replace function public.invite_member(p_workspace uuid, p_email text, p_role text default 'employee'::text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
    u uuid := private.uid();
    v_email text := lower(btrim(coalesce(p_email, '')));
    v_role public.roles;
    v_token text := private.new_token();
    v_inv uuid;
begin
    perform private.require_perm(p_workspace, 'invitations.manage');
    if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or char_length(v_email) > 254 then
        raise exception 'invalid email' using errcode = '22023';
    end if;
    v_role := private.role_for(p_workspace, p_role);
    if v_role.id is null then
        raise exception 'unknown role %', p_role using errcode = '22023';
    end if;
    if v_role.id = private.owner_role_id() then
        raise exception 'owner role is given only by ownership transfer' using errcode = '42501';
    end if;
    if v_role.rank > private.rank_of(p_workspace, u) then
        raise exception 'cannot invite with a role above your own' using errcode = '42501';
    end if;
    -- Нельзя пригласить с ролью, в которой есть права, которых нет у самого (аудит 2026-12-28, ADR-123).
    if not private.caller_can_grant_role(p_workspace, v_role.id) then
        raise exception 'cannot grant a role with permissions you do not have' using errcode = '42501';
    end if;
    if exists (select 1 from public.workspace_members m join auth.users au on au.id = m.user_id
               where m.workspace_id = p_workspace and m.status = 'active' and lower(au.email) = v_email) then
        raise exception 'already a member' using errcode = '23505';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('ws-invite:' || p_workspace::text, 0));
    if (select count(*) from public.workspace_invitations
        where workspace_id = p_workspace and accepted_at is null and revoked_at is null and expires_at > now()) >= 50 then
        raise exception 'too many open invitations (max 50)' using errcode = '54000';
    end if;
    -- Просроченное открытое приглашение на тот же адрес закрывается, чтобы не мешать новому.
    update public.workspace_invitations set revoked_at = now()
    where workspace_id = p_workspace and email_norm = v_email and accepted_at is null and revoked_at is null
      and expires_at <= now();
    if exists (select 1 from public.workspace_invitations where workspace_id = p_workspace and email_norm = v_email
               and accepted_at is null and revoked_at is null) then
        raise exception 'invitation already sent; resend it instead' using errcode = '23505';
    end if;
    insert into public.workspace_invitations (workspace_id, email_norm, role_id, token_hash, invited_by)
    values (p_workspace, v_email, v_role.id, private.token_hash(v_token), u) returning id into v_inv;
    return jsonb_build_object('id', v_inv, 'token', v_token, 'email', v_email, 'role', v_role.key,
                              'expires_at', now() + interval '7 days');
end;
$function$;

create or replace function public.set_member_role(p_workspace uuid, p_user uuid, p_role text)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
    u uuid := private.uid();
    mine int;
    theirs int;
    v_role public.roles;
begin
    perform private.require_perm(p_workspace, 'members.manage');
    if p_user = u then
        raise exception 'cannot change your own role' using errcode = '42501';
    end if;
    mine := private.rank_of(p_workspace, u);
    theirs := private.rank_of(p_workspace, p_user);
    if theirs is null then
        raise exception 'not a member' using errcode = 'P0002';
    end if;
    v_role := private.role_for(p_workspace, p_role);
    if v_role.id is null then
        raise exception 'unknown role %', p_role using errcode = '22023';
    end if;
    if v_role.id = private.owner_role_id() then
        raise exception 'owner role is given only by ownership transfer' using errcode = '42501';
    end if;
    if mine < 100 and (theirs >= mine or v_role.rank >= mine) then
        raise exception 'cannot manage a member or assign a role at or above your own' using errcode = '42501';
    end if;
    if theirs = 100 and mine = 100 then
        raise exception 'an owner changes role only by ownership transfer' using errcode = '42501';
    end if;
    -- Нельзя назначить роль с правами, которых нет у самого (аудит 2026-12-28, ADR-123).
    if not private.caller_can_grant_role(p_workspace, v_role.id) then
        raise exception 'cannot grant a role with permissions you do not have' using errcode = '42501';
    end if;
    update public.workspace_members set role_id = v_role.id where workspace_id = p_workspace and user_id = p_user;
    -- Новая роль без права приглашать: открытые приглашения этого человека больше не действуют — независимо от
    -- ранга и прав назначающего (аудит 2026-12-28, ADR-123).
    if not exists (select 1 from public.role_permissions where role_id = v_role.id and permission_key = 'invitations.manage') then
        perform private.revoke_member_invitations(p_workspace, p_user);
    end if;
end;
$function$;

-- ------------------------------------------------------------------ 2. приглашение уволенного не действует

create or replace function public.accept_invitation(p_token text)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
    u uuid := private.uid();
    inv public.workspace_invitations;
    me auth.users;
begin
    select * into inv from public.workspace_invitations where token_hash = private.token_hash(p_token) for update;
    if inv.id is null or inv.revoked_at is not null or inv.accepted_at is not null or inv.expires_at <= now() then
        raise exception 'invitation is invalid or expired' using errcode = '22023';
    end if;
    if not exists (select 1 from public.workspaces where id = inv.workspace_id and deleted_at is null) then
        raise exception 'invitation is invalid or expired' using errcode = '22023';
    end if;
    -- Пригласивший должен всё ещё быть активным участником с правом приглашать: приглашение уволенного или
    -- понижённого не действует, даже если срок ещё не вышел (аудит 2026-12-28, ADR-123).
    if not exists (select 1 from public.workspace_members m
                   join public.role_permissions rp on rp.role_id = m.role_id and rp.permission_key = 'invitations.manage'
                   where m.workspace_id = inv.workspace_id and m.user_id = inv.invited_by and m.status = 'active') then
        raise exception 'invitation is invalid or expired' using errcode = '22023';
    end if;
    -- И роль приглашения по-прежнему в пределах прав пригласившего: понижённый (но сохранивший право приглашать)
    -- не может провести человека на роль выше своих текущих прав (аудит 2026-12-28, ADR-123).
    if not private.user_can_grant_role(inv.workspace_id, inv.invited_by, inv.role_id) then
        raise exception 'invitation is invalid or expired' using errcode = '22023';
    end if;
    select * into me from auth.users where id = u;
    if lower(me.email) is distinct from inv.email_norm then
        raise exception 'invitation was sent to another email' using errcode = '42501';
    end if;
    if me.email_confirmed_at is null then
        raise exception 'email is not confirmed' using errcode = '42501';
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
$function$;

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
    -- Общий хвост ухода (отзыв приглашений, а со следующей миграции — отвязка от чатов).
    perform private.after_member_departs(p_workspace, p_user);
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
    perform private.after_member_departs(p_workspace, u);
end;
$function$;
