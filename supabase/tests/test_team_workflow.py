"""Командная работа (аудит 2026-12-28, ADR-123), миграция 20261230130000.

#6 Уход/удаление выводит человека из групповых чатов с передачей владения; пустой чат удаляется.
#7 Роль, которую носят только уволенные или закрытые приглашения, можно удалить (ссылки переводятся на
   «Наблюдатель»); активный участник и открытое приглашение удалять роль по-прежнему не дают.
"""

from __future__ import annotations

import uuid

from conftest import db
from crm_helpers import add, denied, one, rpc, users, workspace_with


def group(uid: str, ws: str, title: str, members: list[str]) -> str:
    return one(uid, "select public.chat_create_group(%s, %s, %s::uuid[])", (ws, title, members))["id"]


def participants(conv: str) -> dict[str, str]:
    # Прямого SELECT на чат у пользователей нет (только через RPC), поэтому состояние читаем админским соединением.
    with db() as c:
        return {str(u): r for u, r in c.execute(
            "select user_id, role from public.chat_participants where conversation_id = %s", (conv,)).fetchall()}


def conv_exists(conv: str) -> bool:
    with db() as c:
        return c.execute("select count(*) from public.chat_conversations where id = %s", (conv,)).fetchone()[0] == 1


def deactivate(ws: str, user: str) -> None:
    # Участник, исторически выбывший из Workspace, но оставшийся в чате (данные до ADR-123).
    with db() as c:
        c.execute("update public.workspace_members set status = 'removed', removed_at = now() "
                  "where workspace_id = %s and user_id = %s", (ws, user))


# ------------------------------------------------------------------ #6 чат без владельца

def test_leaving_the_workspace_transfers_chat_ownership():
    owner, a, b = users(3)
    ws = workspace_with(owner, {a: "manager", b: "manager"})
    conv = group(a, ws, "Проект", [b])  # a — владелец чата, b — участник
    assert participants(conv)[a] == "owner"
    rpc(a, "leave_workspace", p_workspace=ws)
    pp = participants(conv)
    assert a not in pp, "ушедший больше не участник чата"
    assert pp[b] == "owner", "владение перешло оставшемуся участнику"


def test_removing_the_only_member_keeps_the_chat_and_its_messages():
    owner, a = users(2)
    ws = workspace_with(owner, {a: "manager"})
    conv = group(a, ws, "Личная группа", [])  # только a
    rpc(owner, "remove_member", p_workspace=ws, p_user=a)
    # Беседа не удаляется (сообщения не теряются): a выведен, чат остаётся пустым и без владельца.
    assert conv_exists(conv)
    assert participants(conv) == {}


def test_removed_member_is_dropped_from_a_group_but_chat_lives_on():
    owner, a, b = users(3)
    ws = workspace_with(owner, {a: "manager", b: "manager"})
    conv = group(owner, ws, "Отдел", [a, b])
    rpc(owner, "remove_member", p_workspace=ws, p_user=a)
    pp = participants(conv)
    assert a not in pp and owner in pp and pp[owner] == "owner"


def test_ownership_goes_to_an_active_member_not_an_already_removed_one():
    owner, a, b, c = users(4)
    ws = workspace_with(owner, {a: "manager", b: "manager", c: "manager"})
    conv = group(a, ws, "Проект", [b, c])  # a владелец; b вступил раньше c
    deactivate(ws, b)  # b выбыл из Workspace, но остался в чате
    rpc(a, "leave_workspace", p_workspace=ws)
    # Наследником должен стать активный c, а не более ранний, но уже уволенный b.
    assert participants(conv).get(c) == "owner"


def test_group_with_only_inactive_members_is_kept_ownerless_not_handed_to_a_ghost():
    owner, a, b = users(3)
    ws = workspace_with(owner, {a: "manager", b: "manager"})
    conv = group(a, ws, "Проект", [b])  # a владелец, b участник
    deactivate(ws, b)  # активных участников, кроме уходящего владельца, не осталось
    rpc(a, "leave_workspace", p_workspace=ws)
    # Беседа и сообщения сохраняются: a выведен, владельцем выбывший b не становится — чат остаётся без владельца.
    pp = participants(conv)
    assert conv_exists(conv), "беседа без активных участников сохраняется, а не удаляется"
    assert a not in pp
    assert "owner" not in pp.values(), "призрака-владельца из уже выбывшего участника не появляется"


# ------------------------------------------------------------------ #7 удаление использованной роли

def test_role_held_only_by_a_removed_member_can_be_deleted():
    owner, emp = users(2)
    ws = workspace_with(owner)
    rpc(owner, "save_role", p_workspace=ws, p_key="temp", p_name="Временная", p_rank=50,
        p_permissions=["records.view", "records.create", "records.edit_own", "members.view", "analytics.view"])
    add(owner, ws, emp, "temp")  # принятое приглашение + активный участник ссылаются на роль
    # Пока участник активен — роль в работе, удалять нельзя.
    denied("23503", rpc, owner, "delete_role", p_workspace=ws, p_key="temp")
    rpc(owner, "remove_member", p_workspace=ws, p_user=emp)
    # Теперь на роль ссылаются только уволенный участник и принятое приглашение — удаление проходит.
    rpc(owner, "delete_role", p_workspace=ws, p_key="temp")
    assert one(owner, "select count(*) from public.roles where workspace_id = %s and key = 'temp'", (ws,)) == 0
    # Уволенного перевели на «Наблюдатель», строка участника цела (история не теряется).
    assert one(owner, """select r.key from public.workspace_members m join public.roles r on r.id = m.role_id
                         where m.workspace_id = %s and m.user_id = %s""", (ws, emp)) == "viewer"


def test_role_with_an_open_invitation_cannot_be_deleted():
    owner = users(1)[0]
    ws = workspace_with(owner)
    rpc(owner, "save_role", p_workspace=ws, p_key="temp2", p_name="Временная 2", p_rank=40,
        p_permissions=["records.view", "members.view"])
    rpc(owner, "invite_member", p_workspace=ws, p_email=f"pending-{uuid.uuid4().hex[:6]}@example.com", p_role="temp2")
    denied("23503", rpc, owner, "delete_role", p_workspace=ws, p_key="temp2")


def test_role_with_only_an_expired_invitation_can_be_deleted():
    owner = users(1)[0]
    ws = workspace_with(owner)
    rpc(owner, "save_role", p_workspace=ws, p_key="temp3", p_name="Временная 3", p_rank=40,
        p_permissions=["records.view", "members.view"])
    rpc(owner, "invite_member", p_workspace=ws, p_email=f"old-{uuid.uuid4().hex[:6]}@example.com", p_role="temp3")
    # Приглашение просрочено: принять его уже нельзя, значит удалять роль оно не должно мешать.
    with db() as c:
        c.execute("update public.workspace_invitations set expires_at = now() - interval '1 day' "
                  "where workspace_id = %s and role_id = (select id from public.roles where workspace_id = %s and key = 'temp3')",
                  (ws, ws))
    rpc(owner, "delete_role", p_workspace=ws, p_key="temp3")
    assert one(owner, "select count(*) from public.roles where workspace_id = %s and key = 'temp3'", (ws,)) == 0
