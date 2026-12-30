"""Эскалация прав в команде (аудит 2026-12-28, ADR-123). Тесты от лица злоумышленника: падали до миграции
20261230120000_grant_within_role_and_stale_invites.sql, проходят после неё.

1. Нельзя выдать роль с правами, которых нет у самого (invite_member, set_member_role).
2. Приглашение уволенного или понижённого не действует; при уходе/удалении/понижении открытые приглашения
   этого человека отзываются.
"""

from __future__ import annotations

import uuid

from crm_helpers import add, denied, email_of, make_user, one, q, rpc, users, workspace_with


def perms(uid: str, ws: str) -> set[str]:
    return {
        p for (p,) in q(uid, """select rp.permission_key from public.workspace_members m
                                join public.role_permissions rp on rp.role_id = m.role_id
                                where m.workspace_id = %s and m.user_id = %s""", (ws, uid))
    }


def hr_workspace():
    """Workspace с собственной ролью «Кадры» (ранг 65): только приглашать и управлять участниками, без доступа
    к правке/экспорту записей. Такой ролью пользуется злоумышленник."""
    owner, hr = users(2)
    ws = workspace_with(owner)
    rpc(owner, "save_role", p_workspace=ws, p_key="hr", p_name="Кадры", p_rank=65,
        p_permissions=["invitations.manage", "members.manage", "members.view", "records.view"])
    add(owner, ws, hr, "hr")
    assert "records.edit" not in perms(hr, ws) and "records.export" not in perms(hr, ws)
    return owner, hr, ws


# ------------------------------------------------------------------ 1. выдача прав не выше своих

def test_invite_cannot_grant_a_role_with_permissions_the_inviter_lacks():
    owner, hr, ws = hr_workspace()
    # «Кадры» приглашает менеджера (records.edit/delete/export, которых у «Кадров» нет) — запрещено.
    denied("42501", rpc, hr, "invite_member", p_workspace=ws,
           p_email=f"mgr-{uuid.uuid4().hex[:6]}@example.com", p_role="manager")
    # Наблюдатель требует analytics.view, которого у «Кадров» нет, — тоже запрещено.
    denied("42501", rpc, hr, "invite_member", p_workspace=ws,
           p_email=f"obs-{uuid.uuid4().hex[:6]}@example.com", p_role="viewer")
    # А роль строго из прав «Кадров» (members.view, records.view) пригласить можно.
    rpc(owner, "save_role", p_workspace=ws, p_key="greeter", p_name="Приёмная", p_rank=30,
        p_permissions=["members.view", "records.view"])
    inv = rpc(hr, "invite_member", p_workspace=ws, p_email=f"g-{uuid.uuid4().hex[:6]}@example.com", p_role="greeter")
    assert inv["role"] == "greeter"


def test_set_member_role_cannot_grant_permissions_the_actor_lacks():
    owner, hr, ws = hr_workspace()
    emp = make_user()
    add(owner, ws, emp, "employee")
    # «Кадры» (ранг 65, без правки записей) пытается поднять сотрудника до менеджера (ранг 60) — запрещено,
    # хотя ранг ниже: нельзя выдать records.edit/delete/export, которых у «Кадров» нет.
    denied("42501", rpc, hr, "set_member_role", p_workspace=ws, p_user=emp, p_role="manager")
    assert "records.edit" not in perms(emp, ws)


def test_owner_and_admin_grant_normally():
    owner, admin, emp, mgr = users(4)
    ws = workspace_with(owner, {admin: "admin"})
    # Владелец и администратор имеют все выдаваемые права — штатные приглашения и роли работают как прежде.
    add(owner, ws, mgr, "manager")
    add(admin, ws, emp, "employee")
    rpc(admin, "set_member_role", p_workspace=ws, p_user=emp, p_role="manager")
    assert "records.edit" in perms(emp, ws)


# ------------------------------------------------------------------ 2. приглашения ушедшего/понижённого

