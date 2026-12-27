// Веб-реализация команд интерфейса (ADR-109): тот же `call(cmd, args)`, что у Rust-ядра, но данные идут прямо
// в PostgREST и Supabase Auth от имени пользователя. Права и изоляция организаций проверяет PostgreSQL (RLS, RPC
// `crm_push`), поэтому здесь нет ни своего сервера прав, ни серверного ключа. Полной копии данных в браузере нет:
// каждый список — запрос к серверу с фильтром, сортировкой и страницей.
//
// Учётная запись — `account.ts` (W3), команда, чат и коннекторы — `team.ts` (W3–W4), импорт, экспорт и
// вложения — `files.ts` (W4). Команды, которым нужен компьютер (поиск клиентов, резервные копии, отправка почты
// через SMTP, обновления), отвечают ошибкой `web_unavailable`; их разделы в вебе скрыты (`lib/webScope.ts`).

import type {
  AccountPrefs, BootInfo, CrmRecord, DevicePrefs, SessionInfo, Snapshot, SearchStatus, WorkspaceInfo, WsCard, WsCollection, WsConflict, WsMember, WsQuery, WsState,
} from "../types";
import { DEFAULT_DEVICE } from "../../state/store";
import { loadConfig } from "./config";
import { currentSession, dropSession, onSessionExpired, rest, rpc, setSessionName, signIn, signOut, WebError, type WebSession } from "./http";
import { listParams, queryFromConfig, quote } from "./query";
import * as account from "./account";
import { resetTeam, teamCall, type TeamContext } from "./team";
import { filesCall, type FilesContext } from "./files";
import { byType, entity, type EntityInfo } from "./schema";
import { keys as dedupeKeys } from "./dedupe";

type Handler = (p: unknown) => void;
const listeners = new Map<string, Set<Handler>>();

export function listen(event: string, handler: Handler): () => void {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event)!.add(handler);
  return () => listeners.get(event)?.delete(handler);
}

function emit(event: string, payload: unknown = null) {
  listeners.get(event)?.forEach((h) => h(payload));
}

export const VERSION = (import.meta.env.VITE_APP_VERSION as string | undefined) ?? "web";
const UNAVAILABLE = "В веб-версии это недоступно: функция работает в приложении для Windows.";

// ---------------------------------------------------------------- хранилище браузера

function store(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}
function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = store()?.getItem(key);
    return raw ? { ...fallback, ...(JSON.parse(raw) as T) } : fallback;
  } catch {
    return fallback;
  }
}
const writeJson = (key: string, v: unknown) => store()?.setItem(key, JSON.stringify(v));

/** Имя этого браузера для журнала операций `sync_ops.device`. */
function deviceId(): string {
  const k = "customers.web.device";
  let id = store()?.getItem(k) ?? "";
  if (!id) {
    id = `web-${crypto.randomUUID()}`;
    store()?.setItem(k, id);
  }
  return id;
}

const DEFAULT_ACCOUNT: AccountPrefs = {
  autoSearchMinutes: 0, newLeadsSearches: 1, signature: "", backupDirectory: "", autoBackup: false, backupHours: 24, keepBackups: 10, dataPath: null,
  notifyNewLeads: false, notifyErrors: true, notifySync: false, notifyMessages: true, mailAccount: "", mailDelivery: "app", confirmCalls: true,
  confirmCallsVersion: 0, callApp: "", welcomeDone: true, exportLastTab: "",
};

const deviceKey = "customers.web.device-prefs";
const accountKey = (user: string) => `customers.web.account.${user}`;
const activeKey = (user: string) => `customers.web.workspace.${user}`;

function platform(): BootInfo["platform"] {
  const p = typeof navigator === "undefined" ? "" : `${navigator.platform} ${navigator.userAgent}`.toLowerCase();
  return p.includes("win") ? "windows" : "linux";
}

let avatar: { user: string; data: string | null } | null = null;

function sessionInfo(s: WebSession): SessionInfo {
  const u = s.user;
  return {
    id: u.id, displayName: u.name, avatar: avatar?.user === u.id ? avatar.data : null,
    cloudUser: { id: u.id, email: u.email, newEmail: u.newEmail, confirmed: u.confirmed }, databasePath: "",
  };
}

/** Имя и фото из `user_profiles` (их видят участники Workspace) — как сверка профиля в приложении. */
async function loadProfile(s: WebSession): Promise<void> {
  const r = await rest<{ display_name: string | null; avatar_data: string | null }[]>("GET", `user_profiles?select=display_name,avatar_data&user_id=eq.${s.user.id}`).catch(() => null);
  const row = r?.data?.[0];
  avatar = { user: s.user.id, data: row?.avatar_data ?? null };
  const name = row?.display_name?.trim();
  if (name && name !== s.user.name) setSessionName(name);
}

