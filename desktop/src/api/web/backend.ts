// Веб-реализация команд интерфейса (ADR-109): тот же `call(cmd, args)`, что у Rust-ядра, но данные идут прямо
// в PostgREST и Supabase Auth от имени пользователя. Права и изоляция организаций проверяет PostgreSQL (RLS, RPC
// `crm_push`), поэтому здесь нет ни своего сервера прав, ни ключа service_role. Полной копии данных в браузере нет:
// каждый список — запрос к серверу с фильтром, сортировкой и страницей.
//
// Команды, которым нужен компьютер (поиск клиентов, резервные копии, почта, звонки, обновления), отвечают
// ошибкой `web_unavailable` с понятным текстом; экраны, которые без них не работают, появятся в вебе пакетами W3–W4.

import type {
  AccountPrefs, BootInfo, CrmRecord, DevicePrefs, SessionInfo, Snapshot, SearchStatus, WorkspaceInfo, WsCard, WsCollection, WsConflict, WsMember, WsQuery, WsState,
} from "../types";
import { DEFAULT_DEVICE } from "../../state/store";
import { loadConfig } from "./config";
import { currentSession, onSessionExpired, rest, rpc, signIn, signOut, WebError, type WebSession } from "./http";
import { listParams, queryFromConfig, quote } from "./query";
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
const UNAVAILABLE = "В веб-версии это недоступно: функция работает в приложении для macOS и Windows.";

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
  return p.includes("win") ? "windows" : p.includes("mac") ? "macos" : "linux";
}

function sessionInfo(s: WebSession): SessionInfo {
  const u = s.user;
  return { id: u.id, displayName: u.name, avatar: null, cloudUser: { id: u.id, email: u.email, newEmail: u.newEmail, confirmed: u.confirmed }, databasePath: "" };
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

async function list(table: string, q: WsQuery = {}): Promise<{ items: CrmRecord[]; total: number }> {
  const e = entity(table);
  const { ws, me } = await active();
  const p = listParams(e, q, ws, me);
  const res = await rest<CrmRecord[]>("GET", `${e.table}?${p}`, undefined, { Prefer: "count=exact" });
  return { items: res.data ?? [], total: res.total ?? res.data?.length ?? 0 };
}

async function count(e: EntityInfo, q: WsQuery, ws: string, me: string): Promise<number> {
  const p = listParams(e, q, ws, me, new Date(), false);
  p.set("select", "id");
  p.set("limit", "0");
  const res = await rest<unknown[]>("GET", `${e.table}?${p}`, undefined, { Prefer: "count=exact" });
  return res.total ?? 0;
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
  await Promise.all(visible.map(async (c) => {
    const pref = prefs.find((p) => p.collection_id === c.id);
    if (pref) c.position = pref.position;
    const e = byType(c.entity_type) ?? entity("companies");
    c.count = await count(e, queryFromConfig(c.config), ws, me).catch(() => 0);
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

/** История этапов неудалённых сделок для отчётов воронки — страницами по 1000 (столько отдаёт PostgREST по умолчанию). */
const HISTORY_PAGE = 1000;
const HISTORY_MAX = 100_000;
async function stageHistory(): Promise<Record<string, unknown>[]> {
  const { ws } = await active();
  const out: Record<string, unknown>[] = [];
  for (let offset = 0; offset < HISTORY_MAX; offset += HISTORY_PAGE) {
    const p = new URLSearchParams({
      select: "deal_id,from_stage_id,to_stage_id,changed_at,deals!inner(id)", workspace_id: `eq.${ws}`, "deals.deleted_at": "is.null",
      order: "changed_at.asc,server_seq.asc,id.asc", limit: String(HISTORY_PAGE), offset: String(offset),
    });
    const rows = (await rest<Record<string, unknown>[]>("GET", `deal_stage_history?${p}`)).data ?? [];
    for (const { deals: _d, ...r } of rows) out.push(r);
    if (rows.length < HISTORY_PAGE) break;
  }
  return out;
}

// ---------------------------------------------------------------- команды

const EMPTY_SNAP: Snapshot = { leads: [], sources: [], pipelineErrors: [], exclusions: [], syncLog: [], lastSearchAt: null, databaseSize: 0 };
const IDLE_SEARCH: SearchStatus = { running: false, progress: null, lastReport: null };

let configError: string | null = null;

export async function init(): Promise<void> {
  try {
    await loadConfig();
  } catch (e) {
    configError = e instanceof Error ? e.message : String(e);
  }
  onSessionExpired((reason) => {
    catalog = null;
    emit("session-ended", { reason });
  });
}

function devicePrefs(): DevicePrefs {
  // Веб открывается в CRM: поиска клиентов в браузере нет.
  return readJson<DevicePrefs>(deviceKey, { ...DEFAULT_DEVICE, lastSection: "today" });
}

const a = (args: Record<string, unknown>, k: string) => String(args[k] ?? "");

export async function call(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  switch (cmd) {
    case "boot_info": {
      const s = configError ? null : currentSession();
      return { version: VERSION, platform: platform(), cloudAvailable: !configError, session: s ? sessionInfo(s) : null, device: devicePrefs(), error: configError } satisfies BootInfo;
    }
    case "cloud_sign_in":
      catalog = null;
      await signIn(a(args, "email"), a(args, "password"));
      return null;
    case "logout":
      catalog = null;
      await signOut();
      return null;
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
    case "ws_switch": {
      const c = await loadCatalog();
      const id = a(args, "id");
      if (!c.workspaces.some((w) => w.id === id)) throw new WebError("Такого Workspace нет в списке.", "not_found");
      store()?.setItem(activeKey(c.user), id);
      c.members = await membersFor(c, id);
      emit("workspace-changed", { workspace: id });
      return wsState();
    }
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
    case "ws_incoming":
      return [];
    default:
      console.warn(`[web] команда недоступна в веб-версии: ${cmd}`);
      throw new WebError(UNAVAILABLE, "web_unavailable");
  }
}
