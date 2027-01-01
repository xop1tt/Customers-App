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


def test_orphan_workspace_with_seeded_scopes_is_purged_without_error():
    # Регрессия: теперь role_scopes есть у каждого нового пространства. При очистке брошенного пространства
    # каскад-удаление role_scopes дёргает триггер scope_changed, который пишет в crm_scope_events со ссылкой на
    # удаляемое пространство. Раньше private.purge_orphan_workspaces падала на этом по внешнему ключу (в CI это
    # роняло функцию обслуживания — 503). Теперь purge удаляет role_scopes заранее и должна отработать без ошибки.
    owner = make_user()
    ws = workspace_with(owner, {})
    assert scopes(ws), "у нового пространства есть строки role_scopes"
    with db() as c:
        c.execute("delete from public.workspace_members where workspace_id = %s", (ws,))
        c.execute("update public.workspaces set deleted_at = now() - interval '31 days' where id = %s", (ws,))
        purged = c.execute("select private.purge_orphan_workspaces()").fetchone()[0]
        gone = c.execute("select count(*) from public.workspaces where id = %s", (ws,)).fetchone()[0]
    assert purged >= 1
    assert gone == 0, "брошенное пространство удалено"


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