async function setProfile(name: unknown, image: unknown): Promise<SessionInfo> {
  const s = requireSession();
  if (typeof name === "string") {
    const n = account.checkedName(name);
    await rest("PATCH", `user_profiles?user_id=eq.${s.user.id}`, { display_name: n }, { Prefer: "return=minimal" });
    setSessionName(n);
  }
  if (typeof image === "string") {
    const a = image.trim();
    if (a && (!a.startsWith("data:image/") || a.length > 60_000)) throw new WebError("Картинка не подходит: нужен небольшой снимок в формате PNG, JPEG или WebP.", "bad_avatar");
    await rest("PATCH", `user_profiles?user_id=eq.${s.user.id}`, { avatar_data: a || null }, { Prefer: "return=minimal" });
    avatar = { user: s.user.id, data: a || null };
  }
  const info = sessionInfo(requireSession());
  emit("session-changed", info);
  return info;
}

function requireSession(): WebSession {
  const s = currentSession();
  if (!s) throw new WebError("Сессия завершена. Войдите снова.", "session_expired", 401);
  return s;
}

// ---------------------------------------------------------------- рабочие пространства

let catalog: { user: string; workspaces: WorkspaceInfo[]; members: WsMember[] } | null = null;

async function loadCatalog(force = false): Promise<NonNullable<typeof catalog>> {
  const s = requireSession();
  if (catalog && catalog.user === s.user.id && !force) return catalog;
  // При первом входе у пользователя появляется личное пространство (идемпотентно, как в приложении).
  await rpc("ensure_personal_workspace");
  const list = await rpc<Record<string, unknown>[]>("my_workspaces");
  const workspaces: WorkspaceInfo[] = (Array.isArray(list) ? list : [])
    .map((w) => ({
      id: String(w.id ?? ""), name: String(w.name ?? ""), personal: Boolean(w.personal), role: String(w.role ?? "viewer"), roleName: String(w.role_name ?? ""),
      rank: Number(w.rank ?? 0), permissions: Array.isArray(w.permissions) ? (w.permissions as unknown[]).map(String) : [], members: Number(w.members ?? 1),
      remote: true, defaultCurrency: String(w.default_currency ?? "RUB").trim() || "RUB",
    }))
    .filter((w) => w.id);
  catalog = { user: s.user.id, workspaces, members: [] };
  const active = activeId(catalog);
  if (active) catalog.members = await membersFor(catalog, active);
  return catalog;
}

function activeId(c: NonNullable<typeof catalog>): string | null {
  const saved = store()?.getItem(activeKey(c.user));
  if (saved && c.workspaces.some((w) => w.id === saved)) return saved;
  return (c.workspaces.find((w) => !w.personal) ?? c.workspaces[0])?.id ?? null;
}

/** Участники — только для ролей с `members.view`: роль «только записи» без этого права работает со списками CRM. */
async function membersFor(c: NonNullable<typeof catalog>, ws: string): Promise<WsMember[]> {
  if (!c.workspaces.find((w) => w.id === ws)?.permissions.includes("members.view")) return [];
  return loadMembers(ws).catch((e: unknown) => {
    if (e instanceof WebError && e.code === "forbidden") return [];
    throw e;
  });
}

async function loadMembers(ws: string): Promise<WsMember[]> {
  const list = await rpc<Record<string, unknown>[]>("workspace_members_list", { p_workspace: ws });
  return (Array.isArray(list) ? list : []).map((m) => ({
    userId: String(m.user_id ?? ""), displayName: String(m.display_name ?? ""), role: String(m.role ?? ""), roleName: String(m.role_name ?? ""),
    rank: Number(m.rank ?? 0), avatarPath: typeof m.avatar_path === "string" ? m.avatar_path : null, email: typeof m.email === "string" ? m.email : null,
  }));
}

async function wsState(force = false): Promise<WsState> {
  const c = await loadCatalog(force);
  const active = activeId(c);
  return {
    isCloud: true, me: c.user, workspaces: c.workspaces, active, permissions: c.workspaces.find((w) => w.id === active)?.permissions ?? [],
    members: c.members, pending: 0, rejected: 0, conflicts: 0, syncing: false, lastSync: new Date().toISOString(), error: null,
  };
}

async function active(): Promise<{ ws: string; me: string; perms: Set<string> }> {
  const c = await loadCatalog();
  const ws = activeId(c);
  if (!ws) throw new WebError("Нет рабочего пространства.", "no_workspace");
  return { ws, me: c.user, perms: new Set(c.workspaces.find((w) => w.id === ws)?.permissions ?? []) };
}

// ---------------------------------------------------------------- чтение

/**
 * Сервер с поиском W2 (`search_text`, миграция 20261208140000). Старый сервер организации без миграции отвечает
 * ошибкой про неизвестный столбец — тогда поиск переходит на прежние условия по полям до перезагрузки страницы.
 */
let serverSearch = true;
const noSearchText = (e: unknown) => serverSearch && e instanceof WebError && /search_text/.test(e.message);

