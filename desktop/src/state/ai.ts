// Помощник Ai: разговоры с локальной и облачной моделью (независимые, у каждой своя история) и выполнение их действий в приложении.
// Модель видит только названия инструментов и их результаты; изменения проходят подтверждение по режиму из настроек.

import { useSyncExternalStore } from "react";
import { api } from "../api";
import type { AiChatReply, AiToolCall } from "../api/types";
import type { SectionId } from "../lib/leads";
import { AI_TOOLS, type AiRisk, type AiTool, TABLES, needsConfirm, parseArgs, responsibleField, systemPrompt, toolByName, toolSpecs, validateArgs } from "../lib/aiTools";
import { type AiAttachment, type ContentPart, slimContent, userContent } from "../lib/aiFiles";
import { can, memberName } from "../lib/crm";
import type { AiChatKind, AiConfig, AiGroup } from "../lib/hub";
import { CLOUD_CLOSED_SOURCES } from "../lib/cloudAi";
import { isConnected } from "./cloudAi";
import { errText, getState, openSettings, patchDevice, setSection, setState, toast } from "./store";
import { openMarket } from "./market";
import { getHub } from "./hub";
import type { SettingsSection } from "./store";
import type { DevicePrefs } from "../api/types";

export type ActionStatus = "pending" | "running" | "done" | "rejected" | "error";
export type ViewItem =
  | { id: number; kind: "assistant" | "error"; text: string }
  | { id: number; kind: "user"; text: string; files?: string[] }
  | { id: number; kind: "action"; tool: string; risk: AiRisk; summary: string; status: ActionStatus; result?: string; confirm: boolean };

interface Msg { role: "system" | "user" | "assistant" | "tool"; content?: string | ContentPart[] | null; tool_calls?: AiToolCall[]; tool_call_id?: string;
  /** Что облачный провайдер ждёт обратно без изменений (см. AiChatReply). */
  reasoning_content?: string; native?: unknown }

/** Один разговор. Локальный и облачный не смешиваются: сказанное локальной модели не должно уйти провайдеру. */
interface Chat {
  kind: AiChatKind;
  view: ViewItem[];
  history: Msg[];
  busy: boolean;
  /** Облачная модель уже читала лиды или CRM в этом разговоре (см. needsConfirm). */
  foreign: boolean;
  epoch: number;
  waiting: Map<number, (ok: boolean) => void>;
  snap: { view: ViewItem[]; busy: boolean };
}
const newChat = (kind: AiChatKind): Chat => ({ kind, view: [], history: [], busy: false, foreign: false, epoch: 0, waiting: new Map(), snap: { view: [], busy: false } });
const chats: Record<AiChatKind, Chat> = { local: newChat("local"), cloud: newChat("cloud") };
let nextId = 1;
const subs = new Set<() => void>();
const emit = (c: Chat) => { c.snap = { view: c.view, busy: c.busy }; subs.forEach((f) => f()); };
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export const useAi = (kind: AiChatKind = "local") => useSyncExternalStore(subscribe, () => chats[kind].snap);

type NewItem = ViewItem extends infer V ? (V extends ViewItem ? Omit<V, "id"> : never) : never;
const push = (c: Chat, item: NewItem): number => {
  const id = nextId++;
  c.view = [...c.view, { ...item, id } as ViewItem];
  emit(c);
  return id;
};
const patch = (c: Chat, id: number, p: Partial<Extract<ViewItem, { kind: "action" }>>) => {
  c.view = c.view.map((v) => (v.id === id && v.kind === "action" ? { ...v, ...p } : v));
  emit(c);
};

/** Пользователь отвечает на карточку подтверждения. */
export function answerAction(id: number, ok: boolean) {
  for (const c of Object.values(chats)) {
    const r = c.waiting.get(id);
    c.waiting.delete(id);
    r?.(ok);
  }
}

export function stopChat(kind: AiChatKind = "local") {
  const c = chats[kind];
  c.epoch++;
  for (const r of c.waiting.values()) r(false);
  c.waiting.clear();
  c.view = c.view.map((v) => (v.kind === "action" && (v.status === "pending" || v.status === "running") ? { ...v, status: "rejected" } : v));
  c.busy = false;
  emit(c);
}

/** Очищает разговор; без аргумента — оба. */
export function clearChat(kind?: AiChatKind) {
  for (const k of kind ? [kind] : (["local", "cloud"] as const)) {
    chats[k].view = [];
    chats[k].history = [];
    chats[k].foreign = false;
    stopChat(k);
  }
}

