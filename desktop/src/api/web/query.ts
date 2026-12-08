// Запрос списка CRM (`WsQuery`) → параметры PostgREST. Повторяет `workspace/query.rs`: те же условия фильтров,
// поиск, сортировка (пустые в конце), порядок по умолчанию. Имена полей проверяются по схеме, значения всегда
// передаются в кавычках, поэтому ни поле, ни значение не может изменить сам запрос.

import type { WsFilter, WsQuery } from "../types";
import { columnKind, has, TEXT_ARRAYS, type EntityInfo, type Kind } from "./schema";

export const DEFAULT_LIMIT = 500;
export const MAX_LIMIT = 5000;

/** Значение в двойных кавычках по правилам PostgREST (внутри экранируются `\` и `"`). */
export function quote(v: string): string {
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Текст для шаблона LIKE: `%`, `_` и `\` — буквально, `*` — подстановка PostgREST. */
function likeText(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_").replace(/\*/g, "");
}

function scalar(v: unknown, me: string): string {
  if (v === "$me") return quote(me);
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "string") return quote(v);
  return quote(JSON.stringify(v));
}

const pad = (n: number) => String(n).padStart(2, "0");
const isoDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Сегодня и текущая неделя (пн–вс) в часовом поясе браузера: границы дат и моментов времени. */
function period(op: string, now: Date): { from: Date; to: Date } {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (op === "today") return { from: today, to: today };
  const monday = new Date(today);
  monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  return { from: monday, to: sunday };
}

function condition(e: EntityInfo, f: WsFilter, me: string, now: Date): string[] {
  const kind = columnKind(e, f.field);
  if (!kind) throw new Error(`Неизвестное поле фильтра: ${f.field}`);
  const col = f.field;
  const v = f.value;
  switch (f.op) {
    case "eq":
      return [v === null || v === undefined ? `${col}.is.null` : `${col}.eq.${scalar(v, me)}`];
    case "ne":
      // Как `IS NOT ?` в ядре: пустое значение тоже «не равно».
      return [v === null || v === undefined ? `${col}.not.is.null` : `or(${col}.is.null,${col}.neq.${scalar(v, me)})`];
    case "gt": case "lt": case "gte": case "lte":
      return [`${col}.${f.op}.${scalar(v, me)}`];
    case "in": {
      const items = Array.isArray(v) ? v : [];
      // Пустой список ничего не находит (как `0` в ядре).
      return [items.length ? `${col}.in.(${items.map((x) => scalar(x, me)).join(",")})` : "id.is.null"];
    }
    case "contains":
      return [`${col}.ilike.${quote(`*${likeText(String(v ?? ""))}*`)}`];
    case "empty":
      return [emptyCond(col, kind, true)];
    case "not_empty":
      return [emptyCond(col, kind, false)];
    case "today": case "this_week": case "overdue": {
      if (f.op === "overdue") {
        const out = [`${col}.not.is.null`, `${col}.lt.${quote(now.toISOString())}`];
        if (e.table === "tasks") out.push(`status.not.in.("done","cancelled")`);
        return out;
      }
      const { from, to } = period(f.op, now);
      if (kind === "date") return [`${col}.gte.${quote(isoDate(from))}`, `${col}.lte.${quote(isoDate(to))}`];
      const end = new Date(to);
      end.setDate(to.getDate() + 1);
      return [`${col}.gte.${quote(from.toISOString())}`, `${col}.lt.${quote(end.toISOString())}`];
    }
    default:
      throw new Error(`Неизвестное условие фильтра: ${f.op}`);
  }
}

function emptyCond(col: string, kind: Kind, empty: boolean): string {
  if (kind === "json") {
    const blank = TEXT_ARRAYS.has(col) ? [`${col}.eq.{}`] : [`${col}.eq.${quote("{}")}`, `${col}.eq.${quote("[]")}`];
    if (empty) return `or(${col}.is.null,${blank.join(",")})`;
    return `and(${col}.not.is.null,${blank.map((b) => b.replace(".eq.", ".neq.")).join(",")})`;
  }
  return empty ? `or(${col}.is.null,${col}.eq."")` : `and(${col}.not.is.null,${col}.neq."")`;
}

/** Сущности, у которых на сервере есть вычисляемое поле `search_text` и индекс pg_trgm (миграция 20261208140000). */
export const SERVER_SEARCH = new Set(["companies", "contacts", "crm_leads", "deals", "tasks"]);

/** Цифры номера телефона, если текст похож на телефон («+7 916 12», «123-45»), иначе null. */
export function phoneDigits(text: string): string | null {
  if (!/^[\d\s()+.-]+$/.test(text)) return null;
  const digits = text.replace(/\D/g, "");
  return digits.length >= 3 && digits !== text ? digits : null;
}

/**
 * Поиск по полям сущности. На сервере с `search_text` — подстрока по всем полям поиска, включая телефоны
 * (и только цифрами) и почту. Старый сервер без него: у массивов — точное совпадение элемента, подстроку ищет
 * только текст (как в W1).
 */
function searchCond(e: EntityInfo, text: string, server: boolean): string | null {
  const t = text.trim();
  if (!t || !e.search.length) return null;
  const like = (s: string) => quote(`*${likeText(s)}*`);
  if (server && SERVER_SEARCH.has(e.table)) {
    const digits = phoneDigits(t);
    return digits ? `or(search_text.ilike.${like(t)},search_text.ilike.${like(digits)})` : `search_text.ilike.${like(t)}`;
  }
  const parts = e.search.map((c) => (TEXT_ARRAYS.has(c) ? `${c}.cs.{${quote(t)}}` : `${c}.ilike.${like(t)}`));
  return `or(${parts.join(",")})`;
}

export interface ListRequest {
  /** Строка запроса после `/rest/v1/<таблица>?`. */
  params: URLSearchParams;
}

/** Параметры PostgREST для списка: только записи выбранного Workspace (RLS дополнительно ограничит видимые). */
export function listParams(e: EntityInfo, q: WsQuery, workspace: string, me: string, now = new Date(), withPage = true, serverSearch = true): URLSearchParams {
  const conds: string[] = [`workspace_id.eq.${quote(workspace)}`, q.deleted ? "deleted_at.not.is.null" : "deleted_at.is.null"];
  if (!q.archived && has(e, "archived_at")) conds.push("archived_at.is.null");
  for (const f of q.filters ?? []) conds.push(...condition(e, f, me, now));
  const s = searchCond(e, q.search ?? "", serverSearch);
  if (s) conds.push(s);
  const p = new URLSearchParams();
  p.set("select", "*");
  p.set("and", `(${conds.join(",")})`);
  if (withPage) {
    const order: string[] = [];
    for (const srt of q.sort ?? []) {
      if (!columnKind(e, srt.field)) throw new Error(`Неизвестное поле сортировки: ${srt.field}`);
      order.push(`${srt.field}.${srt.dir === "desc" ? "desc" : "asc"}.nullslast`);
    }
    order.push(has(e, "position") ? "position.asc" : "updated_at.desc", "id.asc");
    p.set("order", order.join(","));
    p.set("limit", String(Math.min(Math.max(q.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT)));
    if (q.offset) p.set("offset", String(Math.max(0, Math.floor(q.offset))));
  }
  return p;
}

/** Условия коллекции из её `config` (как `Query::from_config`). */
export function queryFromConfig(config: unknown): WsQuery {
  const c = (config ?? {}) as { filters?: WsFilter[]; sort?: WsQuery["sort"] };
  return { filters: Array.isArray(c.filters) ? c.filters : [], sort: Array.isArray(c.sort) ? c.sort : [] };
}