async function withSearch<T>(q: WsQuery, f: (server: boolean) => Promise<T>): Promise<T> {
  try {
    return await f(serverSearch);
  } catch (e) {
    if (!q.search?.trim() || !noSearchText(e)) throw e;
    serverSearch = false;
    return f(false);
  }
}

async function list(table: string, q: WsQuery = {}): Promise<{ items: CrmRecord[]; total: number }> {
  const e = entity(table);
  const { ws, me } = await active();
  return withSearch(q, async (server) => {
    const p = listParams(e, q, ws, me, new Date(), true, server);
    const res = await rest<CrmRecord[]>("GET", `${e.table}?${p}`, undefined, { Prefer: "count=exact" });
    return { items: res.data ?? [], total: res.total ?? res.data?.length ?? 0 };
  });
}

async function count(e: EntityInfo, q: WsQuery, ws: string, me: string): Promise<number> {
  return withSearch(q, async (server) => {
    const p = listParams(e, q, ws, me, new Date(), false, server);
    p.set("select", "id");
    p.set("limit", "0");
    const res = await rest<unknown[]>("GET", `${e.table}?${p}`, undefined, { Prefer: "count=exact" });
    return res.total ?? 0;
  });
}

/** Сводка CRM одной RPC (W2). Старый сервер без `crm_stats` — `null`, счётчики считаются запросами списков. */
async function stats(ws: string): Promise<Record<string, unknown> | null> {
  return rpc<Record<string, unknown>>("crm_stats", { p_workspace: ws }).catch((e: unknown) => {
    if (e instanceof WebError && /crm_stats|schema cache|Could not find/.test(e.message)) return null;
    throw e;
  });
}

async function getRow(table: string, id: string, ws: string): Promise<CrmRecord | null> {
  const rows = (await rest<CrmRecord[]>("GET", `${table}?select=*&id=eq.${encodeURIComponent(id)}&workspace_id=eq.${encodeURIComponent(ws)}`)).data;
  return rows?.[0] ?? null;
}

const eq = (field: string, value: string) => ({ field, op: "eq", value });

async function card(table: string, id: string): Promise<WsCard> {
  const e = entity(table);
  const { ws } = await active();
  const record = await getRow(e.table, id, ws);
  if (!record) throw new WebError("Запись не найдена.", "not_found");
  const out: WsCard = { record, conflicts: [] };
  const linked = async (t: string) =>
    (await list(t, { filters: [eq("entity_type", e.entityType!), eq("entity_id", id)], sort: [{ field: "created_at", dir: "desc" }], limit: 500 })).items;
  const jobs: Promise<void>[] = [];
  if (e.entityType && e.entityType !== "task") {
    for (const t of ["tasks", "activities", "notes", "comments", "custom_field_values", "attachments"] as const) {
      jobs.push(linked(t).then((rows) => { out[t] = rows; }));
    }
  }
  const by = (t: string, field: string) => list(t, { filters: [eq(field, id)], limit: 500 }).then((r) => r.items);
  if (table === "companies") {
    jobs.push(by("contacts", "company_id").then((r) => { out.contacts = r; }), by("deals", "company_id").then((r) => { out.deals = r; }));
  } else if (table === "deals") {
    jobs.push(
      rest<WsCard["history"]>("GET", `deal_stage_history?select=from_stage_id,to_stage_id,changed_by,changed_at&workspace_id=eq.${ws}&deal_id=eq.${encodeURIComponent(id)}&order=changed_at.asc,server_seq.asc`)
        .then((r) => { out.history = r.data ?? []; }),
      by("deal_contacts", "deal_id").then((r) => { out.dealContacts = r; }),
    );
  } else if (table === "contacts") {
    jobs.push(by("deal_contacts", "contact_id").then((r) => { out.dealLinks = r; }));
  } else if (table === "tasks") {
    jobs.push(taskJournal(record, ws).then((r) => { out.activities = r; }));
  }
  jobs.push(conflictsOf(id, ws).then((c) => { out.conflicts = c; }));
  await Promise.all(jobs);
  return out;
}

/** Журнал задачи (ADR-106): события связанной записи с `payload.task_id`. */
async function taskJournal(task: CrmRecord, ws: string): Promise<CrmRecord[]> {
  const et = task.entity_type, eid = task.entity_id;
  if (typeof et !== "string" || typeof eid !== "string") return [];
  const p = new URLSearchParams({
    select: "*", workspace_id: `eq.${ws}`, entity_type: `eq.${et}`, entity_id: `eq.${eid}`, deleted_at: "is.null", "payload->>task_id": `eq.${task.id}`,
    order: "occurred_at.desc,created_at.desc", limit: "500",
  });
  return (await rest<CrmRecord[]>("GET", `activities?${p}`)).data ?? [];
}

