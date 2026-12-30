"""Умолчания видимости для нового рабочего пространства (аудит 2026-12-28, важная проблема #3), миграция 20261230160000.

Новый воркспейс сразу получает строки role_scopes: сотрудник — «только свои», менеджер и наблюдатель — «отдел»,
администратор — «всё». Уже существующие воркспейсы не трогаются: без строк record_scope по-прежнему отдаёт «всё».
"""

from __future__ import annotations

from conftest import db
from crm_helpers import make_user, one, users, workspace_with
from test_crm import op, push1, row


def scopes(ws: str) -> dict[str, str]:
    with db() as c:
        rows = c.execute(
            "select r.key, rs.scope from public.role_scopes rs join public.roles r on r.id = rs.role_id "
            "where rs.workspace_id = %s", (ws,)).fetchall()
    return {k: s for k, s in rows}


def test_new_workspace_seeds_role_scope_defaults():
    owner = make_user()
    ws = workspace_with(owner, {})
    # Совпадает с defaultScope экрана ролей. Владельцу (ранг 100) строка не нужна — он всегда видит всё.
    assert scopes(ws) == {
        "admin": "all",            # ранг 80
        "head_of_sales": "department",  # ранг 75
        "team_lead": "department",      # ранг 70
        "manager": "department",
        "employee": "own",
        "viewer": "department",
    }


def test_employee_in_a_new_workspace_sees_only_own_records():
    owner, emp = users(2)
    ws = workspace_with(owner, {emp: "employee"})
    mine = op("companies", name="Моя", owner_id=emp)
    push1(emp, ws, mine)
    theirs = op("companies", name="Чужая")
    push1(owner, ws, theirs)
    assert row(emp, "companies", mine["id"]) is not None
    assert row(emp, "companies", theirs["id"]) is None      # по умолчанию сотрудник видит только свои
    assert row(owner, "companies", theirs["id"]) is not None  # владелец видит всё


def test_existing_workspace_without_role_scopes_keeps_seeing_all():
    owner, emp = users(2)
    ws = workspace_with(owner, {emp: "employee"})
    # Имитируем воркспейс, созданный до миграции: строк role_scopes нет.
    with db() as c:
        c.execute("delete from public.role_scopes where workspace_id = %s", (ws,))
    assert scopes(ws) == {}
    assert one(owner, "select count(*) from public.role_scopes where workspace_id = %s", (ws,)) == 0
    theirs = op("companies", name="Чужая")
    push1(owner, ws, theirs)
    # Без строк record_scope отдаёт 'all' — прежнее поведение сохраняется.
    assert row(emp, "companies", theirs["id"]) is not None
