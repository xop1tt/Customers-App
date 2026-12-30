"""Доработки по ревью PR #230–#235 (миграция 20261230170000): дыры, найденные автопроверками.

transfer_record — единый ответ на недоступную и несуществующую запись, запрет пустого ответственного, блокировка
строки. accept_invitation_by_id / decline_invitation — единый ответ на чужое и несуществующее приглашение.
"""

from __future__ import annotations

import uuid

from crm_helpers import denied, email_of, rpc, users, workspace_with
from test_crm import op, push1, row


def own_lead(uid: str, ws: str) -> str:
    rid = str(uuid.uuid4())
    assert push1(uid, ws, op("crm_leads", rid, title="Клиент", owner_id=uid))["status"] == "applied"
    return rid


# ---------------------------------------------------------------- transfer_record (#232)

def test_transfer_of_missing_record_is_not_found():
    owner, emp, mate = users(3)
    ws = workspace_with(owner, {emp: "employee", mate: "employee"})
    rpc(owner, "set_role_scope", p_workspace=ws, p_key="employee", p_scope="own")
    denied("P0002", rpc, emp, "transfer_record", p_entity="crm_leads", p_id=str(uuid.uuid4()), p_new_owner=mate)


def test_transfer_of_a_foreign_workspace_record_is_indistinguishable_from_missing():
    # Запись чужой организации и выдуманный id отвечают одинаково (P0002), чтобы по разнице ответов нельзя было
    # проверить, существует ли UUID в другой организации. До фикса чужая запись давала 42501 «not a member».
    owner_a, emp_a = users(2)
    ws_a = workspace_with(owner_a, {emp_a: "employee"})
    rid = own_lead(emp_a, ws_a)
    owner_b, emp_b = users(2)
    workspace_with(owner_b, {emp_b: "employee"})
    denied("P0002", rpc, emp_b, "transfer_record", p_entity="crm_leads", p_id=rid, p_new_owner=owner_b)
    denied("P0002", rpc, emp_b, "transfer_record", p_entity="crm_leads", p_id=str(uuid.uuid4()), p_new_owner=owner_b)


def test_transfer_rejects_null_new_owner():
    owner, emp, mate = users(3)
    ws = workspace_with(owner, {emp: "employee", mate: "employee"})
    rpc(owner, "set_role_scope", p_workspace=ws, p_key="employee", p_scope="own")
    rid = own_lead(emp, ws)
    denied("22023", rpc, emp, "transfer_record", p_entity="crm_leads", p_id=rid, p_new_owner=None)
    assert row(owner, "crm_leads", rid)["owner_id"] == emp  # ответственный не обнулился


def test_transfer_still_works_for_a_normal_handover():
    # Штатная передача по-прежнему проходит (фиксы не сломали рабочий сценарий).
    owner, emp, mate = users(3)
    ws = workspace_with(owner, {emp: "employee", mate: "employee"})
    rpc(owner, "set_role_scope", p_workspace=ws, p_key="employee", p_scope="own")
    rid = own_lead(emp, ws)
    assert rpc(emp, "transfer_record", p_entity="crm_leads", p_id=rid, p_new_owner=mate)["status"] == "applied"
    assert row(mate, "crm_leads", rid)["owner_id"] == mate


# ---------------------------------------------------------------- приглашения по id (#233)

def invited(owner: str, ws: str, invitee_email: str) -> str:
    return str(rpc(owner, "invite_member", p_workspace=ws, p_email=invitee_email, p_role="employee")["id"])


def test_accept_by_id_for_another_email_looks_like_a_missing_invitation():
    owner, invitee, stranger = users(3)
    ws = workspace_with(owner, {})
    inv = invited(owner, ws, email_of(invitee))
    # stranger (другая подтверждённая почта) не отличает живое чужое приглашение от несуществующего.
    e_foreign = denied("22023", rpc, stranger, "accept_invitation_by_id", p_invitation=inv)
    e_missing = denied("22023", rpc, stranger, "accept_invitation_by_id", p_invitation=str(uuid.uuid4()))
    assert str(e_foreign) == str(e_missing), "ответы должны совпадать до буквы"
    # Настоящий адресат по-прежнему принимает это же приглашение.
    assert rpc(invitee, "accept_invitation_by_id", p_invitation=inv) == ws


def test_decline_for_another_email_looks_like_a_missing_invitation():
    owner, invitee, stranger = users(3)
    ws = workspace_with(owner, {})
    inv = invited(owner, ws, email_of(invitee))
    e_foreign = denied("P0002", rpc, stranger, "decline_invitation", p_invitation=inv)
    e_missing = denied("P0002", rpc, stranger, "decline_invitation", p_invitation=str(uuid.uuid4()))
    assert str(e_foreign) == str(e_missing)
    # Чужак не закрыл приглашение — настоящий адресат ещё может его принять.
    assert rpc(invitee, "accept_invitation_by_id", p_invitation=inv) == ws