async function conflictsOf(id: string, ws: string): Promise<WsConflict[]> {
  const p = new URLSearchParams({ select: "*", workspace_id: `eq.${ws}`, entity_id: `eq.${id}`, resolved_at: "is.null", order: "at.desc", limit: "100" });
  const rows = (await rest<Record<string, unknown>[]>("GET", `sync_conflicts?${p}`)).data ?? [];
  return rows.map((r) => ({
    id: String(r.id), entityType: String(r.entity_type), entityId: String(r.entity_id), field: String(r.field), kept: r.kept, lost: r.lost,
    lostBy: (r.lost_by as string | null) ?? null, keptBy: (r.kept_by as string | null) ?? null, at: (r.at as string | null) ?? null,
  }) as WsConflict);
}

async function collections(): Promise<WsCollection[]> {
  const { ws, me } = await active();
  const [rows, prefs] = await Promise.all([
    list("collections", { limit: 500 }).then((r) => r.items as WsCollection[]),
    rest<{ collection_id: string; position: number; hidden: boolean }[]>("GET", `collection_user_prefs?select=collection_id,position,hidden&workspace_id=eq.${ws}&user_id=eq.${me}`)
      .then((r) => r.data ?? []),
  ]);
  const visible = rows.filter((c) => !prefs.some((p) => p.hidden && p.collection_id === c.id));
  // Коллекции без условий («Все компании», «Все контакты», «Все лиды») считает одна RPC сводки.
  const plain = (c: WsCollection) => !(queryFromConfig(c.config).filters ?? []).length && ["companies", "contacts", "crm_leads"].includes(byType(c.entity_type)?.table ?? "");
  const summary = visible.some(plain) ? await stats(ws).catch(() => null) : null;
  await Promise.all(visible.map(async (c) => {
    const pref = prefs.find((p) => p.collection_id === c.id);
    if (pref) c.position = pref.position;
    const e = byType(c.entity_type) ?? entity("companies");
    const fromStats = summary && plain(c) ? summary[e.table] : undefined;
    c.count = typeof fromStats === "number" ? fromStats : await count(e, queryFromConfig(c.config), ws, me).catch(() => 0);
  }));
  return visible.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

async function collectionItems(id: string, extra: WsQuery = {}) {
  const { ws } = await active();
  const c = (await getRow("collections", id, ws)) as WsCollection | null;
  if (!c) throw new WebError("Коллекция не найдена.", "not_found");
  const e = byType(c.entity_type);
  if (!e) throw new WebError("Неизвестный тип коллекции.", "bad_collection");
  const q = queryFromConfig(c.config);
  q.filters = [...(q.filters ?? []), ...(extra.filters ?? [])];
  if (extra.sort?.length) q.sort = extra.sort;
  q.search = extra.search;
  q.limit = extra.limit;
  q.offset = extra.offset;
  const r = await list(e.table, q);
  return { collection: c, entity: e.table, items: r.items, total: r.total };
}

// ---------------------------------------------------------------- запись через crm_push

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const blank = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

/** Ответ `crm_push` → ошибка для человека. */
function rejected(r: Record<string, unknown>): WebError {
  const msg = String(r.error ?? "");
  if (r.code === "42501" || msg.includes("permission denied")) return new WebError("Недостаточно прав.", "forbidden");
  if (msg === "not found") return new WebError("Запись не найдена.", "not_found");
  return new WebError(`Сервер отклонил изменение: ${msg.slice(0, 200) || "без объяснения"}.`, String(r.code ?? "rejected"));
}

interface Op { op_id: string; entity: string; id: string; kind: "upsert" | "delete" | "restore"; fields: Record<string, unknown>; ts: Record<string, string>; base_version: number }

async function push(ws: string, ops: Op[]): Promise<Record<string, unknown>[]> {
  const res = await rpc<{ results?: Record<string, unknown>[] }>("crm_push", { p_workspace: ws, p_device: deviceId(), p_ops: ops });
  return res?.results ?? [];
}

const TASK_STATUS: Record<string, string> = { todo: "К выполнению", in_progress: "В работе", done: "Выполнена", cancelled: "Отменена" };

async function save(table: string, id: string | null, fields: Record<string, unknown>): Promise<CrmRecord> {
  const e = entity(table);
  const { ws } = await active();
  const rid = id ?? crypto.randomUUID();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rid)) throw new WebError("Неверный идентификатор записи.", "bad_id");
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    const f = e.fields[k];
    if (!f) throw new WebError(`Поле «${k}» нельзя изменить.`, "bad_field");
    if (!f.writable) throw new WebError(`Поле «${k}» вычисляется автоматически.`, "bad_field");
    if (typeof v === "string" && f.max && [...v].length > f.max) throw new WebError(`Поле «${k}»: не длиннее ${f.max} символов.`, "too_long");
    clean[k] = typeof v === "string" && f.kind !== "text" && v.trim() === "" ? null : v;
  }
  const current = id ? await getRow(e.table, rid, ws) : null;
  if (current) {
    if (current.deleted_at && !("deleted_at" in clean)) throw new WebError("Запись удалена. Сначала восстановите её.", "deleted");
    for (const k of Object.keys(clean)) if (same(current[k], clean[k])) delete clean[k];
    if (Object.keys(clean).length === 0) return current;
  }
  const merged: Record<string, unknown> = { ...(current ?? {}), ...clean };
  if (!current) {
    const missing = e.required.filter((r) => blank(merged[r]));
    if (missing.length) throw new WebError(`Заполните обязательное поле «${missing[0]}».`, "required");
  }
  if ((e.table === "companies" || e.table === "contacts") && !("dedupe_keys" in clean)) {
    const k = dedupeKeys(e.table, merged);
    if (!same(k, current?.dedupe_keys ?? [])) clean.dedupe_keys = k;
  }
  if (e.table === "deals" && typeof clean.stage_id === "string") {
    const stage = await getRow("pipeline_stages", clean.stage_id, ws);
    if (!stage) throw new WebError("Этап не найден.", "bad_stage");
    if (stage.pipeline_id !== merged.pipeline_id) throw new WebError("Этап не относится к выбранной воронке.", "bad_stage");
  }
  const now = new Date().toISOString();
  const onlyDelete = !!current && Object.keys(clean).length === 1 && "deleted_at" in clean;
  const kind: Op["kind"] = onlyDelete ? (clean.deleted_at === null ? "restore" : "delete") : "upsert";
  const ts = Object.fromEntries(Object.keys(clean).map((k) => [k, now]));
  const ops: Op[] = [{ op_id: crypto.randomUUID(), entity: e.table, id: rid, kind, fields: clean, ts, base_version: Number(current?.version ?? 0) }];
  // История задачи (ADR-106): смена статуса — системное событие в ленте связанной записи, как в приложении.
  const to = clean.status;
  if (e.table === "tasks" && current && typeof to === "string" && typeof merged.entity_type === "string" && typeof merged.entity_id === "string") {
    const from = typeof current.status === "string" ? current.status : "todo";
    const a = {
      type: "system", occurred_at: now, summary: `Статус задачи: ${TASK_STATUS[from] ?? from} → ${TASK_STATUS[to] ?? to}`,
      payload: { task_id: rid, task_event: "status", from, to }, entity_type: merged.entity_type, entity_id: merged.entity_id,
    };
    ops.push({ op_id: crypto.randomUUID(), entity: "activities", id: crypto.randomUUID(), kind: "upsert", fields: a, ts: Object.fromEntries(Object.keys(a).map((k) => [k, now])), base_version: 0 });
  }
  const results = await push(ws, ops);
  const main = results[0] ?? {};
  if (main.status === "rejected") throw rejected(main);
  emit("workspace-changed");
  // Сама правка принята, но событие истории могло быть отклонено (например, роль без `records.create`):
  // об этом говорим, а не теряем молча.
  const lost = results.slice(1).find((r) => r.status === "rejected");
  if (lost) throw new WebError(`Изменение сохранено, но запись в историю не добавлена: ${rejected(lost).message}`, "history_rejected");
  const row = await getRow(e.table, rid, ws);
  if (!row) throw new WebError("Запись не найдена.", "not_found");
  return row;
}

