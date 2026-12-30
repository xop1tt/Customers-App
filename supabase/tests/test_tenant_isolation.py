"""Изоляция организаций (Workspace = организация, tenant). Матричные проверки по каталогу базы.

Каждая проверка перебирает ВСЕ таблицы, внешние ключи и функции схемы `public`, а не отдельные примеры:
новая таблица, ссылка или RPC без защиты уронит тест сама. Сценарий: две организации с одинаковым набором данных
(отдел, поле, компания, контакт, лид, сделка, участник сделки, задача, заметка, комментарий, событие, файл,
значение поля, коллекция, чат, приглашение). Владелец организации B знает все id организации A (утечка id) и
пытается читать, вставлять, менять, удалять, переносить и ссылаться — через SQL под ролью `authenticated`
(как PostgREST) и через настоящий PostgREST по HTTP. Документ: docs/MULTI_TENANCY.md, ADR-108.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
import uuid

import httpx
import psycopg
import pytest

from conftest import ENV, URL, db
from crm_helpers import acting, email_of, one, q, rpc, see_all, users, workspace_with

T0 = "2026-11-01T10:00:00Z"

# Таблицы без workspace_id: личные данные учётной записи (user_id), справочники и каталог коннекторов.
NOT_TENANT = {"leads", "exclusions", "user_profiles", "user_settings", "permissions", "role_permissions",
              "market_apps", "market_versions", "chat_participants", "workspaces"}


def op(entity: str, **fields) -> dict:
    return {"op_id": str(uuid.uuid4()), "entity": entity, "id": str(uuid.uuid4()), "kind": "upsert",
            "fields": fields, "ts": {k: T0 for k in fields}, "base_version": 0}


def push(uid: str, ws: str, *ops: dict) -> None:
    res = rpc(uid, "crm_push", p_workspace=ws, p_device="isolation", p_ops=list(ops))["results"]
    assert all(r["status"] == "applied" for r in res), res


def seed(owner: str, ws: str, tag: str) -> dict[str, str]:
    """Полный набор данных одной организации; возвращает {таблица: id}."""
    ids: dict[str, str] = {"workspaces": ws}
    ids["departments"] = str(rpc(owner, "save_department", p_workspace=ws, p_id=None, p_name="Продажи", p_parent=None,
                                 p_head=None))
    pipe = q(owner, "select id from public.pipelines where workspace_id = %s", (ws,))[0][0]
    stage = q(owner, "select id from public.pipeline_stages where workspace_id = %s order by position limit 1", (ws,))[0][0]
    ids["pipelines"], ids["pipeline_stages"] = str(pipe), str(stage)
    field = op("custom_fields", entity_type="company", label="ИНН партнёра", kind="text")
    company = op("companies", name=f"Компания {tag}", inn="7700000000", department_id=ids["departments"])
    contact = op("contacts", first_name="Иван", company_id=company["id"])
    lead = op("crm_leads", title="Лид", person_name="Пётр")
    deal = op("deals", title="Сделка", pipeline_id=ids["pipelines"], stage_id=ids["pipeline_stages"],
              company_id=company["id"], amount=1000)
    link = op("deal_contacts", deal_id=deal["id"], contact_id=contact["id"], role="ЛПР")
    task = op("tasks", title="Позвонить", entity_type="deal", entity_id=deal["id"], assignee_id=owner)
    note = op("notes", body=f"Секрет {tag}", entity_type="company", entity_id=company["id"])
    comment = op("comments", body="Комментарий", entity_type="deal", entity_id=deal["id"])
    activity = op("activities", type="call", occurred_at=T0, summary="Звонок", entity_type="contact",
                  entity_id=contact["id"])
    att = op("attachments", entity_type="deal", entity_id=deal["id"], name="договор.pdf", mime="application/pdf", size=3)
    value = op("custom_field_values", field_id=field["id"], entity_type="company", entity_id=company["id"], value="1")
    coll = op("collections", visibility="workspace", entity_type="company", name="Важные", config={})
    push(owner, ws, field, company, contact, lead, deal, link, task, note, comment, activity, att, value, coll)
    for name, o in (("custom_fields", field), ("companies", company), ("contacts", contact), ("crm_leads", lead),
                    ("deals", deal), ("deal_contacts", link), ("tasks", task), ("notes", note), ("comments", comment),
                    ("activities", activity), ("attachments", att), ("custom_field_values", value),
                    ("collections", coll)):
        ids[name] = o["id"]
    one(owner, "insert into public.attachment_blobs (attachment_id, workspace_id, data) values (%s, %s, %s) returning 1",
        (att["id"], ws, base64.b64encode(b"pdf").decode()))
    ids["attachment_blobs"] = att["id"]
    one(owner, "insert into public.collection_user_prefs (collection_id, workspace_id, position) values (%s, %s, 1) returning 1",
        (coll["id"], ws))
    ids["collection_user_prefs"] = coll["id"]
    with db() as c:  # журнал конфликтов пишет crm_push; здесь — готовая строка для проверок доступа
        ids["sync_conflicts"] = str(c.execute(
            """insert into public.sync_conflicts (workspace_id, entity_type, entity_id, field, kept, lost, lost_by, kept_by)
               values (%s, 'companies', %s, 'name', '"a"', '"b"', %s, %s) returning id""",
            (ws, company["id"], owner, owner)).fetchone()[0])
    return ids


@pytest.fixture(scope="module")
def orgs():
    a_owner, a_admin, a_manager, a_emp, a_viewer, b_owner, b_emp, both = users(8)
    ws_a = str(workspace_with(a_owner, {a_admin: "admin", a_manager: "manager", a_emp: "employee", a_viewer: "viewer",
                                        both: "employee"}))
    ws_b = str(workspace_with(b_owner, {b_emp: "employee", both: "manager"}))
    # Проверяем изоляцию между организациями, а не видимость ролей: внутри своей организации участник видит всё.
    see_all(a_owner, ws_a)
    see_all(b_owner, ws_b)
    a, b = seed(a_owner, ws_a, "A"), seed(b_owner, ws_b, "B")
    for ids, owner, other, ws, tag in ((a, a_owner, a_emp, ws_a, "A"), (b, b_owner, b_emp, ws_b, "B")):
        conv = one(owner, "select public.chat_create_group(%s, 'Сделки', %s::uuid[])", (ws, [other]))["id"]
        ids["chat_conversations"] = str(conv)
        msg = one(owner, "select public.chat_send(%s, %s, '{}'::uuid[])", (conv, f"секретное сообщение {tag}"))
        ids["chat_messages"] = str(msg["id"])
        inv = rpc(owner, "invite_member", p_workspace=ws, p_email=f"inv-{uuid.uuid4().hex[:8]}@example.com",
                  p_role="employee")
        ids["workspace_invitations"] = str(inv["id"])
        rpc(owner, "touch_presence", p_workspace=ws, p_entity_type="deal", p_entity_id=ids["deals"])
    return {"a": a, "b": b, "ws_a": ws_a, "ws_b": ws_b, "a_owner": a_owner, "a_admin": a_admin,
            "a_manager": a_manager, "a_emp": a_emp, "a_viewer": a_viewer, "b_owner": b_owner, "b_emp": b_emp,
            "both": both}


def tenant_tables() -> list[str]:
    with db() as c:
        rows = c.execute("""select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
                            where n.nspname = 'public' and c.relkind in ('r', 'p')
                              and exists (select 1 from pg_attribute a where a.attrelid = c.oid
                                          and a.attname = 'workspace_id' and not a.attisdropped)
                            order by 1""").fetchall()
    return [r[0] for r in rows]


def all_tables() -> list[str]:
    with db() as c:
        return [r[0] for r in c.execute("""select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
                                           where n.nspname = 'public' and c.relkind in ('r', 'p') order by 1""")]


def superuser_rows(table: str, ws: str) -> list[dict]:
    with db() as c:
        return [r[0] for r in c.execute(f"select to_jsonb(t) from public.{table} t where workspace_id = %s", (ws,))]


def pk_of(table: str) -> list[str]:
    with db() as c:
        return [r[0] for r in c.execute(
            """select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
               where i.indrelid = %s::regclass and i.indisprimary order by a.attnum""", (f"public.{table}",))]


def has_priv(table: str, priv: str) -> bool:
    with db() as c:
        fn = "has_table_privilege" if priv == "DELETE" else "has_any_column_privilege"  # бывают права на столбцы
        return c.execute(f"select {fn}('authenticated', %s, %s)", (f"public.{table}", priv)).fetchone()[0]


# ------------------------------------------------------------------ каталог

def test_every_table_is_either_tenant_scoped_or_a_known_personal_or_catalog_table():
    unknown = sorted(set(all_tables()) - set(tenant_tables()) - NOT_TENANT)
    assert not unknown, f"таблица без workspace_id и без решения, чья она: {unknown} (docs/MULTI_TENANCY.md §2)"


def test_workspace_id_is_mandatory_and_references_workspaces():
    with db() as c:
        bad = c.execute("""select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
                           join pg_attribute a on a.attrelid = c.oid and a.attname = 'workspace_id'
                           where n.nspname = 'public' and c.relkind = 'r'
                             and (not a.attnotnull or not exists (
                                 select 1 from pg_constraint k where k.conrelid = c.oid and k.contype = 'f'
                                   and k.confrelid = 'public.workspaces'::regclass and k.conkey = array[a.attnum]))
                        """).fetchall()
    # Системные роли — общие шаблоны (workspace_id is null), свои роли организации — с workspace_id.
    bad = [b for b in bad if b != ("roles",)]
    assert not bad, f"workspace_id может быть пустым или не ссылается на workspaces: {bad}"


def test_no_policy_lets_a_row_through_without_a_check():
    with db() as c:
        bad = c.execute("""select tablename, policyname from pg_policies where schemaname = 'public' and tablename <> 'permissions'
                           and (coalesce(qual, '') in ('true', '') and cmd in ('SELECT', 'UPDATE', 'DELETE')
                                or coalesce(with_check, qual, '') in ('true', '') and cmd = 'INSERT')""").fetchall()
        anon = c.execute("""select tablename, policyname from pg_policies where schemaname = 'public'
                            and (roles && array['anon', 'public']::name[])""").fetchall()
    assert not bad, f"политики без условия: {bad}"
    assert not anon, f"политики для anon/public: {anon}"


# ------------------------------------------------------------------ чтение

def test_positive_control_each_org_sees_its_own_data(orgs):
    for t in tenant_tables():
        if orgs["a"].get(t) and has_priv(t, "SELECT"):
            n = one(orgs["a_owner"], f"select count(*) from public.{t} where workspace_id = %s", (orgs["ws_a"],))
            assert n > 0, f"{t}: владелец не видит свои данные — проверка изоляции была бы пустой"


@pytest.mark.parametrize("table", tenant_tables())
def test_outsider_reads_nothing_of_another_org(orgs, table):
    if not has_priv(table, "SELECT"):
        n, err = _try(orgs["b_owner"], f"select 1 from public.{table} limit 1", None)
        assert err == "42501", f"{table}: таблица без права SELECT читается напрямую"
        return  # данные отдают только RPC — они проверены в test_rpc_with_foreign_ids_is_denied
    for who in ("b_owner", "b_emp"):
        n = one(orgs[who], f"select count(*) from public.{table} where workspace_id = %s", (orgs["ws_a"],))
        assert n == 0, f"{who} видит {n} строк {table} организации A"
        if orgs["a"].get(table) and "id" in pk_of(table):
            n = one(orgs[who], f"select count(*) from public.{table} where id = %s", (orgs["a"][table],))
            assert n == 0, f"{who} читает {table} организации A по известному id"
        everything = one(orgs[who], f"select count(*) from public.{table} where workspace_id <> %s", (orgs["ws_b"],))
        assert everything == 0, f"{who} без фильтра видит в {table} строки чужих организаций"


def test_attachment_content_of_another_org_is_unreachable_by_id(orgs):
    att = orgs["a"]["attachment_blobs"]
    for who in ("b_owner", "b_emp"):
        assert q(orgs[who], "select data from public.attachment_blobs where attachment_id = %s", (att,)) == []


# ------------------------------------------------------------------ запись

def _try(uid: str, sql: str, params) -> tuple[int | None, str | None]:
    """(число строк, None) при успехе или (None, sqlstate) при отказе."""
    try:
        with acting(uid) as c:
            cur = c.execute(sql, params)
            return cur.rowcount, None
    except psycopg.Error as e:
        return None, e.sqlstate


@pytest.mark.parametrize("table", [t for t in tenant_tables() if has_priv(t, "INSERT")])
def test_insert_with_a_foreign_workspace_id_is_rejected(orgs, table):
    """Клиент подставляет organization_id (workspace_id) чужой организации в новую строку."""
    rows = superuser_rows(table, orgs["ws_a"])
    assert rows, f"нет образца строки {table}"
    row = dict(rows[0])
    for k in pk_of(table):
        if k in ("id", "attachment_id") and k in row:
            row[k] = str(uuid.uuid4())
    before = len(rows)
    n, err = _try(orgs["b_owner"], f"insert into public.{table} select * from jsonb_populate_record(null::public.{table}, %s)",
                  (json.dumps(row),))
    assert err is not None, f"{table}: вставка с workspace_id организации A прошла ({n})"
    assert len(superuser_rows(table, orgs["ws_a"])) == before


@pytest.mark.parametrize("table", [t for t in tenant_tables() if has_priv(t, "UPDATE") or has_priv(t, "DELETE")])
def test_foreign_rows_cannot_be_updated_or_deleted_by_id(orgs, table):
    rows = superuser_rows(table, orgs["ws_a"])
    key = pk_of(table)[0]
    target = rows[0][key]
    for who in ("b_owner", "b_emp"):
        n, err = _try(orgs[who], f"update public.{table} set {key} = {key} where {key} = %s", (target,))
        assert err is not None or n == 0, f"{who} изменил {table} организации A"
        n, err = _try(orgs[who], f"delete from public.{table} where {key} = %s", (target,))
        assert err is not None or n == 0, f"{who} удалил {table} организации A"
        if "deleted_at" in rows[0]:
            n, err = _try(orgs[who], f"update public.{table} set deleted_at = now() where {key} = %s", (target,))
            assert err is not None or n == 0, f"{who} мягко удалил {table} организации A"
    assert superuser_rows(table, orgs["ws_a"]) == rows


@pytest.mark.parametrize("table", [t for t in tenant_tables() if has_priv(t, "UPDATE")])
def test_own_row_cannot_be_moved_into_another_org(orgs, table):
    """Участник двух организаций (менеджер в B, сотрудник в A) переносит строку B в A сменой workspace_id."""
    rows = superuser_rows(table, orgs["ws_b"])
    key = pk_of(table)[0]
    for who in ("b_owner", "both"):
        n, err = _try(orgs[who], f"update public.{table} set workspace_id = %s where {key} = %s",
                      (orgs["ws_a"], rows[0][key]))
        assert err is not None or n == 0, f"{who} перенёс {table} в организацию A"
    assert superuser_rows(table, orgs["ws_b"]) == rows


def reference_columns() -> list[tuple[str, str, str]]:
    """(таблица, столбец, таблица-цель) для каждой ссылки между таблицами организаций, плюс entity_id."""
    tenant = set(tenant_tables())
    with db() as c:
        fks = c.execute("""select c.conrelid::regclass::text, a.attname, c.confrelid::regclass::text
                           from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
                           where c.contype = 'f' and array_length(c.conkey, 1) = 1
                             and c.connamespace = 'public'::regnamespace""").fetchall()
        poly = c.execute("""select table_name from information_schema.columns
                            where table_schema = 'public' and column_name = 'entity_id'""").fetchall()
    out = [(t.removeprefix("public."), col, ref.removeprefix("public.")) for t, col, ref in fks]
    out = [x for x in out if x[0] in tenant and x[2] in tenant and x[2] != "workspaces"]
    out += [(t, "entity_id", "companies") for (t,) in poly if t in tenant]
    return sorted(set(out))


REFS = reference_columns()


@pytest.mark.parametrize("table,col,ref", [r for r in REFS if has_priv(r[0], "UPDATE")])
def test_update_to_reference_a_foreign_row_is_rejected(orgs, table, col, ref):
    """Своя строка организации B не может ссылаться на строку организации A (иначе id и данные утекают через JOIN)."""
    key = pk_of(table)[0]
    mine = superuser_rows(table, orgs["ws_b"])[0][key]
    extra = ", entity_type = 'company'" if col == "entity_id" else ""
    n, err = _try(orgs["b_owner"], f"update public.{table} set {col} = %s{extra} where {key} = %s", (orgs["a"][ref], mine))
    assert err is not None, f"{table}.{col} принял ссылку на {ref} организации A"


@pytest.mark.parametrize("table,col,ref", [r for r in REFS if has_priv(r[0], "INSERT")])
def test_insert_referencing_a_foreign_row_is_rejected(orgs, table, col, ref):
    """Новая строка в своей организации со ссылкой на строку чужой — отказ."""
    row = dict(superuser_rows(table, orgs["ws_b"])[0])
    for k in pk_of(table):
        if k in ("id", "attachment_id"):
            row[k] = str(uuid.uuid4())
    row[col] = orgs["a"][ref]
    if col == "entity_id":
        row["entity_type"] = "companies" if table == "sync_conflicts" else "company"
    if "lost_by" in row:
        row["lost_by"] = orgs["b_owner"]
    n, err = _try(orgs["b_owner"], f"insert into public.{table} select * from jsonb_populate_record(null::public.{table}, %s)",
                  (json.dumps(row),))
    assert err is not None, f"{table}.{col}: вставлена строка организации B со ссылкой на {ref} организации A"


def test_reference_columns_without_client_writes_are_really_closed(orgs):
    """Ссылки, которые ставят только RPC: прямые INSERT и UPDATE клиентам запрещены правами на таблицу."""
    closed = [r for r in REFS if not has_priv(r[0], "UPDATE") and not has_priv(r[0], "INSERT")]
    assert closed, "список пуст — проверка ничего не проверяет"
    for table, col, ref in closed:
        n, err = _try(orgs["b_owner"], f"update public.{table} set {col} = {col}", None)
        assert err == "42501", f"{table}.{col}: прямой UPDATE не запрещён"


def test_push_cannot_reference_or_overwrite_foreign_rows(orgs):
    a, ws_b, b = orgs["a"], orgs["ws_b"], orgs["b_owner"]
    probes = [op("contacts", first_name="x", company_id=a["companies"]),
              op("deals", title="x", pipeline_id=a["pipelines"], stage_id=a["pipeline_stages"]),
              op("deal_contacts", deal_id=a["deals"], contact_id=orgs["b"]["contacts"]),
              op("tasks", title="x", entity_type="deal", entity_id=a["deals"]),
              op("custom_field_values", field_id=a["custom_fields"], entity_type="company",
                 entity_id=orgs["b"]["companies"], value="x"),
              op("companies", name="x", department_id=a["departments"])]
    overwrite = dict(op("companies", name="Перехват"), id=a["companies"])
    res = rpc(b, "crm_push", p_workspace=ws_b, p_device="x", p_ops=probes + [overwrite])["results"]
    assert all(r["status"] == "rejected" for r in res), res
    with db() as c:
        assert c.execute("select name from public.companies where id = %s", (a["companies"],)).fetchone()[0] == "Компания A"


# ------------------------------------------------------------------ RPC

def rpc_signatures() -> list[tuple[str, list[tuple[str, str]]]]:
    with db() as c:
        rows = c.execute("""select p.proname, coalesce(p.proargnames, '{}'), p.proargtypes::regtype[]::text[]
                            from pg_proc p where p.pronamespace = 'public'::regnamespace
                              and has_function_privilege('authenticated', p.oid, 'execute') order by 1""").fetchall()
    return [(name, list(zip(names, types))) for name, names, types in rows]


def dummy(orgs, name: str, typ: str):
    a = orgs["a"]
    by_name = {"p_workspace": orgs["ws_a"], "p_user": orgs["a_emp"], "p_conversation": a["chat_conversations"],
               "p_message": a["chat_messages"], "p_invitation": a["workspace_invitations"], "p_stage": a["pipeline_stages"],
               "p_move_to": a["pipeline_stages"], "p_id": a["departments"], "p_department": a["departments"],
               "p_entity_id": a["deals"], "p_manager": orgs["a_owner"], "p_head": orgs["a_owner"],
               "p_parent": a["departments"], "p_ids": [a["chat_messages"]], "p_users": [orgs["b_emp"]],
               "p_key": "employee", "p_role": "employee", "p_entity_type": "deal", "p_scope": "all",
               "p_entity": "companies", "p_confirm_name": "", "p_email": email_of(orgs["b_emp"])}
    if name in by_name:
        return by_name[name]
    return {"uuid": str(uuid.uuid4()), "text": "x", "integer": 1, "bigint": 0, "boolean": False, "jsonb": [],
            "uuid[]": [], "text[]": [], "date": None}[typ]


CROSS_ORG_RPC = [n for n, args in rpc_signatures()
                 if any(a in ("p_workspace", "p_conversation", "p_message", "p_invitation", "p_stage") for a, _ in args)]


@pytest.mark.parametrize("name", CROSS_ORG_RPC)
def test_rpc_with_foreign_ids_is_denied(orgs, name):
    """Каждая RPC, принимающая id организации или её объекта, вызывается владельцем B с id организации A."""
    args = dict(rpc_signatures())[name]
    params = {a: dummy(orgs, a, t) for a, t in args}
    sql = "select public.{}({})::text".format(name, ", ".join(
        f"{a} => %({a})s::{t}" for a, t in args))
    vals = {k: json.dumps(v) if isinstance(v, (dict, list)) and dict(args)[k] == "jsonb" else v for k, v in params.items()}
    before = {t: superuser_rows(t, orgs["ws_a"]) for t in ("workspace_members", "workspace_invitations", "roles",
                                                           "departments", "pipeline_stages", "chat_messages")}
    try:
        with acting(orgs["b_owner"]) as c:
            got = c.execute(sql, vals).fetchone()[0]
    except psycopg.Error as e:
        assert e.sqlstate in ("42501", "P0002", "28000", "22023", "23503", "02000"), f"{name}: {e.sqlstate} {e}"
        got = None
    leaked = got not in (None, "[]", "{}", "null", "") and not got.startswith('{"items": []') and got != "0"
    if leaked:
        data = json.loads(got) if got.startswith(("{", "[")) else got
        flat = json.dumps(data, ensure_ascii=False)
        for secret in ("Компания A", "секретное сообщение A", "Секрет A", orgs["ws_a"], email_of(orgs["a_owner"])):
            assert secret not in flat, f"{name} отдал владельцу B данные организации A: {flat[:300]}"
    after = {t: superuser_rows(t, orgs["ws_a"]) for t in before}
    assert after == before, f"{name} изменил данные организации A"


def foreign_marks(orgs) -> set[str]:
    """id объектов организации A и её участников, которых нет в B."""
    return {v for k, v in orgs["a"].items() if k != "workspaces"} | {orgs["ws_a"]} | {
        orgs[k] for k in ("a_owner", "a_admin", "a_manager", "a_emp", "a_viewer")}


def rows_of_b_mentioning_a(orgs) -> list[tuple[str, str]]:
    marks = foreign_marks(orgs)
    found = []
    # sync_ops — журнал самих запросов устройства (видит только автор): отклонённая попытка с чужим id
    # остаётся в нём как есть, это не ссылка на данные.
    for t in [t for t in tenant_tables() if t != "sync_ops"]:
        for r in superuser_rows(t, orgs["ws_b"]):
            text = json.dumps(r)
            found += [(t, m) for m in marks if m in text]
    return found


WS_RPC = [n for n, args in rpc_signatures() if any(a == "p_workspace" for a, _ in args)]


@pytest.mark.parametrize("name", WS_RPC)
def test_rpc_in_own_org_with_foreign_object_ids_is_denied(orgs, name):
    """Своя организация в p_workspace, но id пользователя, отдела, этапа, записи — из организации A."""
    assert rows_of_b_mentioning_a(orgs) == []
    args = dict(rpc_signatures())[name]
    params = {a: (orgs["ws_b"] if a == "p_workspace" else dummy(orgs, a, t)) for a, t in args}
    sql = "select public.{}({})::text".format(name, ", ".join(f"{a} => %({a})s::{t}" for a, t in args))
    vals = {k: json.dumps(v) if isinstance(v, (dict, list)) and dict(args)[k] == "jsonb" else v for k, v in params.items()}
    got = None
    try:
        with acting(orgs["b_owner"]) as c:
            got = c.execute(sql, vals).fetchone()[0]
    except psycopg.Error:
        pass
    for secret in ("Компания A", "секретное сообщение A", "Секрет A", email_of(orgs["a_owner"])):
        assert secret not in (got or ""), f"{name} отдал данные организации A: {got[:300]}"
    assert rows_of_b_mentioning_a(orgs) == [], f"{name} записал в организацию B ссылку на объект организации A"


# ------------------------------------------------------------------ роли внутри организации

def test_roles_inside_one_org_on_direct_writes(orgs):
    ws, a = orgs["ws_a"], orgs["a"]
    deal = a["deals"]
    upd = "update public.deals set title = %s where id = %s"
    n, err = _try(orgs["a_viewer"], upd, ("viewer", deal))
    assert err is not None or n == 0, "наблюдатель меняет сделку"
    n, err = _try(orgs["a_emp"], upd, ("employee", deal))
    assert err is not None or n == 0, "сотрудник меняет чужую сделку"
    assert _try(orgs["a_manager"], upd, ("Менеджер", deal)) == (1, None)
    own = op("deals", title="Своя", pipeline_id=a["pipelines"], stage_id=a["pipeline_stages"])
    push(orgs["a_emp"], ws, own)
    assert _try(orgs["a_emp"], upd, ("Своя, изменена", own["id"])) == (1, None), "сотрудник не меняет свою сделку"
    n, err = _try(orgs["a_emp"], "update public.deals set deleted_at = now() where id = %s", (own["id"],))
    assert err == "42501", "сотрудник без records.delete удаляет сделку"
    for who in ("a_owner", "a_admin", "a_manager", "a_emp", "a_viewer"):
        n, err = _try(orgs[who], "delete from public.deals where id = %s", (deal,))
        assert err is not None or n == 0, f"{who} физически удалил сделку"
    rpc_denied = [("a_viewer", "invite_member", dict(p_workspace=ws, p_email="x1@example.com", p_role="viewer")),
                  ("a_emp", "set_member_role", dict(p_workspace=ws, p_user=orgs["a_viewer"], p_role="employee")),
                  ("a_manager", "remove_member", dict(p_workspace=ws, p_user=orgs["a_emp"])),
                  ("a_admin", "delete_workspace", dict(p_workspace=ws, p_confirm_name="x")),
                  ("a_admin", "transfer_ownership", dict(p_workspace=ws, p_user=orgs["a_admin"]))]
    for who, fn, args in rpc_denied:
        with pytest.raises(psycopg.Error) as e:
            rpc(orgs[who], fn, **args)
        assert e.value.sqlstate in ("42501", "P0001"), f"{who} {fn}: {e.value}"
    with db() as c:
        assert c.execute("select title from public.deals where id = %s", (deal,)).fetchone()[0] == "Менеджер"


def test_member_of_two_orgs_gets_each_org_only_inside_it(orgs):
    both = orgs["both"]
    mine = {str(r[0]) for r in q(both, "select workspace_id from public.companies")}
    assert mine == {orgs["ws_a"], orgs["ws_b"]}
    # Запрос «для организации B» с id организации A ничего не возвращает и ничего не меняет.
    assert q(both, "select 1 from public.companies where workspace_id = %s and id = %s", (orgs["ws_b"], orgs["a"]["companies"])) == []
    res = rpc(both, "crm_push", p_workspace=orgs["ws_b"], p_device="x",
              p_ops=[dict(op("companies", name="подмена"), id=orgs["a"]["companies"])])["results"]
    assert res[0]["status"] == "rejected", res


# ------------------------------------------------------------------ через настоящий PostgREST (HTTP)

def token(uid: str) -> str:
    def b64(b: bytes) -> str:
        return base64.urlsafe_b64encode(b).rstrip(b"=").decode()
    now = int(time.time())
    head = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    body = b64(json.dumps({"sub": uid, "role": "authenticated", "aud": "authenticated", "email": email_of(uid),
                           "iat": now, "exp": now + 600}).encode())
    sig = b64(hmac.new(ENV["JWT_SECRET"].encode(), f"{head}.{body}".encode(), hashlib.sha256).digest())
    return f"{head}.{body}.{sig}"


@pytest.fixture(scope="module")
def http():
    with httpx.Client(base_url=f"{URL}/rest/v1", timeout=15) as c:
        yield c


def test_rest_api_cross_org_by_id_filter_and_spoofed_body(orgs, http):
    a, b_tok = orgs["a"], token(orgs["b_owner"])
    h = {"apikey": ENV["SUPABASE_ANON_KEY"], "authorization": f"Bearer {b_tok}", "content-type": "application/json",
         "prefer": "return=representation"}
    for table in ("companies", "contacts", "deals", "tasks", "notes", "attachments", "audit_log", "workspace_members"):
        r = http.get(f"/{table}?workspace_id=eq.{orgs['ws_a']}", headers=h)
        assert r.status_code == 200 and r.json() == [], (table, r.text)
    for table in ("companies", "deals", "notes", "chat_messages"):
        r = http.get(f"/{table}?id=eq.{a[table]}", headers=h)
        assert r.status_code == 403 or r.status_code == 200 and r.json() == [], (table, r.text)
    r = http.get(f"/attachment_blobs?attachment_id=eq.{a['attachment_blobs']}", headers=h)
    assert r.json() == []
    # Подмена organization_id в теле запроса.
    r = http.post("/companies", headers=h, json={"id": str(uuid.uuid4()), "workspace_id": orgs["ws_a"], "name": "Подмена"})
    assert r.status_code in (401, 403), r.text
    r = http.patch(f"/deals?id=eq.{a['deals']}", headers=h, json={"title": "Взлом"})
    assert r.status_code in (200, 204, 403) and r.text in ("", "[]") or r.status_code == 403, r.text
    r = http.delete(f"/companies?id=eq.{a['companies']}", headers=h)
    assert r.status_code in (200, 204, 401, 403) and r.text in ("", "[]") or r.status_code in (401, 403), r.text
    r = http.patch(f"/companies?id=eq.{orgs['b']['companies']}", headers=h, json={"workspace_id": orgs["ws_a"]})
    assert r.status_code in (400, 403, 409), r.text
    r = http.post("/rpc/crm_push", headers=h, json={"p_workspace": orgs["ws_a"], "p_device": "x", "p_ops": []})
    assert r.status_code in (401, 403), r.text
    r = http.post("/rpc/team_directory", headers=h, json={"p_workspace": orgs["ws_a"]})
    assert r.status_code in (401, 403) or r.json() in ([], None), r.text
    with db() as c:
        assert c.execute("select title from public.deals where id = %s", (a["deals"],)).fetchone()[0] != "Взлом"
        assert c.execute("select count(*) from public.companies where id = %s", (a["companies"],)).fetchone()[0] == 1


def test_rest_api_anon_key_alone_reads_and_writes_nothing(orgs, http):
    h = {"apikey": ENV["SUPABASE_ANON_KEY"], "authorization": f"Bearer {ENV['SUPABASE_ANON_KEY']}"}
    for table in tenant_tables():
        r = http.get(f"/{table}?limit=1", headers=h)
        assert r.status_code in (401, 403) or r.json() == [], (table, r.status_code, r.text)
    r = http.post("/companies", headers=h, json={"workspace_id": orgs["ws_a"], "name": "anon"})
    assert r.status_code in (401, 403), r.text


def test_forged_token_signed_with_another_secret_is_rejected(orgs, http):
    real = token(orgs["a_owner"])
    head, body, _ = real.split(".")
    fake = hmac.new(b"not-the-server-secret-but-32-chars-long!", f"{head}.{body}".encode(), hashlib.sha256).digest()
    forged = f"{head}.{body}.{base64.urlsafe_b64encode(fake).rstrip(b'=').decode()}"
    r = http.get(f"/companies?workspace_id=eq.{orgs['ws_a']}",
                 headers={"apikey": ENV["SUPABASE_ANON_KEY"], "authorization": f"Bearer {forged}"})
    assert r.status_code == 401, r.text


def test_presence_shows_a_colleague_card_only_if_you_may_see_it():
    """«Сейчас смотрят»: id записи чужого отдела не уходит коллеге с областью «свой отдел» (ADR-096)."""
    owner, a, b = users(3)
    ws = str(workspace_with(owner, {a: "employee", b: "employee"}))
    sales = str(rpc(owner, "save_department", p_workspace=ws, p_id=None, p_name="Продажи", p_parent=None, p_head=None))
    mkt = str(rpc(owner, "save_department", p_workspace=ws, p_id=None, p_name="Маркетинг", p_parent=None, p_head=None))
    rpc(owner, "set_member_department", p_workspace=ws, p_user=a, p_department=sales)
    rpc(owner, "set_member_department", p_workspace=ws, p_user=b, p_department=mkt)
    deal = op("companies", name="Клиент продаж", owner_id=a)
    push(a, ws, deal)
    rpc(a, "touch_presence", p_workspace=ws, p_entity_type="company", p_entity_id=deal["id"])
    seen = {p["user_id"]: p for p in rpc(owner, "touch_presence", p_workspace=ws)}
    assert seen[a]["entity_id"] == deal["id"], "владелец видит, какую карточку открыл сотрудник"
    rpc(owner, "set_role_scope", p_workspace=ws, p_key="employee", p_scope="department")
    seen = {p["user_id"]: p for p in rpc(b, "touch_presence", p_workspace=ws)}
    assert a in seen and seen[a]["entity_id"] is None and seen[a]["entity_type"] is None
    # Неизвестный тип или чужая запись — просто «онлайн», без ошибки.
    assert rpc(a, "touch_presence", p_workspace=ws, p_entity_type="nope", p_entity_id=str(uuid.uuid4())) is not None


# ------------------------------------------------------------------ RLS по индексу (нагрузка одной организации на всех)

# Небольшие таблицы членства и приглашений: в них пользователь видит и свои строки вне активного членства.
INDEX_PREFIX_EXEMPT = {"workspace_members", "workspace_invitations", "sync_ops", "collection_user_prefs"}


def test_every_tenant_policy_starts_from_the_users_own_organizations():
    """Каждая политика чтения и изменения сначала отсекает чужие организации массивом, вычисленным раз на запрос."""
    with db() as c:
        rows = c.execute("""select tablename, policyname, qual from pg_policies
                            where schemaname = 'public' and cmd in ('SELECT', 'UPDATE', 'DELETE', 'ALL')""").fetchall()
    tenant = set(tenant_tables()) - INDEX_PREFIX_EXEMPT
    bad = [(t, p) for t, p, qual in rows if t in tenant
           and "my_workspace_ids()" not in qual and not (t == "roles" and "workspace_id IS NULL" in qual)]
    assert not bad, f"политика без отсечения по своим организациям (docs/MULTI_TENANCY.md §7): {bad}"


def test_outsider_query_on_a_big_org_does_not_scan_its_rows():
    """Пользователь другой организации не заставляет базу читать строки большой организации."""
    owner, outsider = users(2)
    ws = str(workspace_with(owner))
    workspace_with(outsider)
    with db() as c:
        c.execute("set session_replication_role = replica")
        c.execute("""insert into public.companies (id, workspace_id, name, created_by, updated_by, version, server_seq,
                                                   created_at, updated_at, field_ts, field_ver)
                     select gen_random_uuid(), %s, 'Большая ' || g, %s, %s, 1, nextval('public.sync_seq'), now(), now(),
                            '{}', '{}' from generate_series(1, 20000) g""", (ws, owner, owner))
        c.execute("analyze public.companies")
    with acting(outsider) as c:
        plan = c.execute("explain (analyze, format json) select count(*) from public.companies where name like 'Большая 1%%'"
                         ).fetchone()[0][0]
    def walk(node):
        yield node
        for child in node.get("Plans", []):
            yield from walk(child)
    scanned = sum(n.get("Actual Rows", 0) + n.get("Rows Removed by Filter", 0) for n in walk(plan["Plan"])
                  if n.get("Relation Name") == "companies")
    assert scanned < 1000, f"запрос чужого пользователя прочитал {scanned} строк большой организации"
    with acting(owner) as c:
        assert c.execute("select count(*) from public.companies where workspace_id = %s", (ws,)).fetchone()[0] == 20000