def test_invitation_from_a_removed_member_is_rejected():
    owner, mgr, joiner = users(3)
    ws = workspace_with(owner, {mgr: "manager"})
    inv = rpc(mgr, "invite_member", p_workspace=ws, p_email=email_of(joiner), p_role="employee")
    # Приглашение отправлено, затем менеджера увольняют.
    rpc(owner, "remove_member", p_workspace=ws, p_user=mgr)
    # Открытое приглашение отозвано, и принять его нельзя.
    assert one(owner, """select revoked_at is not null from public.workspace_invitations where id = %s""",
               (inv["id"],)) is True
    denied("22023", rpc, joiner, "accept_invitation", p_token=inv["token"])
    assert one(owner, "select count(*) from public.workspace_members where workspace_id = %s and user_id = %s and status = 'active'",
               (ws, joiner)) == 0


def test_invitation_from_a_member_who_left_is_rejected():
    owner, mgr, joiner = users(3)
    ws = workspace_with(owner, {mgr: "manager"})
    inv = rpc(mgr, "invite_member", p_workspace=ws, p_email=email_of(joiner), p_role="employee")
    rpc(mgr, "leave_workspace", p_workspace=ws)
    denied("22023", rpc, joiner, "accept_invitation", p_token=inv["token"])


def test_invitation_from_a_downgraded_member_is_rejected():
    owner, mgr, joiner = users(3)
    ws = workspace_with(owner, {mgr: "manager"})
    inv = rpc(mgr, "invite_member", p_workspace=ws, p_email=email_of(joiner), p_role="employee")
    # Менеджера понизили до сотрудника (нет invitations.manage): его приглашения теряют силу и отзываются.
    rpc(owner, "set_member_role", p_workspace=ws, p_user=mgr, p_role="employee")
    assert one(owner, "select revoked_at is not null from public.workspace_invitations where id = %s", (inv["id"],)) is True
    denied("22023", rpc, joiner, "accept_invitation", p_token=inv["token"])


def test_valid_invitation_from_an_active_inviter_still_works():
    owner, joiner = users(2)
    ws = workspace_with(owner)
    inv = rpc(owner, "invite_member", p_workspace=ws, p_email=email_of(joiner), p_role="employee")
    assert rpc(joiner, "accept_invitation", p_token=inv["token"]) == ws


def test_losing_invite_permission_without_a_rank_drop_still_revokes_invitations():
    # Отзыв приглашений должен зависеть от права приглашать у новой роли, а не от понижения ранга.
    owner, mgr, joiner = users(3)
    ws = workspace_with(owner, {mgr: "manager"})  # менеджер, ранг 60
    inv = rpc(mgr, "invite_member", p_workspace=ws, p_email=email_of(joiner), p_role="employee")
    # Своя роль рангом не ниже (70), но без invitations.manage: ранг не падает, право приглашать теряется.
    rpc(owner, "save_role", p_workspace=ws, p_key="editor", p_name="Редактор", p_rank=70,
        p_permissions=["records.view", "records.edit", "members.view"])
    rpc(owner, "set_member_role", p_workspace=ws, p_user=mgr, p_role="editor")
    # Открытое приглашение отозвано, хотя ранг не понижался.
    assert one(owner, "select revoked_at is not null from public.workspace_invitations where id = %s", (inv["id"],)) is True
    denied("22023", rpc, joiner, "accept_invitation", p_token=inv["token"])


def test_invitation_voided_when_inviter_demoted_below_the_invited_role():
    # Пригласивший сохранил право приглашать, но потерял records.edit: провести человека в «Менеджера» уже нельзя.
    owner, mgr, joiner = users(3)
    ws = workspace_with(owner, {mgr: "manager"})
    inv = rpc(mgr, "invite_member", p_workspace=ws, p_email=email_of(joiner), p_role="manager")
    rpc(owner, "save_role", p_workspace=ws, p_key="recruiter", p_name="Рекрутёр", p_rank=65,
        p_permissions=["invitations.manage", "members.view", "records.view"])
    rpc(owner, "set_member_role", p_workspace=ws, p_user=mgr, p_role="recruiter")
    # Право приглашать осталось (приглашение не отозвано), но роль «Менеджер» вне его текущих прав.
    assert one(owner, "select revoked_at is null from public.workspace_invitations where id = %s", (inv["id"],)) is True
    denied("22023", rpc, joiner, "accept_invitation", p_token=inv["token"])
    assert one(owner, "select count(*) from public.workspace_members where workspace_id = %s and user_id = %s and status = 'active'",
               (ws, joiner)) == 0
