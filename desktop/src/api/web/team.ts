// Команда в веб-версии (пакет W3, ADR-110): участники, приглашения, роли, видимость записей, отделы, карточка
// сотрудника, журнал действий, присутствие; чат и коннекторы (W4). Всё — те же RPC, что вызывает приложение
// (`app/workspace.rs`): права проверяет база, здесь только проверки формы, чтобы не слать заведомо неверное.

import { rest, rpc, WebError } from "./http";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function checkUuid(v: string) {
  if (!UUID.test(v)) throw new WebError("Неверный идентификатор.", "bad_id");
}

export interface TeamContext {
  /** Активный облачный Workspace и текущий пользователь. */
  active(): Promise<{ ws: string; me: string; role: string; name: string }>;
  /** Перечитать список пространств и участников (после изменений состава и ролей). */
  refresh(): Promise<void>;
  /** Текущее состояние для интерфейса (`WsState`). */
  state(): Promise<unknown>;
  switchTo(id: string): Promise<unknown>;
  emit(event: string, payload?: unknown): void;
  /** Адрес страницы веб-версии для ссылок приглашений. */
  pageUrl(): string;
}

const a = (args: Record<string, unknown>, k: string) => String(args[k] ?? "");
const opt = (args: Record<string, unknown>, k: string) => (args[k] === null || args[k] === undefined || args[k] === "" ? null : String(args[k]));

/** Токен из ссылки приглашения или как есть (приложение: `…://invite?token=`, веб: `…?invite=`). */
export function inviteToken(raw: string): string {
  const t = raw.trim();
  const m = /(?:[?&#](?:token|invite)=)([^&#\s]+)/.exec(t);
  return decodeURIComponent((m?.[1] ?? t.split("token=").pop() ?? "").trim());
}

/** Ссылка приглашения для веба: открывает эту же веб-версию, после входа приглашение принимается. */
export function inviteLink(page: string, token: string): string {
  return `${page}?invite=${encodeURIComponent(token)}`;
}

const CHAT_WITH_WORKSPACE = ["chat_list", "chat_open_direct", "chat_create_group", "notifications_mark_read"];
const CHAT_OTHERS = ["chat_add_members", "chat_remove_member", "chat_update", "chat_set_role", "chat_set_muted", "chat_messages", "chat_send", "chat_post", "chat_edit", "chat_delete"];
const MARKET_WITH_WORKSPACE = ["market_installed", "market_install", "market_uninstall", "market_set_enabled"];
const MARKET_OTHERS = [
  "market_catalog", "market_my_apps", "market_submit", "market_is_moderator", "market_review_queue", "market_review", "market_suspend",
  "market_company", "market_company_save", "market_company_queue", "market_company_review", "market_suspended", "market_audit_log",
  "market_moderators", "market_moderator_add", "market_moderator_remove", "market_notices", "market_notices_read",
];

function rpcArgs(args: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    if (!/^[a-z_]+$/.test(k)) throw new WebError("Неверный аргумент.", "bad_arg");
    body[`p_${k}`] = v;
  }
  return body;
}

/** Сообщение с карточками: как `check_chat_post` ядра. */
export function checkChatPost(body: Record<string, unknown>) {
  const text = [...String(body.p_body ?? "").trim()].length;
  const raw = body.p_attachments;
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) throw new WebError("Неверный список карточек.", "bad_post");
  const items = (raw as Record<string, unknown>[] | null | undefined) ?? [];
  if (text > 4000 || (text === 0 && items.length === 0)) throw new WebError("Сообщение — от 1 до 4000 символов.", "bad_post");
  if (items.length > 10) throw new WebError("В сообщение можно добавить до 10 карточек.", "bad_post");
  for (const it of items) {
    if (!["company", "contact", "crm_lead", "deal"].includes(String(it?.type)) || !UUID.test(String(it?.id))) throw new WebError("Неверная карточка в сообщении.", "bad_post");
  }
}

let chatCursor: { ws: string; cursor: number } | null = null;