/** Сообщить, что модель закончила или ждёт ответа — если пользователь сейчас не смотрит в чат Ai. */
function attention(kind: AiChatKind, title: string, body: string) {
  if (!getHub().ai.enabled || !getHub().ai.notify || typeof document === "undefined") return;
  const focused = document.hasFocus();
  if (focused && getState().aiOpen && getHub().chat === kind) return;
  if (focused) toast(`${title}: ${body}`);
  else void api.aiNotify(title, body).catch(() => {});
}

const brief = (t: string, n = 140) => { const x = t.replace(/\s+/g, " ").trim(); return x.length > n ? `${x.slice(0, n)}…` : x; };

/** Индекс последнего сообщения пользователя с вложением: только в нём изображения и звук отправляются повторно. */
const lastHeavy = (history: Msg[]) => history.map((m, i) => (m.role === "user" && Array.isArray(m.content) && m.content.some((p) => p.type !== "text") ? i : -1)).reduce((a, b) => Math.max(a, b), -1);

const cap = (text: string, max = 6000) => (text.length > max ? `${text.slice(0, max)}… (обрезано)` : text);

/** Разговор перед новым вопросом: не длиннее предела, начинается с пользователя, у каждого вызова есть результат
 *  (после «Стоп» его могло не быть, а облачные сервисы на такое отвечают ошибкой). Исходные части прошлых ответов
 *  убираются: они нужны только внутри одного ответа, а Anthropic сверяет их со всем, что было до них. */
export function tidyHistory(history: Msg[], max = 40): Msg[] {
  let h = history.slice(-max);
  const first = h.findIndex((m) => m.role === "user");
  h = first < 0 ? [] : h.slice(first);
  const done = new Set(h.map((m) => m.tool_call_id));
  return h.filter((m) => m.role !== "assistant" || !!m.content || !!m.tool_calls?.length).flatMap((m) => {
    const { native: _native, ...rest } = m;
    const lost = (m.tool_calls ?? []).filter((c) => !done.has(c.id));
    return [rest, ...lost.map((c): Msg => ({ role: "tool", tool_call_id: c.id, content: "Отменено." }))];
  });
}

/** Что модель узнаёт без спроса. Облачной без разрешения «Читать данные» — только дату и открытый раздел. */
function context(kind: AiChatKind, allow: AiGroup[]): string {
  const st = getState();
  if (kind === "cloud" && !allow.includes("read")) return `Сегодня ${new Date().toISOString().slice(0, 10)}. Сейчас открыт раздел «${st.section}». Данные CRM тебе недоступны: если они нужны, предложи пользователю вставить их в сообщение или разрешить чтение в «Настройки → Облачные модели».`;
  const leads = st.snap.leads;
  const people = st.ws?.active ? st.ws.members.slice(0, 40).map((m) => `${m.displayName} (${m.userId}, ${m.roleName})`).join("; ") : "";
  const me = st.ws?.members.find((m) => m.userId === st.ws?.me)?.displayName;
  return `Сегодня ${new Date().toISOString().slice(0, 10)}. Сейчас открыт раздел «${st.section}». Лидов в базе: ${leads.length}.${people ? ` Сотрудники: ${people}.${me ? ` Пользователь — ${me}.` : ""}` : ""}`;
}

// ------------------------------------------------------------------ инструменты