const del = (table: string, id: string) => save(table, id, { deleted_at: new Date().toISOString() });
const restore = (table: string, id: string) => save(table, id, { deleted_at: null });

async function duplicates(table: string, fields: Record<string, unknown>, except: string | null): Promise<CrmRecord[]> {
  if (table !== "companies" && table !== "contacts") return [];
  const k = dedupeKeys(table, fields);
  if (!k.length) return [];
  const { ws } = await active();
  const p = new URLSearchParams({ select: "*", workspace_id: `eq.${ws}`, deleted_at: "is.null", dedupe_keys: `ov.{${k.map(quote).join(",")}}`, limit: "10" });
  if (except) p.set("id", `neq.${except}`);
  return (await rest<CrmRecord[]>("GET", `${table}?${p}`)).data ?? [];
}

/** Порядок и скрытие коллекций у пользователя (`collection_user_prefs`, как `push_prefs` в ядре). */
async function savePrefs(rows: { id: string; position: number; hidden: boolean }[]) {
  if (!rows.length) return;
  const { ws, me } = await active();
  await rest("POST", "collection_user_prefs?on_conflict=collection_id,user_id",
    rows.map((r) => ({ collection_id: r.id, user_id: me, workspace_id: ws, position: r.position, hidden: r.hidden })),
    { Prefer: "resolution=merge-duplicates,return=minimal" });
  emit("workspace-changed");
}

/**
 * История этапов неудалённых сделок для отчётов воронки. Курсорная пагинация (W2) по `server_seq` (индекс
 * `workspace_id, server_seq`): каждая страница — продолжение после последней строки, без OFFSET, который на
 * больших журналах перечитывает всё сначала. Порядок для отчётов — по времени смены, как в приложении.
 */
