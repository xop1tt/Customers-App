// Веб-слой на настоящем стенде (PostgreSQL + Supabase Auth + PostgREST, supabase/tests/stack): изоляция организаций
// и права через те же команды, что вызывает интерфейс. Запускается в CI cloud.yml с WEB_STACK_URL; без стенда
// (обычный `npm test`) набор не выполняется — это отмечено как пропуск, а не как успех.

import { beforeAll, describe, expect, it } from "vitest";
import type { CrmRecord, WsState } from "../types";
import { setConfig } from "./config";
import { call, init } from "./backend";
import { toBase64 } from "./files";

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL_ = env.WEB_STACK_URL ?? "";
const ANON = env.WEB_STACK_ANON ?? "";
const ADMIN = env.WEB_STACK_SERVICE ?? ""; // только для создания тестовых пользователей, не в веб-клиенте
const PASSWORD = ["Web", "Stack", "12345"].join("");
const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const mail = (who: string) => `web-${who}-${run}@example.test`;

async function createUser(who: string) {
  const res = await fetch(`${URL_}/auth/v1/admin/users`, {
    method: "POST", headers: { apikey: ADMIN, Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ email: mail(who), password: PASSWORD, email_confirm: true }),
  });
  expect(res.status).toBeLessThan(300);
}

async function as(who: string) {
  await call("logout", {});
  await call("cloud_sign_in", { email: mail(who), password: PASSWORD });
}