async function runTool(tool: AiTool, a: Record<string, unknown>, kind: AiChatKind): Promise<string> {
  const st = getState();
  const leads = st.snap.leads;
  const lim = (n: unknown) => Math.min(20, Math.max(1, typeof n === "number" ? n : 10));
  const asIds = () => (a.ids as string[]).filter((id) => leads.some((l) => l.id === id));
  switch (tool.name) {
    case "get_overview":
      return JSON.stringify({ leads: leads.length, new: leads.filter((l) => !l.seen && !l.archived).length, favorites: leads.filter((l) => l.favorite).length, archived: leads.filter((l) => l.archived).length, lastSearchAt: st.snap.lastSearchAt, searchRunning: st.search.running });
    case "search_leads": {
      const q = String(a.query ?? "").toLowerCase().trim();
      const only = a.only as string | undefined;
      const closed = (l: (typeof leads)[number]) => kind === "cloud" && CLOUD_CLOSED_SOURCES.includes(l.data.source);
      const hits = leads.filter((l) => {
        if (only === "new" && (l.seen || l.archived)) return false;
        if (only === "favorites" && !l.favorite) return false;
        if (only === "archived" ? !l.archived : l.archived) return false;
        return !q || [l.data.title, l.data.description, l.data.region, l.data.source, l.data.customer_name, l.data.category].some((x) => (x ?? "").toLowerCase().includes(q));
      });
      const found = hits.filter((l) => !closed(l)).slice(0, lim(a.limit));
      const hidden = hits.filter(closed).length;
      const rows = JSON.stringify(found.map((l) => ({ id: l.id, title: l.data.title, source: l.data.source, score: Math.round(l.data.score), favorite: l.favorite, archived: l.archived, region: l.data.region ?? null, phone: l.phones[0] ?? null })));
      if (!hidden) return rows;
      return `${cap(rows, 5000)}\nНе показано лидов из Telegram и VK: ${hidden}. Правила этих площадок ограничивают передачу их данных облачной модели; пользователь видит их в разделе «Все лиды».`;
    }
    case "search_crm": {
      if (!st.ws?.active) return "Рабочее пространство CRM не открыто.";
      const entity = String(a.entity);
      const table = TABLES[entity] ?? entity;
      const members = st.ws.members;
      const when = entity === "task" ? "due_at" : entity === "activity" ? "occurred_at" : null;
      const filters = when ? [...(a.from ? [{ field: when, op: "gte", value: String(a.from) }] : []), ...(a.to ? [{ field: when, op: "lt", value: String(a.to) }] : [])] : [];
      const r = await api.wsList(table, { search: String(a.query ?? "") || null, limit: lim(a.limit), ...(filters.length ? { filters } : {}), ...(when ? { sort: [{ field: when, dir: "asc" as const }] } : {}) });
      return JSON.stringify(r.items.map((x) => ({
        id: x.id, title: x.name ?? x.full_name ?? x.title ?? x.summary ?? "", status: x.status ?? undefined, amount: x.amount ?? undefined,
        due_at: x.due_at ?? undefined, at: x.occurred_at ?? undefined, type: entity === "activity" ? x.type : undefined,
        responsible: x[responsibleField(entity)] ? memberName(members, x[responsibleField(entity)]) : undefined,
      })));
    }
    case "get_settings": {
      const d = st.device;
      return JSON.stringify({ theme: d.theme, uiScale: d.uiScale, fontScale: d.fontScale, animations: d.animations, language: d.language, sidebarCounts: d.sidebarCounts });
    }
    case "open_section": setSection(String(a.section) as SectionId); return `Открыт раздел «${String(a.section)}».`;
    case "open_settings": openSettings(String(a.section) as SettingsSection); return `Открыты настройки «${String(a.section)}».`;
    case "open_connectors": openMarket(a.page === "installed" ? "installed" : a.page === "review" ? "developer" : "catalog"); return "Окно «Коннекторы» открыто.";
    case "set_setting": await patchDevice({ [String(a.key)]: a.value } as Partial<DevicePrefs>); return `Настройка «${String(a.key)}» изменена.`;
    case "set_favorite": { const ids = asIds(); await api.setFavorite(ids, a.on === true); return `Готово: лидов ${ids.length}.`; }
    case "archive_leads": { const ids = asIds(); await api.setArchived(ids, a.on === true); return `Готово: лидов ${ids.length}.`; }
    case "add_note": {
      const lead = leads.find((l) => l.id === a.id);
      if (!lead) return "Лид с таким id не найден.";
      await api.setNote(lead.id, lead.note ? `${lead.note}\n${String(a.text)}` : String(a.text));
      return "Заметка добавлена.";
    }
    case "create_task": {
      if (!st.ws?.active) return "Рабочее пространство CRM не открыто: задачу создать негде.";
      const r = await api.wsSave("tasks", null, { title: String(a.title), ...(a.description ? { description: String(a.description) } : {}), ...(a.due_at ? { due_at: String(a.due_at) } : {}) });
      return `Задача создана (id ${r.id}).`;
    }
    case "update_event": {
      if (!st.ws?.active) return "Рабочее пространство CRM не открыто.";
      const table = TABLES[String(a.entity)]!;
      const rec = (await api.wsCard(table, String(a.id)).catch(() => null))?.record;
      if (!rec) return "Запись с таким id не найдена.";
      if (!can(st.ws.permissions, "edit", rec, st.ws.me)) return "Отказано: у пользователя нет прав менять эту запись.";
      const task = a.entity === "task";
      const f: Record<string, unknown> = {};
      if (a.title !== undefined) f[task ? "title" : "summary"] = String(a.title);
      if (a.at !== undefined) f[task ? "due_at" : "occurred_at"] = new Date(String(a.at)).toISOString();
      if (a.description !== undefined) f.description = String(a.description);
      if (a.status !== undefined) f.status = a.status;
      if (a.priority !== undefined) f.priority = a.priority;
      if (a.type !== undefined) f.type = a.type;
      if (!task && rec.type === "system") return "Системные записи истории менять нельзя.";
      await api.wsSave(table, rec.id, f);
      setState((s) => ({ wsVersion: s.wsVersion + 1 }));
      return `${task ? "Задача" : "Событие"} изменено.`;
    }
    case "set_responsible": {
      if (!st.ws?.active) return "Рабочее пространство CRM не открыто.";
      const table = TABLES[String(a.entity)]!;
      const rec = (await api.wsCard(table, String(a.id)).catch(() => null))?.record;
      if (!rec) return "Запись с таким id не найдена.";
      // Назначать и снимать ответственных может только тот, кто вправе менять чужие записи (records.edit); «только свои» недостаточно.
      if (!st.ws.permissions.includes("records.edit") || !can(st.ws.permissions, "edit", rec, st.ws.me)) return "Отказано: назначать и снимать ответственных могут только сотрудники с правом менять записи.";
      let who: string | null = null;
      if (a.unassign !== true) {
        const q = String(a.member).trim().toLowerCase();
        const hits = st.ws.members.filter((m) => m.userId === a.member || m.displayName.toLowerCase() === q);
        const found = hits.length ? hits : st.ws.members.filter((m) => m.displayName.toLowerCase().includes(q));
        if (found.length !== 1) return found.length ? `Под «${String(a.member)}» подходит несколько сотрудников: ${found.map((m) => m.displayName).join(", ")}. Уточните.` : "Такого сотрудника нет в рабочем пространстве (список — в контексте).";
        who = found[0]!.userId;
      }
      await api.wsSave(table, rec.id, { [responsibleField(String(a.entity))]: who });
      setState((s) => ({ wsVersion: s.wsVersion + 1 }));
      return who ? `Ответственный назначен: ${memberName(st.ws.members, who)}.` : "Ответственный снят.";
    }
    case "run_search": await api.runSearch(); return "Поиск запущен.";
    case "delete_leads": { const ids = asIds(); await api.deleteLeads(ids); return `Удалено лидов: ${ids.length}.`; }
    default: return "Неизвестный инструмент.";
  }
}