const HISTORY_PAGE = 1000;
const HISTORY_MAX = 100_000;
async function stageHistory(): Promise<Record<string, unknown>[]> {
  const { ws } = await active();
  const out: { seq: number; row: Record<string, unknown> }[] = [];
  let after: number | null = null;
  while (out.length < HISTORY_MAX) {
    const p = new URLSearchParams({
      select: "deal_id,from_stage_id,to_stage_id,changed_at,server_seq,deals!inner(id)", workspace_id: `eq.${ws}`, "deals.deleted_at": "is.null",
      order: "server_seq.asc", limit: String(HISTORY_PAGE),
    });
    if (after !== null) p.set("server_seq", `gt.${after}`);
    const rows = (await rest<Record<string, unknown>[]>("GET", `deal_stage_history?${p}`)).data ?? [];
    for (const { deals: _d, server_seq, ...r } of rows) out.push({ seq: Number(server_seq), row: r });
    if (rows.length < HISTORY_PAGE) break;
    after = out[out.length - 1]!.seq;
  }
  out.sort((x, y) => String(x.row.changed_at).localeCompare(String(y.row.changed_at)) || x.seq - y.seq);
  return out.map((x) => x.row);
}

/** Закрыть конфликт; `takeLost` — вернуть потерянное значение новой правкой поверх текущей. */
async function resolveConflict(id: string, takeLost: boolean) {
  const { ws } = await active();
  const c = (await rest<Record<string, unknown>[]>("GET", `sync_conflicts?select=*&workspace_id=eq.${ws}&id=eq.${encodeURIComponent(id)}`)).data?.[0];
  if (!c) throw new WebError("Конфликт не найден.", "not_found");
  if (takeLost && c.field !== "*deleted") {
    const table = byType(String(c.entity_type))?.table;
    if (!table) throw new WebError("Неизвестная сущность.", "bad_entity");
    await save(table, String(c.entity_id), { [String(c.field)]: c.lost });
  }
  await rest("PATCH", `sync_conflicts?id=eq.${encodeURIComponent(id)}&workspace_id=eq.${ws}`, { resolved_at: new Date().toISOString() }, { Prefer: "return=minimal" });
  emit("workspace-changed");
}

// ---------------------------------------------------------------- команды

const EMPTY_SNAP: Snapshot = { leads: [], sources: [], pipelineErrors: [], exclusions: [], syncLog: [], lastSearchAt: null, databaseSize: 0 };
const IDLE_SEARCH: SearchStatus = { running: false, progress: null, lastReport: null };

let configError: string | null = null;
/** Ссылка из письма, с которой открыта страница (фрагмент `#access_token=…`): обрабатывается при первом boot_info. */
let pendingLink: string | null = null;
/** Вход по ссылке восстановления: сессия есть, но до нового пароля интерфейс показывает экран входа. */
let recovering = false;
const INVITE_KEY = "customers.web.invite";

/** Адрес этой страницы без параметров и фрагмента: возврат из писем и ссылки приглашений. */
function pageUrl(): string {
  return typeof location === "undefined" ? "" : `${location.origin}${location.pathname}`;
}

