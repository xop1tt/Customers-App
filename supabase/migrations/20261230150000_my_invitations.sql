-- Приглашения в приложении (аудит 2026-12-28, важная проблема #2).
--
-- Интерфейс обещает: у приглашённого с учётной записью на эту почту приглашение видно прямо в приложении
-- (красный значок, список «Вас приглашают», кнопки «Принять»/«Отклонить»). На деле в приложении и в вебе список
-- всегда был пуст: команда ws_incoming в десктопе отсутствовала, а веб-клиент возвращал []. Принять приглашение
-- можно было только по ссылке из письма (по токену).
--
-- Здесь появляется серверная часть: мой список приглашений по подтверждённой почте и приём/отклонение по id.
-- Токен для этого не нужен: подтверждённая почта уже доказывает, что это тот самый приглашённый.

-- Мои открытые приглашения: по подтверждённой почте вошедшего, в рабочие пространства, где он ещё не участник.
create or replace function public.my_invitations()
returns table (
    id uuid,
    workspace_name text,
    role_name text,
    invited_by_name text,
    created_at timestamptz,
    expires_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
    u uuid := private.uid();
    me auth.users;
begin
    select * into me from auth.users where id = u;
    if me.id is null or me.email_confirmed_at is null then
        return; -- не вошёл или почта не подтверждена: пустой список
    end if;
    return query
    select i.id,
           w.name,
           r.name,
           private.display_name(i.invited_by),
           i.created_at,
           i.expires_at
    from public.workspace_invitations i
    join public.workspaces w on w.id = i.workspace_id and w.deleted_at is null
    join public.roles r on r.id = i.role_id
    where i.email_norm = lower(btrim(me.email))
      and i.accepted_at is null
      and i.revoked_at is null
      and i.expires_at > now()
      and not exists (
          select 1 from public.workspace_members m
          where m.workspace_id = i.workspace_id and m.user_id = u and m.status = 'active'
      )
    order by i.created_at desc
    limit 100;
end;
$$;

revoke all on function public.my_invitations() from public, anon;
grant execute on function public.my_invitations() to authenticated;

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
    if inv.id is null or inv.revoked_at is not null or inv.accepted_at is not null or inv.expires_at <= now() then
        raise exception 'invitation is invalid or expired' using errcode = '22023';
    end if;
    if lower(btrim(me.email)) is distinct from inv.email_norm then
        raise exception 'invitation was sent to another email' using errcode = '42501';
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
    if inv.id is null then
        raise exception 'invitation not found' using errcode = 'P0002';
    end if;
    if lower(btrim(me.email)) is distinct from inv.email_norm then
        raise exception 'invitation was sent to another email' using errcode = '42501';
    end if;
    update public.workspace_invitations set revoked_at = now()
    where id = inv.id and accepted_at is null and revoked_at is null;
end;
$$;

revoke all on function public.decline_invitation(uuid) from public, anon;
grant execute on function public.decline_invitation(uuid) to authenticated;