async function roles(ws: string) {
  const [list, catalog, scopes] = await Promise.all([
    rest<Record<string, unknown>[]>("GET", `roles?select=id,key,name,rank,is_system,workspace_id,role_permissions(permission_key)&or=(workspace_id.is.null,workspace_id.eq.${ws})&order=rank.desc`),
    rest<unknown[]>("GET", "permissions?select=key,description&order=key"),
    rest<{ role_id: string; scope: string }[]>("GET", `role_scopes?workspace_id=eq.${ws}&select=role_id,scope`).then((r) => r.data).catch(() => null),
  ]);
  // Своя роль с тем же ключом заменяет системный шаблон.
  const byKey = new Map<string, Record<string, unknown>>();
  for (const r of list.data ?? []) {
    const key = String(r.key ?? "");
    const own = r.workspace_id !== null && r.workspace_id !== undefined;
    if (own || !byKey.has(key)) {
      const perms = Array.isArray(r.role_permissions) ? (r.role_permissions as { permission_key: string }[]).map((p) => p.permission_key) : [];
      byKey.set(key, { key, name: r.name, rank: r.rank, system: r.is_system, permissions: perms, scope: scopes?.find((s) => s.role_id === r.id)?.scope ?? null });
    }
  }
  const out = [...byKey.values()].sort((x, y) => Number(y.rank ?? 0) - Number(x.rank ?? 0));
  return { roles: out, catalog: catalog.data ?? [], scopesLoaded: scopes !== null };
}