/** Выполняет один вызов инструмента с проверкой разрешений, аргументов и подтверждением. Всегда возвращает текст для модели. */
async function handleCall(chat: Chat, call: AiToolCall, cfg: AiConfig, my: number): Promise<string> {
  const tool = toolByName(call.function.name);
  // Облаку доступ могли закрыть, пока модель отвечала: отзыв действует сразу, а не со следующего вопроса.
  const revoked = (g: AiGroup) => chat.kind === "cloud" && !getHub().cloud.allow.includes(g);
  if (!tool || !cfg.allow.includes(tool.group) || revoked(tool.group)) return `Инструмент «${call.function.name}» недоступен.`;
  const args = parseArgs(call.function.arguments);
  if (!args) return "Аргументы должны быть JSON-объектом.";
  const bad = validateArgs(tool, args);
  if (bad) return bad;
  const confirm = needsConfirm(cfg.mode, tool.risk, chat.foreign);
  const id = push(chat, { kind: "action", tool: tool.name, risk: tool.risk, summary: tool.summary(args), status: confirm ? "pending" : "running", confirm });
  if (confirm) {
    attention(chat.kind, "Ai ждёт ответа", brief(tool.summary(args)));
    const ok = await new Promise<boolean>((resolve) => chat.waiting.set(id, resolve));
    if (my !== chat.epoch) return "Отменено.";
    if (!ok) { patch(chat, id, { status: "rejected" }); return "Пользователь отклонил это действие."; }
    if (revoked(tool.group)) { patch(chat, id, { status: "rejected" }); return `Инструмент «${tool.name}» недоступен.`; }
    patch(chat, id, { status: "running" });
  }
  try {
    const got = cap(await runTool(tool, args, chat.kind));
    const out = tool.risk === "read" && revoked(tool.group) ? `Инструмент «${tool.name}» недоступен.` : got;
    if (chat.kind === "cloud" && (tool.name === "search_leads" || tool.name === "search_crm")) chat.foreign = true;
    if (my === chat.epoch) patch(chat, id, { status: "done", result: out.length > 240 ? `${out.slice(0, 240)}…` : out });
    return out;
  } catch (e) {
    const m = errText(e);
    if (my === chat.epoch) patch(chat, id, { status: "error", result: m });
    return `Ошибка: ${m}`;
  }
}

