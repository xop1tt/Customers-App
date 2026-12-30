"""Передача клиента коллеге (аудит 2026-12-28, важная проблема #1), миграция 20261230140000.

Сотрудник с видимостью «Только свои» не мог отдать своего клиента другому: обычная смена ответственного через
crm_push отклоняется (после передачи он теряет видимость). Отдельная операция transfer_record это разрешает,
проверяя, что передающий и так вправе менять карточку, а новый ответственный — активный участник.
"""

from __future__ import annotations

import uuid

from crm_helpers import denied, make_user, one, rpc, users, workspace_with
from test_crm import op, push1, row

LATER = "2027-01-01T00:00:00Z"


def own_scope(owner: str, ws: str) -> None:
    # Ставим «Сотруднику» видимость «Только свои» — умолчание роли, при котором и проявляется проблема.
    rpc(owner, "set_role_scope", p_workspace=ws, p_key="employee", p_scope="own")


def team():
    owner, emp, mate = users(3)
    ws = workspace_with(owner, {emp: "employee", mate: "employee"})
    own_scope(owner, ws)
    return owner, emp, mate, ws


def own_lead(uid: str, ws: str) -> str:
    rid = str(uuid.uuid4())
    assert push1(uid, ws, op("crm_leads", rid, title="Клиент", owner_id=uid))["status"] == "applied"
    return rid


def test_direct_owner_change_by_own_scope_employee_is_rejected():
    # Сама дыра: own-only сотрудник не может сменить ответственного обычной выгрузкой — теряет видимость.
    owner, emp, mate, ws = team()
    rid = own_lead(emp, ws)
    res = push1(emp, ws, op("crm_leads", rid, ts=LATER, base=1, owner_id=mate))
    assert res["status"] == "rejected"
    assert row(owner, "crm_leads", rid)["owner_id"] == emp  # ответственный не сменился


def test_employee_transfers_own_client_to_a_colleague():
    owner, emp, mate, ws = team()
    rid = own_lead(emp, ws)
    assert rpc(emp, "transfer_record", p_entity="crm_leads", p_id=rid, p_new_owner=mate)["status"] == "applied"
    # Ответственный — коллега; бывший владелец свою запись больше не видит, коллега видит.
    assert row(mate, "crm_leads", rid)["owner_id"] == mate
    assert row(emp, "crm_leads", rid) is None


def test_transfer_keeps_department_unchanged():
    # Отдел карточки при передаче не меняется (переезд — решение владельца, пакет 2).
    owner, emp, mate, ws = team()
    rid = own_lead(emp, ws)
    before = row(owner, "crm_leads", rid).get("department_id")
    rpc(emp, "transfer_record", p_entity="crm_leads", p_id=rid, p_new_owner=mate)
    assert row(owner, "crm_leads", rid).get("department_id") == before


def test_manager_can_transfer_any_record():
    owner, emp, mate, mgr = users(4)
    ws = workspace_with(owner, {emp: "employee", mate: "employee", mgr: "manager"})
    own_scope(owner, ws)
    rid = own_lead(emp, ws)
    assert rpc(mgr, "transfer_record", p_entity="crm_leads", p_id=rid, p_new_owner=mate)["status"] == "applied"
    assert row(mgr, "crm_leads", rid)["owner_id"] == mate


def test_viewer_without_edit_cannot_transfer():
    owner, emp, mate, viewer = users(4)
    ws = workspace_with(owner, {emp: "employee", mate: "employee", viewer: "viewer"})
    own_scope(owner, ws)
    rid = own_lead(emp, ws)
    denied("42501", rpc, viewer, "transfer_record", p_entity="crm_leads", p_id=rid, p_new_owner=mate)


def test_cannot_transfer_to_a_non_member():
    owner, emp, mate, ws = team()
    outsider = make_user()
    rid = own_lead(emp, ws)
    denied("23503", rpc, emp, "transfer_record", p_entity="crm_leads", p_id=rid, p_new_owner=outsider)


def test_transfer_is_logged_as_owner_change():
    owner, emp, mate, ws = team()
    rid = own_lead(emp, ws)
    rpc(emp, "transfer_record", p_entity="crm_leads", p_id=rid, p_new_owner=mate)
    assert one(owner, "select count(*) from public.audit_log where workspace_id = %s and entity_id = %s "
                      "and action = 'owner_change'", (ws, rid)) >= 1


def test_non_crm_entity_cannot_be_transferred():
    owner, emp, mate, ws = team()
    denied("22023", rpc, emp, "transfer_record", p_entity="notes", p_id=str(uuid.uuid4()), p_new_owner=mate)