/** Прямой запрос к PostgREST с токеном пользователя — как злоумышленник с собственной сессией. */
const tokens = new Map<string, { access_token: string }>(); // один вход на пользователя: у Auth есть предел частоты входов
async function direct(who: string, method: string, path: string, body?: unknown) {
  let t = tokens.get(who);
  if (!t) {
    const res = await fetch(`${URL_}/auth/v1/token?grant_type=password`, {
      method: "POST", headers: { apikey: ANON, "Content-Type": "application/json" }, body: JSON.stringify({ email: mail(who), password: PASSWORD }),
    });
    t = (await res.json()) as { access_token: string };
    tokens.set(who, t);
  }
  const rest = await fetch(`${URL_}/rest/v1/${path}`, {
    method, headers: { apikey: ANON, Authorization: `Bearer ${t.access_token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: rest.status, body: await rest.json().catch(() => null) as unknown };
}

const list = async (entity: string, query: object = {}) => (await call("ws_list", { entity, query })) as { items: CrmRecord[]; total: number };
const names = (r: { items: CrmRecord[] }) => r.items.map((x) => x.name).sort();

describe.skipIf(!URL_)("веб-клиент на стенде: изоляция организаций и права", () => {
  let wsA = "", wsB = "", alpha = "", beta = "";

  beforeAll(async () => {
    setConfig({ url: URL_, anonKey: ANON });
    await init();
    setConfig({ url: URL_, anonKey: ANON }); // init читает config.json; в тесте адрес задан явно
    for (const who of ["a", "a2", "a3", "b"]) await createUser(who);
  });

  it("организация A: создание, список, поиск, правка, карточка", async () => {
    await as("a");
    const st = (await call("ws_create_workspace", { name: `Org A ${run}` })) as WsState;
    wsA = st.active!;
    alpha = ((await call("ws_save", { entity: "companies", id: null, fields: { name: "Альфа", phones: ["8 999 111-22-33"] } })) as CrmRecord).id;
    beta = ((await call("ws_save", { entity: "companies", id: null, fields: { name: "Бета" } })) as CrmRecord).id;
    expect(names(await list("companies"))).toEqual(["Альфа", "Бета"]);
    expect(names(await list("companies", { search: "альф" }))).toEqual(["Альфа"]);
    const saved = (await call("ws_save", { entity: "companies", id: alpha, fields: { inn: "7701234567" } })) as CrmRecord;
    expect(saved.version).toBe(2);
    expect(saved.dedupe_keys).toEqual(["phone:+79991112233", "inn:7701234567", "name:альфа"]);
    const card = (await call("ws_card", { entity: "companies", id: alpha })) as { record: CrmRecord; contacts: unknown[] };
    expect(card.record.name).toBe("Альфа");
    expect(card.contacts).toEqual([]);
    const dups = (await call("ws_duplicates", { entity: "companies", fields: { name: "ООО «Альфа»" }, except: null })) as CrmRecord[];
    expect(dups.map((d) => d.id)).toEqual([alpha]);
    // Наблюдатель в той же организации.
    // Наблюдатель в той же организации: приглашение и принятие — через веб-слой (W3).
    const inv = (await call("ws_invite", { email: mail("a2"), role: "viewer" })) as { id: string; token: string; link: string };
    expect(inv.link).toContain(`?invite=${encodeURIComponent(inv.token)}`);
    await as("a2");
    // Приглашение видно прямо в приложении (список «Вас приглашают»), а не только по ссылке из письма.
    const incoming = (await call("ws_incoming", {})) as { id: string; workspaceName: string }[];
    expect(incoming.map((i) => i.id)).toContain(inv.id);
    // Принять можно в приложении — по id и подтверждённой почте, без токена.
    const joined = (await call("ws_accept_incoming", { id: inv.id })) as WsState;
    expect(joined.active).toBe(wsA);
    expect((await call("ws_incoming", {})) as unknown[]).toHaveLength(0);
  });

  it("организация B не видит и не может изменить данные A ни через веб-слой, ни прямыми запросами", async () => {
    await as("b");
    wsB = ((await call("ws_create_workspace", { name: `Org B ${run}` })) as WsState).active!;
    expect(wsB).not.toBe(wsA);
    await call("ws_save", { entity: "companies", id: null, fields: { name: "Секрет B" } });
    expect(names(await list("companies"))).toEqual(["Секрет B"]);
    const st = (await call("ws_state", {})) as WsState;
    expect(st.workspaces.map((w) => w.id)).not.toContain(wsA);
    await expect(call("ws_switch", { id: wsA })).rejects.toMatchObject({ message: "Такого Workspace нет в списке." });
    await expect(call("ws_card", { entity: "companies", id: alpha })).rejects.toMatchObject({ message: "Запись не найдена." });
    // Чужой id в записи: сервер не даёт ни изменить, ни перехватить запись.
    await expect(call("ws_save", { entity: "companies", id: alpha, fields: { name: "Взлом" } })).rejects.toBeTruthy();
    // Прямые запросы с подменой workspace_id.
    expect((await direct("b", "GET", `companies?select=id,name&workspace_id=eq.${wsA}`)).body).toEqual([]);
    expect((await direct("b", "GET", `companies?select=id&id=eq.${alpha}`)).body).toEqual([]);
    const push = await direct("b", "POST", "rpc/crm_push", {
      p_workspace: wsA, p_device: "attack", p_ops: [{ op_id: crypto.randomUUID(), entity: "companies", id: alpha, kind: "upsert", fields: { name: "Взлом" }, ts: {}, base_version: 1 }],
    });
    expect(push.status).toBe(403);
    const moved = await direct("b", "PATCH", `companies?id=eq.${alpha}`, { workspace_id: wsB, name: "Взлом" });
    expect(Array.isArray(moved.body) ? moved.body : []).toEqual([]);
    const inserted = await direct("b", "POST", "companies", { workspace_id: wsA, name: "Подкидыш" });
    expect(inserted.status).toBeGreaterThanOrEqual(400);
  });

  it("наблюдатель A видит записи своей организации, но не может их менять", async () => {
    await as("a2");
    const st = (await call("ws_state", {})) as WsState;
    expect(st.active).toBe(wsA);
    expect(st.permissions).not.toContain("records.write");
    expect(names(await list("companies"))).toEqual(["Альфа", "Бета"]);
    await expect(call("ws_save", { entity: "companies", id: beta, fields: { name: "Правка наблюдателя" } })).rejects.toMatchObject({ message: "Недостаточно прав." });
  });

  it("удаление в корзину и восстановление; чужие попытки ничего не изменили", async () => {
    await as("a");
    expect(names(await list("companies"))).toEqual(["Альфа", "Бета"]);
    await call("ws_delete", { entity: "companies", id: beta });
    expect(names(await list("companies"))).toEqual(["Альфа"]);
    expect(names(await list("companies", { deleted: true }))).toEqual(["Бета"]);
    await call("ws_restore", { entity: "companies", id: beta });
    expect((await list("companies")).total).toBe(2);
    const cols = (await call("ws_collections", {})) as { builtin: string | null; count: number }[];
    expect(cols.length).toBeGreaterThan(0);
    await expect(call("run_search", {})).rejects.toMatchObject({ code: "web_unavailable" });
  });

  it("роль без «Участников» работает со списками; отклонённая запись истории задачи не теряется молча", async () => {
    await as("a");
    expect((await direct("a", "POST", "rpc/save_role", { p_workspace: wsA, p_key: "reader", p_name: "Только записи", p_rank: 30, p_permissions: ["records.view", "records.edit"] })).status).toBeLessThan(300);
    const token = (await direct("a", "POST", "rpc/invite_member", { p_workspace: wsA, p_email: mail("a3"), p_role: "reader" })).body as { token: string };
    expect((await direct("a3", "POST", "rpc/accept_invitation", { p_token: token.token })).body).toBe(wsA);
    const task = (await call("ws_save", { entity: "tasks", id: null, fields: { title: "Позвонить", entity_type: "company", entity_id: alpha } })) as CrmRecord;
    await as("a3");
    const st = (await call("ws_state", {})) as WsState;
    expect(st.permissions).not.toContain("members.view");
    expect(st.members).toEqual([]);
    expect(names(await list("companies"))).toEqual(["Альфа", "Бета"]);
    await expect(call("ws_save", { entity: "tasks", id: task.id, fields: { status: "done" } })).rejects.toMatchObject({ code: "history_rejected" });
    const card = (await call("ws_card", { entity: "tasks", id: task.id })) as { record: CrmRecord };
    expect(card.record.status).toBe("done");
  });

  it("порядок коллекций сохраняется на сервере; история этапов сделок доступна отчётам", async () => {
    await as("a");
    const before = ((await call("ws_collections", {})) as { id: string }[]).map((c) => c.id);
    await call("ws_reorder_collections", { ids: [...before].reverse() });
    expect(((await call("ws_collections", {})) as { id: string }[]).map((c) => c.id)).toEqual([...before].reverse());
    await call("ws_hide_collection", { id: before[0], hidden: true });
    expect(((await call("ws_collections", {})) as { id: string }[]).map((c) => c.id)).not.toContain(before[0]);
    const pipeline = (await list("pipelines")).items[0]!;
    const stages = (await list("pipeline_stages", { filters: [{ field: "pipeline_id", op: "eq", value: pipeline.id }] })).items;
    const deal = (await call("ws_save", { entity: "deals", id: null, fields: { title: "Сделка", pipeline_id: pipeline.id, stage_id: stages[0]!.id, company_id: alpha } })) as CrmRecord;
    await call("ws_save", { entity: "deals", id: deal.id, fields: { stage_id: stages[1]!.id } });
    const history = (await call("ws_stage_history", {})) as { deal_id: string; to_stage_id: string }[];
    expect(history.filter((h) => h.deal_id === deal.id).map((h) => h.to_stage_id)).toEqual([stages[0]!.id, stages[1]!.id]);
  });

  it("W2: серверный поиск по подстроке телефона и почты, сводные числа", async () => {
    await as("a");
    await call("ws_save", { entity: "contacts", id: null, fields: { first_name: "Иван", last_name: "Петров", emails: ["ivan.petrov@example.ru"], company_id: alpha } });
    expect(names(await list("companies", { search: "111-22" }))).toEqual(["Альфа"]);
    expect(names(await list("companies", { search: "9991112233" }))).toEqual(["Альфа"]); // цифры без пробелов и дефисов
    const contacts = await list("contacts", { search: "PETROV@EXAMPLE" });
    expect(contacts.items.map((c) => c.full_name)).toEqual(["Иван Петров"]);
    const stats = (await call("ws_stats", {})) as { companies: number; contacts: number; deals_open: number };
    expect(stats.companies).toBe(2);
    expect(stats.contacts).toBe(1);
    // Чужая организация не получает сводку A.
    expect((await direct("b", "POST", "rpc/crm_stats", { p_workspace: wsA })).status).toBe(403);
  });

  it("W3: команда, роли и отделы в вебе", async () => {
    await as("a");
    const team = (await call("ws_team", {})) as { user_id?: string; userId?: string }[];
    expect(team.length).toBeGreaterThanOrEqual(3);
    const roles = (await call("ws_roles", {})) as unknown;
    expect(roles).toBeTruthy();
    const dep = (await call("ws_save_department", { name: "Продажи" })) as { id: string };
    expect(((await call("ws_departments", {})) as { id: string; name: string }[]).map((d) => d.name)).toContain("Продажи");
    await call("ws_delete_department", { id: dep.id });
    expect(((await call("ws_departments", {})) as { id: string }[]).map((d) => d.id)).not.toContain(dep.id);
    // Наблюдатель не приглашает.
    await as("a2");
    await expect(call("ws_invite", { email: mail("b"), role: "viewer" })).rejects.toBeTruthy();
  });

  it("W4: импорт CSV с отменой, экспорт с журналом, вложения, чат", async () => {
    await as("a");
    const csv = "Компания;ИНН;Телефон;Контакт;Почта\r\nГамма;7709876543;+7 495 000-00-01;Мария;maria@gamma.ru\r\nАльфа;7701234567;;;\r\n";
    const data = toBase64(new TextEncoder().encode(csv));
    const read = (await call("ws_import_read", { name: "clients.csv", data })) as { rows: number; mapping: (string | null)[] };
    expect(read.rows).toBe(2);
    const done = (await call("ws_import_run", { name: "clients.csv", data, options: { mapping: read.mapping, duplicates: "link" } })) as { companies: number; contacts: number; batchId: string };
    expect(done.companies).toBe(1); // «Альфа» уже есть — связывается, не дублируется
    expect(done.contacts).toBe(1);
    expect(names(await list("companies"))).toEqual(["Альфа", "Бета", "Гамма"]);
    await call("ws_import_undo", { batch: done.batchId });
    expect(names(await list("companies"))).toEqual(["Альфа", "Бета"]);

    const exp = (await call("ws_export", { request: { entity: "companies", format: "xlsx", fields: ["name", "inn"], lang: "ru" }, path: "web-download:companies.xlsx" })) as { count: number };
    expect(exp.count).toBe(2);
    const log = (await direct("a", "GET", `audit_log?select=action&workspace_id=eq.${wsA}&action=eq.export`)).body as unknown[];
    expect(log.length).toBeGreaterThan(0);
    // Наблюдатель без права экспорта файл не получает.
    await as("a2");
    await expect(call("ws_export", { request: { entity: "companies", format: "csv", fields: ["name"], lang: "ru" }, path: "web-download:x.csv" })).rejects.toBeTruthy();

    await as("a");
    const att = (await call("ws_attach_add", { entityType: "company", entityId: alpha, name: "договор.txt", mime: "text/plain", data: toBase64(new TextEncoder().encode("Договор")) })) as CrmRecord;
    expect(att.name).toBe("договор.txt");
    expect(await call("ws_attach_save", { id: att.id, path: "web-download:договор.txt" })).toBe("договор.txt");
    expect((await direct("b", "GET", `attachment_blobs?select=attachment_id&attachment_id=eq.${att.id}`)).body).toEqual([]);

    const chat = (await call("ws_chat", { action: "chat_create_group", args: { title: "Отдел продаж", members: [] } })) as { id: string };
    await call("ws_chat", { action: "chat_send", args: { conversation: chat.id, body: "Привет из веба" } });
    const msgs = (await call("ws_chat", { action: "chat_messages", args: { conversation: chat.id } })) as { messages: { body: string }[] };
    expect(msgs.messages.map((m) => m.body)).toContain("Привет из веба");
    await expect(call("ws_chat", { action: "chat_drop_everything", args: {} })).rejects.toMatchObject({ code: "bad_action" });
    const poll = (await call("ws_chat_poll", {})) as { live: boolean };
    expect(poll.live).toBe(false);
  });
});
