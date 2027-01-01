"""Доработки по ревью PR #230–#235 (миграция 20261230170000): дыра transfer_record, найденная автопроверками.

Единый ответ на недоступную и несуществующую запись, запрет пустого ответственного, блокировка строки FOR UPDATE
до проверки прав и версии.
"""

from __future__ import annotations

import uuid

from crm_helpers import denied, rpc, users, workspace_with
from test_crm import op, push1, row


def own_lead(uid: str, ws: str) -> str:
    rid = str(uuid.uuid4())
    assert push1(uid, ws, op("crm_leads", rid, title="Клиент", owner_id=uid))["status"] == "applied"
    return rid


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


def test_role_with_edit_but_limited_scope_cannot_take_a_record_it_cannot_see():
    # Обход области видимости (ADR-096): у «Менеджера» есть records.edit, но область «отдел». Карточку чужого
    # отдела RLS ему прячет. Через transfer_record (в обход RLS) он не должен забрать её себе и затем читать.
    # can_edit проверяет только право, поэтому нужна отдельная проверка can_see. Ответ — как на несуществующую.
    owner, mgr = users(2)
    ws = workspace_with(owner, {mgr: "manager"})
    rpc(owner, "set_role_scope", p_workspace=ws, p_key="manager", p_scope="department")
    a = str(rpc(owner, "save_department", p_workspace=ws, p_id=None, p_name="Отдел А", p_parent=None, p_head=None))
    b = str(rpc(owner, "save_department", p_workspace=ws, p_id=None, p_name="Отдел Б", p_parent=None, p_head=None))
    rpc(owner, "set_member_department", p_workspace=ws, p_user=mgr, p_department=a)
    rid = str(uuid.uuid4())
    assert push1(owner, ws, op("crm_leads", rid, title="Чужая", department_id=b, owner_id=owner))["status"] == "applied"
    assert row(mgr, "crm_leads", rid) is None, "менеджер не видит карточку чужого отдела"
    denied("P0002", rpc, mgr, "transfer_record", p_entity="crm_leads", p_id=rid, p_new_owner=mgr)
    assert row(owner, "crm_leads", rid)["owner_id"] == owner, "владелец не сменился"
    assert row(mgr, "crm_leads", rid) is None, "менеджер так и не видит карточку"


def test_transfer_still_works_for_a_normal_handover():
    # Штатная передача по-прежнему проходит (фиксы не сломали рабочий сценарий).
    owner, emp, mate = users(3)
    ws = workspace_with(owner, {emp: "employee", mate: "employee"})
    rpc(owner, "set_role_scope", p_workspace=ws, p_key="employee", p_scope="own")
    rid = own_lead(emp, ws)
    assert rpc(emp, "transfer_record", p_entity="crm_leads", p_id=rid, p_new_owner=mate)["status"] == "applied"
    assert row(mate, "crm_leads", rid)["owner_id"] == mate