/** Команды команды и чата. `undefined` — команда не отсюда. */
export async function teamCall(cmd: string, args: Record<string, unknown>, ctx: TeamContext): Promise<unknown> {
  const wsRpc = async (name: string, body: Record<string, unknown>, withWs = true) => {
    const { ws } = await ctx.active();
    const out = await rpc(name, withWs ? { ...body, p_workspace: ws } : body);
    await ctx.refresh();
    return out;
  };
  switch (cmd) {
    case "ws_team": {
      const { ws } = await ctx.active();
      return rpc("team_directory", { p_workspace: ws });
    }
    case "ws_update_member": {
      const f = (args.fields ?? {}) as Record<string, unknown>;
      const text = (k: string) => (typeof f[k] === "string" ? [...(f[k] as string).trim()].slice(0, 120).join("") : null);
      const hired = f.hiredOn;
      if (typeof hired === "string" && !/^\d{4}-\d{2}-\d{2}$/.test(hired)) throw new WebError("Дата прихода — в формате ГГГГ-ММ-ДД.", "bad_date");
      return wsRpc("update_member_profile", {
        p_user: a(args, "user"), p_title: text("title"), p_department: text("department"),
        p_manager: typeof f.managerId === "string" ? f.managerId : null, p_hired_on: typeof hired === "string" ? hired : null,
        p_clear_manager: "managerId" in f && f.managerId === null, p_clear_hired: "hiredOn" in f && hired === null,
      });
    }
    case "ws_invite": {
      const r = (await wsRpc("invite_member", { p_email: a(args, "email"), p_role: a(args, "role") })) as Record<string, unknown>;
      const token = String(r.token ?? "");
      return { id: r.id, email: r.email, role: r.role, expiresAt: r.expires_at, token, link: inviteLink(ctx.pageUrl(), token) };
    }
    case "ws_resend_invitation": {
      checkUuid(a(args, "id"));
      const r = (await wsRpc("resend_invitation", { p_invitation: a(args, "id") }, false)) as Record<string, unknown>;
      const token = String(r.token ?? "");
      return { id: r.id, email: r.email, expiresAt: r.expires_at, token, link: inviteLink(ctx.pageUrl(), token) };
    }
    case "ws_revoke_invitation":
      checkUuid(a(args, "id"));
      await wsRpc("revoke_invitation", { p_invitation: a(args, "id") }, false);
      return true;
    case "ws_invitations": {
      const { ws } = await ctx.active();
      const rows = (await rest<Record<string, unknown>[]>("GET",
        `workspace_invitations?select=id,email_norm,created_at,expires_at,sent_count,last_sent_at,invited_by,roles(key,name)&workspace_id=eq.${ws}&accepted_at=is.null&revoked_at=is.null&order=created_at.desc&limit=100`)).data ?? [];
      return rows.map((r) => {
        const role = (r.roles ?? {}) as Record<string, unknown>;
        return { id: r.id, email: r.email_norm, role: role.key, roleName: role.name, createdAt: r.created_at, expiresAt: r.expires_at, sentCount: r.sent_count, lastSentAt: r.last_sent_at, invitedBy: r.invited_by };
      });
    }
    case "ws_accept_invitation": {
      const token = inviteToken(a(args, "token"));
      if (!token) throw new WebError("Вставьте ссылку или код приглашения.", "bad_token");
      const id = await rpc<string>("accept_invitation", { p_token: token });
      await ctx.refresh();
      if (typeof id === "string" && id) return ctx.switchTo(id);
      return ctx.state();
    }
    case "ws_incoming": {
      const rows = (await rpc<Record<string, unknown>[]>("my_invitations", {})) ?? [];
      return rows.map((r) => ({
        id: r.id, workspaceName: r.workspace_name, roleName: r.role_name,
        invitedByName: r.invited_by_name, createdAt: r.created_at, expiresAt: r.expires_at,
      }));
    }
    case "ws_accept_incoming": {
      checkUuid(a(args, "id"));
      const id = await rpc<string>("accept_invitation_by_id", { p_invitation: a(args, "id") });
      await ctx.refresh();
      if (typeof id === "string" && id) return ctx.switchTo(id);
      return ctx.state();
    }
    case "ws_decline_incoming":
      checkUuid(a(args, "id"));
      await rpc("decline_invitation", { p_invitation: a(args, "id") });
      await ctx.refresh();
      return true;
    case "ws_set_member_role":
      await wsRpc("set_member_role", { p_user: a(args, "user"), p_role: a(args, "role") });
      return ctx.state();
    case "ws_remove_member":
      await wsRpc("remove_member", { p_user: a(args, "user") });
      return ctx.state();
    case "ws_leave":
      await wsRpc("leave_workspace", {});
      return ctx.state();
    case "ws_transfer_ownership":
      checkUuid(a(args, "user"));
      await wsRpc("transfer_ownership", { p_user: a(args, "user") });
      return ctx.state();
    case "ws_delete_workspace":
      await wsRpc("delete_workspace", { p_confirm_name: a(args, "confirmName") });
      return ctx.state();
    case "ws_rename_workspace":
      await wsRpc("update_workspace", { p_name: a(args, "name") });
      return ctx.state();
    case "ws_roles":
      return roles((await ctx.active()).ws);
    case "ws_save_role": {
      const name = a(args, "name").trim();
      const rank = Number(args.rank);
      if (!name || [...name].length > 60) throw new WebError("Название роли — от 1 до 60 символов.", "bad_role");
      if (!Number.isInteger(rank) || rank < 0 || rank > 100) throw new WebError("Ранг — число от 0 до 100.", "bad_role");
      const permissions = Array.isArray(args.permissions) ? (args.permissions as unknown[]).map(String) : [];
      await wsRpc("save_role", { p_key: a(args, "key"), p_name: name, p_rank: rank, p_permissions: permissions });
      return roles((await ctx.active()).ws);
    }
    case "ws_set_role_scope": {
      const scope = a(args, "scope");
      if (!["all", "department", "own"].includes(scope)) throw new WebError("Видимость — «все записи», «свой отдел» или «только свои».", "bad_scope");
      const { role } = await ctx.active();
      if (role !== "owner" && role !== "admin") throw new WebError("Видимость записей ролей меняют только владелец и администратор.", "forbidden");
      await wsRpc("set_role_scope", { p_key: a(args, "key"), p_scope: scope });
      return roles((await ctx.active()).ws);
    }
    case "ws_delete_role":
      await wsRpc("delete_role", { p_key: a(args, "key") });
      return roles((await ctx.active()).ws);
    case "ws_departments": {
      const { ws } = await ctx.active();
      return (await rest<unknown[]>("GET", `departments?workspace_id=eq.${ws}&deleted_at=is.null&select=id,name,parent_id,head_id,position&order=position,name`)).data ?? [];
    }
    case "ws_save_department": {
      const name = a(args, "name").trim();
      if (!name || [...name].length > 120) throw new WebError("Название отдела — от 1 до 120 символов.", "bad_department");
      const id = opt(args, "id"), parent = opt(args, "parent"), head = opt(args, "head");
      for (const v of [id, parent, head]) if (v) checkUuid(v);
      return { id: await wsRpc("save_department", { p_id: id, p_name: name, p_parent: parent, p_head: head }) };
    }
    case "ws_delete_department":
      checkUuid(a(args, "id"));
      await wsRpc("delete_department", { p_id: a(args, "id") });
      return null;
    case "ws_set_member_department": {
      checkUuid(a(args, "user"));
      const d = opt(args, "department");
      if (d) checkUuid(d);
      await wsRpc("set_member_department", { p_user: a(args, "user"), p_department: d });
      return null;
    }
    case "ws_delete_stage": {
      if (a(args, "stage") === a(args, "moveTo")) throw new WebError("Выберите другой этап для переноса сделок.", "bad_stage");
      const moved = await rpc("delete_stage", { p_stage: a(args, "stage"), p_move_to: a(args, "moveTo") });
      ctx.emit("workspace-changed");
      return { moved };
    }
    case "ws_audit": {
      const { ws } = await ctx.active();
      const p = new URLSearchParams({ select: "id,actor_id,action,entity_type,entity_id,at,details", workspace_id: `eq.${ws}`, order: "at.desc,id.desc" });
      const actor = opt(args, "actor"), action = opt(args, "action"), entityId = opt(args, "entityId");
      if (actor) { checkUuid(actor); p.set("actor_id", `eq.${actor}`); }
      if (action) {
        if (!/^[A-Za-z0-9_.]+$/.test(action)) throw new WebError("Недопустимое действие в отборе.", "bad_action");
        p.set("action", `eq.${action}`);
      }
      if (entityId) { checkUuid(entityId); p.set("entity_id", `eq.${entityId}`); }
      const PAGE = 100;
      p.set("limit", String(PAGE + 1));
      p.set("offset", String(Math.min(Math.max(Number(args.offset ?? 0) || 0, 0), 100_000)));
      const items = (await rest<unknown[]>("GET", `audit_log?${p}`)).data ?? [];
      return { items: items.slice(0, PAGE), more: items.length > PAGE };
    }
    case "ws_presence": {
      const { ws } = await ctx.active();
      return rpc("touch_presence", { p_workspace: ws, p_entity_type: opt(args, "entityType"), p_entity_id: opt(args, "entityId") }).catch((e: unknown) => {
        if (e instanceof WebError && e.code === "network") return [];
        throw e;
      });
    }
    case "ws_chat": {
      const action = a(args, "action");
      const withWs = CHAT_WITH_WORKSPACE.includes(action);
      if (!withWs && !CHAT_OTHERS.includes(action)) throw new WebError("Неизвестное действие чата.", "bad_action");
      const body = rpcArgs((args.args ?? {}) as Record<string, unknown>);
      if (action === "chat_send") {
        const n = [...String(body.p_body ?? "").trim()].length;
        if (n === 0 || n > 4000) throw new WebError("Сообщение — от 1 до 4000 символов.", "bad_post");
      }
      if (action === "chat_post") checkChatPost(body);
      if (withWs) body.p_workspace = (await ctx.active()).ws;
      const out = await rpc(action, body);
      if (["chat_send", "chat_post", "chat_messages", "notifications_mark_read"].includes(action)) ctx.emit("chat-read");
      return out;
    }
    case "ws_chat_poll": {
      const { ws } = await ctx.active();
      const since = chatCursor?.ws === ws ? chatCursor.cursor : null;
      try {
        const out = (await rpc<Record<string, unknown>>("chat_poll", { p_workspace: ws, p_since: since })) ?? {};
        chatCursor = { ws, cursor: Number(out.cursor ?? 0) };
        const notes = Array.isArray(out.notifications) ? (out.notifications as { seq?: number }[]) : [];
        const freshNotifications = since === null ? [] : notes.filter((n) => Number(n.seq ?? 0) > since);
        // В браузере нет постоянного канала Realtime: опрос раз в ~15 с — единственный источник нового.
        return { ...out, freshNotifications, available: true, live: false };
      } catch (e) {
        const empty = { cursor: 0, unread: {}, fresh: [], notifications: [], freshNotifications: [], available: false };
        if (e instanceof WebError && e.code === "network") return empty;
        if (e instanceof WebError && /chat_poll|schema cache/.test(e.message)) return { ...empty, missing: true };
        throw e;
      }
    }
    case "ws_market": {
      const action = a(args, "action");
      const withWs = MARKET_WITH_WORKSPACE.includes(action);
      if (!withWs && !MARKET_OTHERS.includes(action)) throw new WebError("Неизвестное действие маркетплейса.", "bad_action");
      const body = rpcArgs((args.args ?? {}) as Record<string, unknown>);
      if (withWs || action === "market_catalog") body.p_workspace = (await ctx.active()).ws;
      return rpc(action, body);
    }
    default:
      return undefined;
  }
}

/** Сброс состояния модуля (тесты, выход). */
export function resetTeam() {
  chatCursor = null;
}