/** Куда уходит запрос вкладки: локальный сервер или подключённый провайдер. null — модель не выбрана. */
interface Target { model: string; allow: AiGroup[]; send: (body: Record<string, unknown>) => Promise<AiChatReply> }
function target(kind: AiChatKind): Target | null {
  const { ai, cloud } = getHub();
  if (kind === "local") return ai.baseUrl && ai.model ? { model: ai.model, allow: ai.allow, send: (b) => api.aiChat(ai.baseUrl, ai.apiKey || undefined, { ...b, temperature: ai.temperature }) } : null;
  const id = cloud.provider;
  const model = id ? cloud.models[id] : undefined;
  // Температуру облаку не передаём: новые модели отвечают на неё ошибкой.
  return isConnected(id) && model ? { model, allow: cloud.allow, send: (b) => api.cloudAiChat(id, b) } : null;
}

export async function askAi(text: string, files: AiAttachment[] = [], kind: AiChatKind = "local"): Promise<void> {
  const chat = chats[kind];
  const ai = getHub().ai;
  if (!ai.enabled) return;
  const t = text.trim();
  if (!t || chat.busy) return;
  const to = target(kind);
  if (!to) { toast(kind === "cloud" ? "Подключите провайдера и выберите модель в «Настройки → Облачные модели»." : "Подключите модель в «Настройки → Ai».", "error"); return; }
  const cfg: AiConfig = { ...ai, allow: to.allow };
  const my = ++chat.epoch;
  chat.busy = true;
  push(chat, { kind: "user", text: t, ...(files.length ? { files: files.map((f) => f.name) } : {}) });
  chat.history = tidyHistory([...chat.history, { role: "user", content: userContent(t, files) }]);
  let outcome = "";
  let failed = false;
  // Указания собираются один раз: пока модель отвечает, начало разговора не должно меняться.
  const system: Msg = { role: "system", content: systemPrompt(cfg, context(kind, to.allow)) };
  const tools = toolSpecs(cfg.allow);
  try {
    for (let step = 0; step <= cfg.maxSteps; step++) {
      const last = step === cfg.maxSteps;
      const heavy = lastHeavy(chat.history);
      // На последнем шаге действий больше нет. Облаку список инструментов оставляем и запрещаем вызов: менять его посреди ответа нельзя.
      const withTools = tools.length > 0 && (!last || kind === "cloud");
      const reply = await to.send({
        model: to.model,
        messages: [system, ...chat.history.map((m, i) => (m.role === "user" ? { ...m, content: slimContent(m.content, i === heavy) } : m))],
        ...(withTools ? { tools, tool_choice: last ? "none" : "auto" } : {}),
      });
      if (my !== chat.epoch) return;
      const msg = reply.choices?.[0]?.message;
      if (!msg) throw { message: "Модель вернула пустой ответ." };
      const calls = (msg.tool_calls ?? []).filter((c) => c?.function?.name).map((c, i) => ({ ...c, id: c.id ?? `call_${step}_${i}`, type: "function" }));
      chat.history.push({
        role: "assistant", content: msg.content ?? "", ...(calls.length ? { tool_calls: calls } : {}),
        ...(kind === "cloud" && msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}), ...(kind === "cloud" && msg.native ? { native: msg.native } : {}),
      });
      if (msg.content?.trim()) { push(chat, { kind: "assistant", text: msg.content.trim() }); outcome = msg.content.trim(); }
      if (reply.choices[0]?.finish_reason === "length") push(chat, { kind: "error", text: "Ответ обрезан: модель достигла предела длины. Попросите короче или разбейте вопрос на части." });
      if (!calls.length) break;
      for (const c of calls) {
        const out = await handleCall(chat, c, cfg, my);
        if (my !== chat.epoch) return;
        chat.history.push({ role: "tool", tool_call_id: c.id, content: out });
      }
      if (last) push(chat, { kind: "error", text: "Достигнут предел шагов. Напишите «продолжай», если нужно." });
    }
  } catch (e) {
    if (my === chat.epoch) { push(chat, { kind: "error", text: errText(e) }); failed = true; outcome = errText(e); }
  } finally {
    if (my === chat.epoch) {
      chat.busy = false;
      emit(chat);
      attention(kind, failed ? "Ai не смог ответить" : "Ai закончил", brief(outcome || "Готово."));
    }
  }
}

export { AI_TOOLS };