function session(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Убрать из адресной строки токены и код приглашения (они не должны остаться в истории и закладках). */
function captureUrl() {
  if (typeof location === "undefined") return;
  const url = new URL(location.href);
  const invite = url.searchParams.get("invite");
  const hash = url.hash.length > 1 ? url.hash : "";
  if (invite) session()?.setItem(INVITE_KEY, invite);
  if (/access_token=|error=|error_description=|message=/.test(hash)) pendingLink = hash;
  if (invite || pendingLink) {
    url.searchParams.delete("invite");
    history.replaceState(null, "", url.pathname + (url.search ? url.search : "") + (pendingLink ? "" : url.hash));
  }
}

async function handlePendingLink(): Promise<void> {
  const hash = pendingLink;
  pendingLink = null;
  if (!hash) return;
  let outcome: account.LinkOutcome;
  try {
    outcome = await account.handleLinkFragment(hash);
  } catch (e) {
    outcome = { kind: "error", message: e instanceof Error ? e.message : String(e) };
  }
  const later = (payload: unknown) => setTimeout(() => emit("auth-callback", payload), 0);
  if (outcome.kind === "newPassword") {
    recovering = true;
    later({ kind: "newPassword" });
  } else if (outcome.kind === "signedIn") {
    later({ kind: "message", message: outcome.type === "email_change" ? "Адрес почты изменён" : "Адрес подтверждён" });
  } else if (outcome.kind !== "none") later(outcome);
}

/** Приглашение по ссылке веб-версии: принимается после входа, пространство открывается. */
async function acceptPendingInvite(): Promise<void> {
  const token = session()?.getItem(INVITE_KEY);
  if (!token || !currentSession() || recovering) return;
  try {
    await teamCall("ws_accept_invitation", { token }, teamCtx);
    session()?.removeItem(INVITE_KEY);
    emit("toast", { kind: "info", text: "Вы присоединились к рабочему пространству" });
  } catch (e) {
    // Сбой сети или сервера — код остаётся до следующего открытия страницы; отказ по существу — код больше не нужен.
    if (!(e instanceof WebError && (e.code === "network" || e.code === "unavailable" || (e.status ?? 0) >= 500))) session()?.removeItem(INVITE_KEY);
    emit("toast", { kind: "error", text: e instanceof Error ? e.message : String(e) });
  }
}

export async function init(): Promise<void> {
  try {
    await loadConfig();
  } catch (e) {
    configError = e instanceof Error ? e.message : String(e);
  }
  try {
    captureUrl();
  } catch {
    pendingLink = null;
  }
  onSessionExpired((reason) => {
    catalog = null;
    emit("session-ended", { reason });
  });
}

async function switchTo(id: string): Promise<WsState> {
  const c = await loadCatalog();
  if (!c.workspaces.some((w) => w.id === id)) throw new WebError("Такого Workspace нет в списке.", "not_found");
  store()?.setItem(activeKey(c.user), id);
  c.members = await membersFor(c, id);
  emit("workspace-changed", { workspace: id });
  return wsState();
}

const teamCtx: TeamContext = {
  active: async () => {
    const c = await loadCatalog();
    const ws = activeId(c);
    if (!ws) throw new WebError("Нет рабочего пространства.", "no_workspace");
    const w = c.workspaces.find((x) => x.id === ws)!;
    return { ws, me: c.user, role: w.role, name: w.name };
  },
  refresh: async () => {
    await loadCatalog(true).catch(() => undefined);
  },
  state: () => wsState(),
  switchTo,
  emit,
  pageUrl,
};

const filesCtx: FilesContext = {
  active,
  push,
  members: async () => {
    const { ws } = await active();
    const c = await loadCatalog();
    const list = c.members.length ? c.members : await loadMembers(ws).catch(() => []);
    return new Map(list.map((m) => [m.userId, m.displayName]));
  },
  emit,
};

const device = () => deviceId();

function devicePrefs(): DevicePrefs {
  // Веб открывается в CRM: поиска клиентов в браузере нет.
  return readJson<DevicePrefs>(deviceKey, { ...DEFAULT_DEVICE, lastSection: "today" });
}

const a = (args: Record<string, unknown>, k: string) => String(args[k] ?? "");

export async function call(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  switch (cmd) {
    case "boot_info": {
      if (!configError) await handlePendingLink();
      const s = configError || recovering ? null : currentSession();
      if (s && avatar?.user !== s.user.id) await loadProfile(s);
      if (s) setTimeout(() => void acceptPendingInvite(), 0);
      const live = s ? currentSession() : null;
      return { version: VERSION, platform: platform(), cloudAvailable: !configError, session: live ? sessionInfo(live) : null, device: devicePrefs(), error: configError } satisfies BootInfo;
    }
    case "cloud_sign_in":
      catalog = null;
      recovering = false;
      await signIn(a(args, "email"), a(args, "password"));
      return null;
    case "logout":
      catalog = null;
      avatar = null;
      recovering = false;
      resetTeam();
      await signOut();
      return null;
    case "cloud_sign_up":
      catalog = null;
      return account.signUp(a(args, "email"), a(args, "password"), a(args, "confirm"), a(args, "username"), device());
    case "cloud_confirm":
      catalog = null;
      if (!(await account.verify(a(args, "email"), a(args, "code"), "signup"))) throw new WebError("Код неверный или устарел. Запросите новое письмо.", "invalid_code");
      return null;
    case "cloud_resend_confirmation":
      await account.resendConfirmation(a(args, "email"), device());
      return null;
    case "cloud_request_reset":
      return account.requestReset(a(args, "email"), device());
    case "cloud_finish_reset":
      catalog = null;
      await account.finishReset(a(args, "email"), a(args, "code"), a(args, "password"), a(args, "confirm"));
      recovering = false;
      return null;
    case "cloud_set_password_after_recovery":
      if (a(args, "password") !== a(args, "confirm")) throw new WebError("Пароли не совпадают.", "passwords_differ");
      await account.setNewPassword(a(args, "password"));
      recovering = false;
      catalog = null;
      return null;
    case "change_cloud_password":
      await account.changePassword(a(args, "current"), a(args, "new"), a(args, "confirm"));
      return null;
    case "change_cloud_email":
      await account.changeEmail(a(args, "email"), a(args, "password"), device());
      emit("session-changed", sessionInfo(requireSession()));
      return null;
    case "confirm_cloud_email":
      await account.confirmEmailChange(a(args, "email"), a(args, "code"));
      emit("session-changed", sessionInfo(requireSession()));
      return null;
    case "resend_cloud_email_change":
      await account.resendEmailChange(device());
      return null;
    case "delete_cloud_account": {
      const text = await account.deleteAccount(a(args, "password"));
      catalog = null;
      avatar = null;
      dropSession();
      return text;
    }
    case "handle_auth_url": {
      pendingLink = a(args, "url").split("#")[1] ? `#${a(args, "url").split("#")[1]}` : null;
      await handlePendingLink();
      return recovering ? { kind: "newPassword" } : { kind: "signedIn" };
    }
    case "set_profile":
      return setProfile(args.name, args.avatar);
    // Что в вебе работает иначе, чем на компьютере: звонок и письмо открывают приложение системы по ссылке.
    case "call_apps":
      return [{ id: "system", title: "Стандартное приложение системы", installed: true, opensChat: false }];
    case "call_phone":
      window.open(`tel:${a(args, "phone").replace(/[^\d+]/g, "")}`, "_self");
      return null;
    case "mail_state":
      return { account: null, delivery: "mailApp", hasPassword: false, smtpReady: false, signature: readJson(accountKey(requireSession().user.id), DEFAULT_ACCOUNT).signature };
    case "open_in_mail_app": {
      const q = new URLSearchParams({ subject: a(args, "subject"), body: a(args, "body") }).toString().replace(/\+/g, "%20");
      window.open(`mailto:${encodeURIComponent(a(args, "to")).replace(/%40/g, "@")}?${q}`, "_self");
      return null;
    }
    case "hub_load":
      return {};
    case "cloud_ai_state":
      return [];
    case "whats_new":
      return { show: false };
    case "device_prefs":
      return devicePrefs();
    case "patch_device_prefs": {
      const next = { ...devicePrefs(), ...(args.changes as object) };
      writeJson(deviceKey, next);
      emit("device-prefs", next);
      return next;
    }
    case "account_prefs":
      return readJson(accountKey(requireSession().user.id), DEFAULT_ACCOUNT);
    case "patch_account_prefs": {
      const k = accountKey(requireSession().user.id);
      const next = { ...readJson(k, DEFAULT_ACCOUNT), ...(args.changes as object) };
      writeJson(k, next);
      emit("account-prefs", next);
      return next;
    }
    case "set_ui_language": case "set_zoom": case "mark_whats_new_seen":
      return null;
    // Поиск клиентов работает только в приложении: в вебе список найденных пуст, а не выдуман.
    case "snapshot":
      return EMPTY_SNAP;
    case "search_status":
      return IDLE_SEARCH;
    case "open_url":
      window.open(a(args, "url"), "_blank", "noopener,noreferrer");
      return null;

    case "ws_state": case "ws_sync_now":
      return wsState();
    case "ws_refresh":
      return wsState(true);
    case "ws_switch":
      return switchTo(a(args, "id"));
    case "ws_create_workspace": {
      const name = a(args, "name").trim();
      if (!name || [...name].length > 120) throw new WebError("Название — от 1 до 120 символов.", "bad_name");
      const id = await rpc<string>("create_workspace", { p_name: name });
      const c = await loadCatalog(true);
      store()?.setItem(activeKey(c.user), String(id));
      c.members = await membersFor(c, String(id));
      emit("workspace-changed", { workspace: id });
      return wsState();
    }
    case "ws_list":
      return list(a(args, "entity"), (args.query as WsQuery | null) ?? {});
    case "ws_card":
      return card(a(args, "entity"), a(args, "id"));
    case "ws_save":
      return save(a(args, "entity"), (args.id as string | null) ?? null, (args.fields as Record<string, unknown>) ?? {});
    case "ws_delete":
      return del(a(args, "entity"), a(args, "id"));
    case "ws_restore":
      return restore(a(args, "entity"), a(args, "id"));
    case "ws_duplicates":
      return duplicates(a(args, "entity"), (args.fields as Record<string, unknown>) ?? {}, (args.except as string | null) ?? null);
    case "ws_collections":
      return collections();
    case "ws_collection_items":
      return collectionItems(a(args, "id"), (args.query as WsQuery | null) ?? {});
    case "ws_stage_history":
      return stageHistory();
    case "ws_reorder_collections": {
      const ids = Array.isArray(args.ids) ? (args.ids as unknown[]).map(String) : [];
      await savePrefs(ids.map((id, i) => ({ id, position: i + 1, hidden: false })));
      return null;
    }
    case "ws_hide_collection": {
      const id = a(args, "id");
      const { ws, me } = await active();
      const cur = (await rest<{ position: number }[]>("GET", `collection_user_prefs?select=position&workspace_id=eq.${ws}&user_id=eq.${me}&collection_id=eq.${encodeURIComponent(id)}`)).data;
      await savePrefs([{ id, position: cur?.[0]?.position ?? 0, hidden: Boolean(args.hidden) }]);
      return null;
    }
    case "ws_conflicts":
      return { conflicts: [], rejected: [] };
    case "ws_resolve_conflict":
      await resolveConflict(a(args, "id"), Boolean(args.takeLost));
      return null;
    case "ws_incoming":
      return [];
    case "ws_stats": {
      const { ws } = await active();
      return stats(ws);
    }
    default: {
      const team = await teamCall(cmd, args, teamCtx);
      if (team !== undefined) return team;
      const files = await filesCall(cmd, args, filesCtx, serverSearch);
      if (files !== undefined) return files;
      console.warn(`[web] команда недоступна в веб-версии: ${cmd}`);
      throw new WebError(UNAVAILABLE, "web_unavailable");
    }
  }
}
