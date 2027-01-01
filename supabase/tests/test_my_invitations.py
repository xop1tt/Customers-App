"""Приглашения в приложении (аудит 2026-12-28, важная проблема #2), миграция 20261230150000.

Раньше список «Вас приглашают» в приложении и в вебе всегда был пуст. Теперь my_invitations отдаёт приглашения
по подтверждённой почте вошедшего, а accept_invitation_by_id / decline_invitation дают принять или отклонить их
прямо в приложении, без токена из письма.
"""

from __future__ import annotations

import uuid

from crm_helpers import denied, email_of, make_user, q, rpc


def ws_and_invite(role: str = "employee", invitee_confirmed: bool = True):
    owner = make_user()
    ws = rpc(owner, "create_workspace", p_name=f"WS {uuid.uuid4().hex[:6]}")
    invitee = make_user(confirmed=invitee_confirmed)
    inv = rpc(owner, "invite_member", p_workspace=ws, p_email=email_of(invitee), p_role=role)
    return owner, ws, invitee, inv


def mine(uid: str):
    return q(uid, "select id, workspace_name, role_name, invited_by_name, expires_at "
                  "from public.my_invitations() order by created_at")


def test_confirmed_invitee_sees_the_invitation():
    owner, ws, invitee, inv = ws_and_invite(role="manager")
    rows = mine(invitee)
    assert len(rows) == 1
    inv_id, ws_name, role_name, by_name, _exp = rows[0]
    assert str(inv_id) == inv["id"]
    assert role_name == "Менеджер"
    assert by_name == email_of(owner).split("@")[0]  # имя приглашающего, не пусто


def test_accept_by_id_joins_and_clears_the_list():
    owner, ws, invitee, inv = ws_and_invite(role="manager")
    assert rpc(invitee, "accept_invitation_by_id", p_invitation=inv["id"]) == ws
    # Стал активным участником, приглашение исчезло из списка.
    assert q(invitee, "select count(*) from public.workspace_members where workspace_id = %s "
                      "and user_id = %s and status = 'active'", (ws, invitee))[0][0] == 1
    assert mine(invitee) == []
    # Повторно принять уже нельзя.
    denied("22023", rpc, invitee, "accept_invitation_by_id", p_invitation=inv["id"])


def test_decline_clears_the_list_and_blocks_accept():
    owner, ws, invitee, inv = ws_and_invite()
    rpc(invitee, "decline_invitation", p_invitation=inv["id"])
    assert mine(invitee) == []
    denied("22023", rpc, invitee, "accept_invitation_by_id", p_invitation=inv["id"])


def test_owner_revoke_hides_it_from_the_invitee():
    owner, ws, invitee, inv = ws_and_invite()
    rpc(owner, "revoke_invitation", p_invitation=inv["id"])
    assert mine(invitee) == []
    denied("22023", rpc, invitee, "accept_invitation_by_id", p_invitation=inv["id"])


def test_unconfirmed_email_sees_nothing_and_cannot_accept():
    owner, ws, invitee, inv = ws_and_invite(invitee_confirmed=False)
    assert mine(invitee) == []
    denied("42501", rpc, invitee, "accept_invitation_by_id", p_invitation=inv["id"])


def test_cannot_accept_an_invitation_for_another_email():
    owner, ws, invitee, inv = ws_and_invite()
    other = make_user()  # подтверждён, но приглашение не на его почту
    assert mine(other) == []
    denied("42501", rpc, other, "accept_invitation_by_id", p_invitation=inv["id"])
