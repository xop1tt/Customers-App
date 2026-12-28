// Файлы в веб-версии (пакет W4, ADR-110): импорт CSV/Excel, экспорт CSV/Excel, вложения.
//
// * Импорт повторяет `workspace/import.rs`: те же поля и автосопоставление, те же ключи дубликатов, режимы
//   «связать / пропустить / создать». Записи создаются операциями `crm_push` пачками (права и проверки — сервер),
//   идентификаторы назначаются заранее, поэтому повтор пачки после обрыва связи не создаёт дублей.
//   Список импортов и созданные записи хранятся в этом браузере (как `import_batches` на устройстве) — для отмены.
// * Экспорт повторяет `workspace/export.rs`: колонки, подписи, CSV для Excel и книга .xlsx. Сервер проверяет право
//   `records.export` и пишет выгрузку в журнал (`log_export`) до того, как файл отдаётся браузеру.
// * Вложения — та же пара, что у приложения: метаданные `attachments` через `crm_push`, содержимое в
//   `attachment_blobs` (до 5 МБ, место проверяет `attachment_usage` и сервер при записи).

import type { CrmRecord, WsQuery } from "../types";
import { keys as dedupeKeys, domain as dedupeDomain, email as dedupeEmail } from "./dedupe";
import { rest, rpc, WebError } from "./http";
import { listParams, MAX_LIMIT, queryFromConfig, quote } from "./query";
import { byType, entity } from "./schema";
import { parseTable, TableError, toCsv, toXlsx, type Cell, type Sheet, type Table } from "./tabular";

export interface Op { op_id: string; entity: string; id: string; kind: "upsert" | "delete" | "restore"; fields: Record<string, unknown>; ts: Record<string, string>; base_version: number }

export interface FilesContext {
  active(): Promise<{ ws: string; me: string; perms: Set<string> }>;
  push(ws: string, ops: Op[]): Promise<Record<string, unknown>[]>;
  /** Участники Workspace: id → имя (для колонок «Ответственный», «Исполнитель»). */
  members(): Promise<Map<string, string>>;
  emit(event: string, payload?: unknown): void;
}

export const DOWNLOAD = "web-download:";

/** Сохранить байты файлом через браузер. `path` — из `pickSavePath` веб-версии: `web-download:<имя>`. */
export function download(path: string, bytes: Uint8Array, mime: string): string {
  const name = (path.startsWith(DOWNLOAD) ? path.slice(DOWNLOAD.length) : path.split(/[\\/]/).pop() ?? "file") || "file";
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") return name;
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return name;
}

export function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const chunks = <T>(list: T[], n: number): T[][] => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
const now = () => new Date().toISOString();
function op(entityName: string, id: string, fields: Record<string, unknown>, kind: Op["kind"] = "upsert", base = 0): Op {
  const t = now();
  return { op_id: crypto.randomUUID(), entity: entityName, id, kind, fields, ts: Object.fromEntries(Object.keys(fields).map((k) => [k, t])), base_version: base };
}

/** Связь сделки и контакта: тот же идентификатор, что `store::deal_contact_id` ядра (SHA-256, версия 5). */
export async function dealContactId(deal: string, contact: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`deal_contacts:${deal}:${contact}`))).slice(0, 16);
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const h = [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ================================================================ импорт

export const FIELDS: [string, string, string[]][] = [
  ["company.name", "Компания: название", ["компани", "организац", "название", "наименование", "клиент", "company", "organization", "account"]],
  ["company.inn", "Компания: ИНН", ["инн", "inn", "tax id"]],
  ["company.website", "Компания: сайт", ["сайт", "website", "web", "url", "домен"]],
  ["company.phone", "Компания: телефон", ["телефон компании", "company phone"]],
  ["company.email", "Компания: почта", ["почта компании", "company email"]],
  ["company.address", "Компания: адрес", ["адрес", "город", "address", "city"]],
  ["company.industry", "Компания: отрасль", ["отрасль", "сфера", "industry", "категори"]],
  ["contact.full_name", "Контакт: имя и фамилия", ["контакт", "фио", "имя", "contact", "name", "person"]],
  ["contact.position", "Контакт: должность", ["должность", "position", "title", "job"]],
  ["contact.phone", "Контакт: телефон", ["телефон", "тел", "мобильный", "phone", "mobile"]],
  ["contact.email", "Контакт: почта", ["почта", "email", "e-mail", "mail"]],
  ["deal.title", "Сделка: название", ["сделка", "deal", "opportunity"]],
  ["deal.amount", "Сделка: сумма", ["сумма", "бюджет", "amount", "budget", "стоимость"]],
  ["deal.currency", "Сделка: валюта", ["валюта", "currency"]],
  ["deal.stage", "Сделка: этап", ["этап", "стадия", "статус", "stage", "status"]],
  ["note", "Заметка", ["заметка", "комментарий", "примечание", "описание", "note", "comment", "description"]],
];
const label = (k: string) => FIELDS.find((f) => f[0] === k)?.[1];

/** Автосопоставление: каждое поле — не больше одной колонке, побеждает самое длинное совпавшее слово. */
export function suggest(headers: string[]): (string | null)[] {
  const best = headers.map((h) => {
    const t = h.toLowerCase().replace(/ё/g, "е");
    let len = 0, key: string | null = null;
    for (const [k, , words] of FIELDS) {
      const m = Math.max(0, ...words.filter((w) => t.includes(w)).map((w) => [...w].length));
      if (m > len) { len = m; key = k; }
    }
    return key;
  });
  const used = new Set<string>();
  return best.map((k) => (k && !used.has(k) ? (used.add(k), k) : null));
}

export type Duplicates = "link" | "skip" | "create";
export interface ImportOptions { mapping: (string | null)[]; duplicates?: Duplicates; pipelineId?: string | null; ownerId?: string | null }

interface Row { company: Record<string, unknown>; contact: Record<string, unknown>; deal: Record<string, unknown>; stage: string | null; note: string; warnings: string[] }

const putText = (m: Record<string, unknown>, key: string, v: string, max: number) => {
  const t = v.trim();
  if (t && !(key in m)) m[key] = [...t].slice(0, max).join("");
};
function pushList(m: Record<string, unknown>, key: string, v: string) {
  const list = Array.isArray(m[key]) ? [...(m[key] as string[])] : [];
  for (const part of v.split(/[,;\n]/).map((p) => p.trim()).filter(Boolean)) {
    if (list.length < 20 && !list.includes(part)) list.push([...part].slice(0, 200).join(""));
  }
  if (list.length) m[key] = list;
  else delete m[key];
}
/** «1 250 000,50 ₽» → 1250000.5 */
export function amount(v: string): number | null {
  let s = [...v].filter((c) => /[0-9,.-]/.test(c)).join("");
  const comma = s.lastIndexOf(","), dot = s.lastIndexOf(".");
  // Десятичный знак — последний из «,» и «.»: «1.250,50» и «1,250.50» → 1250.5; одна запятая — десятичная.
  if (comma > dot) s = s.replace(/\./g, "").replace(",", "#").replace(/,/g, "").replace("#", ".");
  else s = s.replace(/,/g, "");
  const f = s === "" ? NaN : Number(s);
  return Number.isFinite(f) && f >= 0 ? f : null;
}

function buildRow(table: Table, cells: string[], opts: ImportOptions): Row {
  const r: Row = { company: {}, contact: {}, deal: {}, stage: null, note: "", warnings: [] };
  opts.mapping.forEach((key, i) => {
    const v = (cells[i] ?? "").trim();
    if (!key || !v) return;
    const col = table.headers[i] ?? "";
    const emails = (target: Record<string, unknown>) => {
      if (v.split(/[,;]/).every((e) => dedupeEmail(e) !== null)) pushList(target, "emails", v);
      else r.warnings.push(`«${col}»: не похоже на адрес почты, пропущено`);
    };
    switch (key) {
      case "company.name": putText(r.company, "name", v, 300); break;
      case "company.inn": putText(r.company, "inn", [...v].filter((c) => /[A-Za-z0-9-]/.test(c)).join(""), 20); break;
      case "company.website": {
        putText(r.company, "website", v, 500);
        const d = dedupeDomain(v);
        if (d) putText(r.company, "domain", d, 253);
        break;
      }
      case "company.phone": pushList(r.company, "phones", v); break;
      case "company.email": emails(r.company); break;
      case "company.address": putText(r.company, "address", v, 500); break;
      case "company.industry": putText(r.company, "industry", v, 200); break;
      case "contact.full_name": {
        const m = /^(\S+)\s+([\s\S]+)$/.exec(v);
        putText(r.contact, "first_name", m ? m[1]! : v, 120);
        putText(r.contact, "last_name", m ? m[2]!.trim() : "", 120);
        break;
      }
      case "contact.position": putText(r.contact, "position", v, 200); break;
      case "contact.phone": pushList(r.contact, "phones", v); break;
      case "contact.email": emails(r.contact); break;
      case "deal.title": putText(r.deal, "title", v, 300); break;
      case "deal.amount": {
        const a = amount(v);
        if (a === null) r.warnings.push(`«${col}»: «${v}» — не число, сумма пропущена`);
        else r.deal.amount = a;
        break;
      }
      case "deal.currency": {
        const c0 = v.toUpperCase().replace(/[₽.]/g, "").trim();
        const c = c0 === "РУБ" || c0 === "Р" || c0 === "" ? "RUB" : c0 === "$" || c0 === "ДОЛЛ" ? "USD" : c0 === "€" || c0 === "ЕВРО" ? "EUR" : c0;
        if (/^[A-Z]{3}$/.test(c)) r.deal.currency = c;
        else r.warnings.push(`«${col}»: «${v}» — неизвестная валюта, пропущено`);
        break;
      }
      case "deal.stage": r.stage = v; break;
      case "note": r.note += `${r.note ? "\n" : ""}${col}: ${v}`; break;
    }
  });
  const hasContact = Object.keys(r.contact).length > 0;
  if ("title" in r.deal || "amount" in r.deal) {
    if (!("title" in r.deal)) {
      const who = (r.company.name ?? r.contact.first_name ?? "клиент") as string;
      r.deal.title = [...`Сделка: ${who}`].slice(0, 300).join("");
    }
  } else r.deal = {};
  if (hasContact && !("first_name" in r.contact) && !("last_name" in r.contact) && Object.keys(r.company).length) {
    // Телефон и почта без имени человека — контакты самой компании.
    for (const k of ["phones", "emails"]) {
      const list = r.contact[k];
      if (Array.isArray(list)) for (const v of list) pushList(r.company, k, String(v));
    }
    if ("position" in r.contact) r.warnings.push("Должность без имени контакта пропущена");
    r.contact = {};
  }
  return r;
}

interface Preview { line: number; company: string | null; contact: string | null; deal: string | null; status: "new" | "existing" | "skip" | "empty" | "error"; existing: string | null; messages: string[] }
interface Planned { row: Row; preview: Preview; companyMatch: string | null; contactMatch: string | null }

function displayContact(c: Record<string, unknown>): string | null {
  if (!Object.keys(c).length) return null;
  const n = [c.first_name, c.last_name].filter((v) => typeof v === "string" && v).join(" ");
  if (n) return n;
  for (const k of ["phones", "emails"]) if (Array.isArray(c[k]) && (c[k] as string[])[0]) return (c[k] as string[])[0]!;
  return null;
}

/** Найденные на сервере записи по ключам дубликатов (одним запросом на 100 ключей). */
async function existing(table: "companies" | "contacts", ws: string, all: string[]): Promise<Map<string, CrmRecord>> {
  const out = new Map<string, CrmRecord>();
  const title = table === "companies" ? "name" : "full_name";
  for (const part of chunks([...new Set(all)], 100)) {
    const p = new URLSearchParams({ select: `id,${title},dedupe_keys`, workspace_id: `eq.${ws}`, deleted_at: "is.null", dedupe_keys: `ov.{${part.map(quote).join(",")}}`, order: "created_at.asc,id.asc", limit: "5000" });
    for (const r of (await rest<CrmRecord[]>("GET", `${table}?${p}`)).data ?? []) {
      for (const k of (r.dedupe_keys as string[] | undefined) ?? []) if (!out.has(k)) out.set(k, r);
    }
  }
  return out;
}

async function plan(table: Table, opts: ImportOptions, ws: string): Promise<Planned[]> {
  if (opts.mapping.every((k) => !k || !label(k))) throw new WebError("Выберите, какие колонки загружать: ни одна не сопоставлена с полем CRM.", "bad_mapping");
  const dup = opts.duplicates ?? "link";
  const rows = table.rows.map((cells) => buildRow(table, cells, opts));
  let foundCompanies = new Map<string, CrmRecord>(), foundContacts = new Map<string, CrmRecord>();
  if (dup !== "create") {
    [foundCompanies, foundContacts] = await Promise.all([
      existing("companies", ws, rows.flatMap((r) => (Object.keys(r.company).length ? dedupeKeys("companies", r.company) : []))),
      existing("contacts", ws, rows.flatMap((r) => (Object.keys(r.contact).length ? dedupeKeys("contacts", r.contact) : []))),
    ]);
  }
  const seenCompanies = new Map<string, number>(), seenContacts = new Map<string, number>();
  return rows.map((row, i) => {
    const p: Preview = {
      line: i + 2, company: (row.company.name as string) ?? null, contact: displayContact(row.contact), deal: (row.deal.title as string) ?? null,
      status: "new", existing: null, messages: [...row.warnings],
    };
    let companyMatch: string | null = null, contactMatch: string | null = null;
    const hasCompany = Object.keys(row.company).length > 0, hasContact = Object.keys(row.contact).length > 0;
    if (!hasCompany && !hasContact) {
      p.status = Object.keys(row.deal).length || row.note ? "error" : "empty";
      if (p.status === "error") p.messages.push("Нет ни компании, ни контакта: сделку и заметку не к чему привязать");
    } else if (hasCompany && !("name" in row.company)) {
      p.status = "error";
      p.messages.push("У компании нет названия");
    } else if (hasContact && !("first_name" in row.contact) && !("last_name" in row.contact)) {
      p.status = "error";
      p.messages.push("У контакта нет имени, а компании в строке нет");
    } else if (dup !== "create") {
      if (hasCompany) {
        const ks = dedupeKeys("companies", row.company);
        const found = ks.map((k) => foundCompanies.get(k)).find(Boolean);
        const line = ks.map((k) => seenCompanies.get(k)).find((x) => x !== undefined);
        if (found) { companyMatch = String(found.id); p.existing = `Компания уже есть: ${String(found.name ?? "")}`; }
        else if (line !== undefined) { p.existing = `Та же компания, что в строке ${line}`; companyMatch = `line:${line}`; }
        for (const k of ks) if (!seenCompanies.has(k)) seenCompanies.set(k, p.line);
      }
      if (hasContact) {
        const ks = dedupeKeys("contacts", row.contact);
        const found = ks.map((k) => foundContacts.get(k)).find(Boolean);
        const line = ks.map((k) => seenContacts.get(k)).find((x) => x !== undefined);
        if (found) { contactMatch = String(found.id); p.existing ??= `Контакт уже есть: ${String(found.full_name ?? "")}`; }
        else if (line !== undefined) { contactMatch = `line:${line}`; p.existing ??= `Тот же контакт, что в строке ${line}`; }
        for (const k of ks) if (!seenContacts.has(k)) seenContacts.set(k, p.line);
      }
      if (hasCompany ? companyMatch : contactMatch) p.status = dup === "skip" ? "skip" : "existing";
    }
    return { row, preview: p, companyMatch, contactMatch };
  });
}

const ORDER: Record<string, number> = { error: 0, skip: 1, existing: 2 };
function previewOf(table: Table, planned: Planned[]) {
  const count = (s: string) => planned.filter((p) => p.preview.status === s).length;
  const live = planned.filter((p) => p.preview.status === "new" || p.preview.status === "existing");
  const items = planned.map((p) => p.preview).filter((p) => p.status !== "empty")
    .sort((a, b) => (ORDER[a.status] ?? (a.messages.length ? 3 : 4)) - (ORDER[b.status] ?? (b.messages.length ? 3 : 4)) || a.line - b.line)
    .slice(0, 100);
  return {
    rows: table.rows.length, new: count("new"), existing: count("existing"), skipped: count("skip"), errors: count("error"), empty: count("empty"),
    deals: live.filter((p) => Object.keys(p.row.deal).length).length, contacts: live.filter((p) => Object.keys(p.row.contact).length).length,
    warnings: planned.filter((p) => p.preview.messages.length).length, items,
  };
}

async function readTable(name: string, data: string): Promise<Table> {
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(data);
  } catch {
    throw new WebError("Файл не читается.", "bad_file");
  }
  try {
    return await parseTable(name, bytes);
  } catch (e) {
    if (e instanceof TableError) throw new WebError(e.message, "bad_file");
    throw e;
  }
}

// ---------------------------------------------------------------- журнал импортов этого браузера

interface Batch { id: string; file: string; createdAt: string; summary: Record<string, unknown> | null; undoneAt: string | null }
const historyKey = (ws: string, me: string) => `customers.web.imports.${me}.${ws}`;

function storage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}
function readHistory(ws: string, me: string): Batch[] {
  try { return JSON.parse(storage()?.getItem(historyKey(ws, me)) ?? "[]") as Batch[]; } catch { return []; }
}
function writeHistory(ws: string, me: string, list: Batch[]) {
  storage()?.setItem(historyKey(ws, me), JSON.stringify(list.slice(0, 20)));
}

/** Созданные импортом записи — в IndexedDB (их может быть десятки тысяч: localStorage мал). Без IndexedDB — в памяти. */
const memory = new Map<string, [string, string][]>();
function idb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = indexedDB.open("customers-web", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("imports");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}
async function putCreated(id: string, created: [string, string][]) {
  memory.set(id, created);
  const db = await idb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction("imports", "readwrite");
    tx.objectStore("imports").put(created, id);
    tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
  });
}
async function getCreated(id: string): Promise<[string, string][] | null> {
  if (memory.has(id)) return memory.get(id)!;
  const db = await idb();
  if (!db) return null;
  return new Promise((resolve) => {
    const req = db.transaction("imports").objectStore("imports").get(id);
    req.onsuccess = () => resolve((req.result as [string, string][] | undefined) ?? null);
    req.onerror = () => resolve(null);
  });
}

async function firstStage(ws: string, pipeline: string | null | undefined): Promise<[string, string]> {
  let pid = pipeline ?? null;
  if (!pid) {
    const r = (await rest<CrmRecord[]>("GET", `pipelines?select=id&workspace_id=eq.${ws}&deleted_at=is.null&order=is_default.desc,position.asc&limit=1`)).data;
    pid = r?.[0]?.id ? String(r[0].id) : null;
    if (!pid) throw new WebError("В Workspace нет воронки.", "no_pipeline");
  }
  const s = (await rest<CrmRecord[]>("GET", `pipeline_stages?select=id&workspace_id=eq.${ws}&pipeline_id=eq.${encodeURIComponent(pid)}&deleted_at=is.null&kind=eq.open&order=position.asc&limit=1`)).data;
  if (!s?.[0]?.id) throw new WebError("В воронке нет открытых этапов.", "no_stage");
  return [pid, String(s[0].id)];
}

async function stagesOf(ws: string, pipeline: string): Promise<Map<string, string>> {
  const rows = (await rest<CrmRecord[]>("GET", `pipeline_stages?select=id,name&workspace_id=eq.${ws}&pipeline_id=eq.${encodeURIComponent(pipeline)}&deleted_at=is.null&order=position.asc`)).data ?? [];
  const out = new Map<string, string>();
  for (const r of rows) {
    const k = String(r.name ?? "").trim().toLowerCase();
    if (!out.has(k)) out.set(k, String(r.id));
  }
  return out;
}

const PUSH_CHUNK = 200;

async function runImport(ctx: FilesContext, fileName: string, table: Table, opts: ImportOptions) {
  const { ws, me } = await ctx.active();
  const planned = await plan(table, opts, ws);
  const dup = opts.duplicates ?? "link";
  const source = `import:${[...fileName].slice(0, 80).join("")}`;
  const pipeline = planned.some((p) => Object.keys(p.row.deal).length && (p.preview.status === "new" || p.preview.status === "existing")) ? await firstStage(ws, opts.pipelineId) : null;
  const stages = pipeline ? await stagesOf(ws, pipeline[0]) : new Map<string, string>();
  const byLineCompany = new Map<number, string>(), byLineContact = new Map<number, string>();
  const resolve = (m: string | null, by: Map<number, string>) => (m?.startsWith("line:") ? by.get(Number(m.slice(5))) ?? null : m);
  const ops: { op: Op; line: number; kind: string }[] = [];
  const counts = { companies: 0, contacts: 0, deals: 0, notes: 0, linked: 0, skipped: 0 };
  const errors: { line: number; message: string }[] = [];
  const misses: string[] = [];
  for (const p of planned) {
    const s = p.preview.status;
    if (s === "empty") continue;
    if (s === "skip") { counts.skipped++; continue; }
    if (s === "error") { errors.push({ line: p.preview.line, message: p.preview.messages.join("; ") }); continue; }
    const line = p.preview.line;
    let companyId: string | null = null, contactId: string | null = null;
    if (Object.keys(p.row.company).length) {
      const found = dup === "link" ? resolve(p.companyMatch, byLineCompany) : null;
      if (found) { counts.linked++; companyId = found; }
      else {
        companyId = crypto.randomUUID();
        const c: Record<string, unknown> = { ...p.row.company, source };
        if (opts.ownerId) c.owner_id = opts.ownerId;
        c.dedupe_keys = dedupeKeys("companies", c);
        ops.push({ op: op("companies", companyId, c), line, kind: "companies" });
      }
      byLineCompany.set(line, companyId);
    }
    if (Object.keys(p.row.contact).length) {
      const found = dup === "link" ? resolve(p.contactMatch, byLineContact) : null;
      if (found) contactId = found;
      else {
        contactId = crypto.randomUUID();
        const c: Record<string, unknown> = { ...p.row.contact, source };
        if (companyId) c.company_id = companyId;
        if (opts.ownerId) c.owner_id = opts.ownerId;
        c.dedupe_keys = dedupeKeys("contacts", c);
        ops.push({ op: op("contacts", contactId, c), line, kind: "contacts" });
      }
      byLineContact.set(line, contactId);
    }
    if (Object.keys(p.row.deal).length && pipeline) {
      const [pid, first] = pipeline;
      let stage = first;
      if (p.row.stage) {
        const hit = stages.get(p.row.stage.trim().toLowerCase());
        if (hit) stage = hit;
        else if (!misses.includes(p.row.stage)) misses.push(p.row.stage);
      }
      const d: Record<string, unknown> = { ...p.row.deal, pipeline_id: pid, stage_id: stage };
      if (companyId) d.company_id = companyId;
      if (opts.ownerId) d.owner_id = opts.ownerId;
      const did = crypto.randomUUID();
      ops.push({ op: op("deals", did, d), line, kind: "deals" });
      if (contactId) ops.push({ op: op("deal_contacts", await dealContactId(did, contactId), { deal_id: did, contact_id: contactId }), line, kind: "deal_contacts" });
    }
    if (p.row.note.trim()) {
      const target = companyId ? ["company", companyId] : contactId ? ["contact", contactId] : null;
      if (target) ops.push({ op: op("notes", crypto.randomUUID(), { body: [...p.row.note].slice(0, 20000).join(""), entity_type: target[0], entity_id: target[1] }), line, kind: "notes" });
    }
  }
  const created: [string, string][] = [];
  const failedLines = new Set<number>();
  for (const part of chunks(ops, PUSH_CHUNK)) {
    let results: Record<string, unknown>[];
    try {
      results = await ctx.push(ws, part.map((x) => x.op));
    } catch {
      // Ответ мог потеряться после записи на сервере: та же пачка ещё раз — crm_push идемпотентен по op_id,
      // повтор вернёт итог уже записанного, а не создаст копии.
      try {
        results = await ctx.push(ws, part.map((x) => x.op));
      } catch (e) {
        // Итог неизвестен: строки — ошибки, но их id попадают в отмену импорта (несуществующие она пропускает).
        for (const x of part) {
          created.push([x.kind, x.op.id]);
          if (!failedLines.has(x.line)) { failedLines.add(x.line); errors.push({ line: x.line, message: e instanceof Error ? e.message : String(e) }); }
        }
        continue;
      }
    }
    part.forEach((x, i) => {
      const r = results[i] ?? {};
      if (r.status === "rejected") {
        if (!failedLines.has(x.line)) {
          failedLines.add(x.line);
          errors.push({ line: x.line, message: String(r.error ?? "Сервер отклонил запись") });
        }
        return;
      }
      created.push([x.kind, x.op.id]);
      if (x.kind in counts) counts[x.kind as keyof typeof counts]++;
    });
  }
  const summary = { ...counts, errors: errors.length, unknownStages: misses };
  const batchId = created.length ? crypto.randomUUID() : null;
  if (batchId) {
    await putCreated(batchId, created);
    writeHistory(ws, me, [{ id: batchId, file: [...fileName].slice(0, 200).join(""), createdAt: now(), summary, undoneAt: null }, ...readHistory(ws, me)]);
  }
  if (created.length) ctx.emit("workspace-changed");
  return { ...summary, batchId, errorRows: errors.slice(0, 200) };
}

async function undoImport(ctx: FilesContext, batch: string) {
  const { ws, me } = await ctx.active();
  const list = readHistory(ws, me);
  const b = list.find((x) => x.id === batch);
  if (!b) throw new WebError("Импорт не найден.", "not_found");
  if (b.undoneAt) return { removed: 0, alreadyUndone: true };
  const created = await getCreated(batch);
  if (!created) throw new WebError("Список записей этого импорта не сохранился в браузере: удалите их вручную.", "not_found");
  let removed = 0;
  const failed: string[] = [];
  for (const t of ["notes", "deal_contacts", "deals", "contacts", "companies"]) {
    const ids = created.filter(([k]) => k === t).map(([, id]) => id);
    for (const part of chunks(ids, 100)) {
      const rows = (await rest<CrmRecord[]>("GET", `${t}?select=id,version,deleted_at&workspace_id=eq.${ws}&id=in.(${part.join(",")})`)).data ?? [];
      const live = rows.filter((r) => !r.deleted_at);
      if (!live.length) continue;
      const results = await ctx.push(ws, live.map((r) => op(t, String(r.id), { deleted_at: now() }, "delete", Number(r.version ?? 0))));
      results.forEach((r) => (r.status === "rejected" ? failed.push(String(r.error ?? "отклонено")) : removed++));
    }
  }
  if (!failed.length) writeHistory(ws, me, list.map((x) => (x.id === batch ? { ...x, undoneAt: now() } : x)));
  ctx.emit("workspace-changed");
  return { removed, failed: failed.length, message: failed[0] ?? null };
}

// ================================================================ экспорт

type Src =
  | { k: "text"; f: string } | { k: "list"; f: string } | { k: "num"; f: string } | { k: "date"; f: string } | { k: "time"; f: string }
  | { k: "member"; f: string } | { k: "enum"; f: string } | { k: "name"; f: string; t: string } | { k: "dealContact" } | { k: "related" };
interface Col { key: string; ru: string; en: string; src: Src; def: boolean }
const col = (key: string, ru: string, en: string, src: Src, def: boolean): Col => ({ key, ru, en, src, def });
const OWNER = col("owner_id", "Ответственный", "Owner", { k: "member", f: "owner_id" }, true);
const CREATED = col("created_at", "Создано", "Created", { k: "time", f: "created_at" }, false);
const UPDATED = col("updated_at", "Изменено", "Updated", { k: "time", f: "updated_at" }, false);
const SOURCE = col("source", "Источник", "Source", { k: "text", f: "source" }, false);
const T = (f: string) => ({ k: "text" as const, f });
const SPEC: Record<string, [Col[], string, string]> = {
  companies: [[
    col("name", "Компания", "Company", T("name"), true), col("legal_name", "Юридическое название", "Legal entity", T("legal_name"), false),
    col("inn", "ИНН", "Tax ID", T("inn"), true), col("website", "Сайт", "Website", T("website"), true), col("domain", "Домен", "Domain", T("domain"), false),
    col("phones", "Телефон компании", "Company phone", { k: "list", f: "phones" }, true), col("emails", "Почта компании", "Company email", { k: "list", f: "emails" }, true),
    col("address", "Адрес", "Address", T("address"), true), col("industry", "Отрасль", "Industry", T("industry"), true), col("size_range", "Размер", "Size", T("size_range"), false),
    SOURCE, OWNER, CREATED, UPDATED,
  ], "Компании", "Companies"],
  contacts: [[
    col("full_name", "Контакт", "Contact", T("full_name"), true), col("first_name", "Имя", "First name", T("first_name"), false),
    col("last_name", "Фамилия", "Last name", T("last_name"), false), col("position", "Должность", "Position", T("position"), true),
    col("company_id", "Компания", "Company", { k: "name", f: "company_id", t: "companies" }, true),
    col("phones", "Телефон", "Phone", { k: "list", f: "phones" }, true), col("emails", "Почта", "Email", { k: "list", f: "emails" }, true),
    SOURCE, OWNER, CREATED, UPDATED,
  ], "Контакты", "Contacts"],
  deals: [[
    col("title", "Сделка", "Deal", T("title"), true), col("pipeline_id", "Воронка", "Pipeline", { k: "name", f: "pipeline_id", t: "pipelines" }, false),
    col("stage_id", "Этап", "Stage", { k: "name", f: "stage_id", t: "pipeline_stages" }, true), col("status", "Статус", "Status", { k: "enum", f: "status" }, true),
    col("amount", "Сумма", "Amount", { k: "num", f: "amount" }, true), col("currency", "Валюта", "Currency", T("currency"), true),
    col("expected_close_date", "Ожидаемое закрытие", "Expected close", { k: "date", f: "expected_close_date" }, true),
    col("company_id", "Компания", "Company", { k: "name", f: "company_id", t: "companies" }, true), col("contact", "Контакт", "Contact", { k: "dealContact" }, true),
    col("lost_reason", "Причина проигрыша", "Lost reason", T("lost_reason"), false), col("closed_at", "Закрыта", "Closed", { k: "time", f: "closed_at" }, false),
    OWNER, CREATED, UPDATED,
  ], "Сделки", "Deals"],
  tasks: [[
    col("title", "Задача", "Task", T("title"), true), col("description", "Описание", "Description", T("description"), false),
    col("status", "Статус", "Status", { k: "enum", f: "status" }, true), col("priority", "Приоритет", "Priority", { k: "enum", f: "priority" }, true),
    col("due_at", "Срок", "Due", { k: "time", f: "due_at" }, true), col("remind_at", "Напомнить", "Reminder", { k: "time", f: "remind_at" }, false),
    col("assignee_id", "Исполнитель", "Assignee", { k: "member", f: "assignee_id" }, true), col("related", "Связано с", "Related to", { k: "related" }, true),
    col("completed_at", "Выполнена", "Completed", { k: "time", f: "completed_at" }, false), CREATED, UPDATED,
  ], "Задачи", "Tasks"],
  crm_leads: [[
    col("title", "Лид", "Lead", T("title"), true), col("person_name", "Контакт", "Contact", T("person_name"), true),
    col("company_name", "Компания", "Company", T("company_name"), true), col("phones", "Телефон", "Phone", { k: "list", f: "phones" }, true),
    col("emails", "Почта", "Email", { k: "list", f: "emails" }, true), col("status", "Статус", "Status", { k: "enum", f: "status" }, true),
    SOURCE, OWNER, CREATED, UPDATED,
  ], "Лиды", "Leads"],
};

const ENUMS: Record<string, [string, string]> = {
  "deals.status.open": ["Открыта", "Open"], "deals.status.won": ["Успешна", "Won"], "deals.status.lost": ["Потеряна", "Lost"],
  "tasks.status.todo": ["К выполнению", "To do"], "tasks.status.in_progress": ["В работе", "In progress"], "crm_leads.status.in_progress": ["В работе", "In progress"],
  "tasks.status.done": ["Готово", "Done"], "tasks.status.cancelled": ["Отменена", "Cancelled"],
  "tasks.priority.low": ["Низкий", "Low"], "tasks.priority.normal": ["Обычный", "Normal"], "tasks.priority.high": ["Высокий", "High"], "tasks.priority.urgent": ["Срочный", "Urgent"],
  "crm_leads.status.new": ["Новый", "New"], "crm_leads.status.qualified": ["Квалифицирован", "Qualified"],
  "crm_leads.status.disqualified": ["Отклонён", "Disqualified"], "crm_leads.status.converted": ["Переведён", "Converted"],
};
const NAME_COLUMN: Record<string, string> = { companies: "name", contacts: "full_name", deals: "title", crm_leads: "title", pipelines: "name", pipeline_stages: "name" };
const CUSTOM = "cf:";
export const MAX_EXPORT = 100_000;

const pick = (lang: "ru" | "en", ru: string, en: string) => (lang === "en" ? en : ru);
/** Заголовки выгрузки есть на русском и английском: для остальных языков интерфейса берётся английский, как в ядре. */
const langOf = (l: unknown): "ru" | "en" => (/^(ru|$)/i.test(String(l ?? "").trim()) ? "ru" : "en");

async function customDefs(table: string, ws: string): Promise<CrmRecord[]> {
  const t = entity(table).entityType;
  if (!t) return [];
  return (await rest<CrmRecord[]>("GET", `custom_fields?select=*&workspace_id=eq.${ws}&entity_type=eq.${t}&deleted_at=is.null&order=position.asc&limit=${MAX_LIMIT}`)).data ?? [];
}

export async function exportFields(ctx: FilesContext, table: string, lang: unknown) {
  const spec = SPEC[table];
  if (!spec) throw new WebError("Эти записи не выгружаются.", "bad_entity");
  const { ws } = await ctx.active();
  const l = langOf(lang);
  const out = spec[0].map((c) => ({ key: c.key, title: pick(l, c.ru, c.en), default: c.def, custom: false }));
  for (const d of await customDefs(table, ws)) if (d.id && typeof d.label === "string") out.push({ key: `${CUSTOM}${d.id}`, title: d.label, default: true, custom: true });
  return out;
}

async function namesOf(table: string, ws: string, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const title = NAME_COLUMN[table];
  if (!title) return out;
  for (const part of chunks([...new Set(ids.filter(Boolean))], 150)) {
    for (const r of (await rest<CrmRecord[]>("GET", `${table}?select=id,${title}&workspace_id=eq.${ws}&id=in.(${part.join(",")})`)).data ?? []) out.set(String(r.id), String(r[title] ?? ""));
  }
  return out;
}

const listText = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => (x as string).trim()).join(", ") : typeof v === "string" ? v : "");
const text = (s: string): Cell => (s ? { t: "text", v: s } : { t: "empty" });
function dateCell(v: unknown): Cell {
  const m = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2})/.exec(v) : null;
  return m ? { t: "date", y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) } : { t: "empty" };
}
function timeCell(v: unknown): Cell {
  if (typeof v !== "string") return { t: "empty" };
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return { t: "empty" };
  d.setSeconds(0, 0);
  return { t: "time", at: d };
}
function customCell(kind: string, v: unknown, lang: "ru" | "en"): Cell {
  if (v === null || v === undefined) return { t: "empty" };
  if (typeof v === "boolean") return { t: "text", v: v ? pick(lang, "да", "yes") : pick(lang, "нет", "no") };
  if (typeof v === "number") return { t: "num", v };
  if (typeof v === "string") return kind === "date" && dateCell(v).t === "date" ? dateCell(v) : text(v);
  if (Array.isArray(v)) return text(listText(v));
  return { t: "text", v: JSON.stringify(v) };
}

/** Все строки выгрузки страницами по 5 000 (не больше 100 000, как в приложении). */
async function allRows(table: string, q: WsQuery, ws: string, me: string, serverSearch: boolean): Promise<CrmRecord[]> {
  const e = entity(table);
  const base = { ...q, deleted: false };
  const cp = listParams(e, base, ws, me, new Date(), false, serverSearch);
  cp.set("select", "id");
  cp.set("limit", "0");
  const total = (await rest<unknown[]>("GET", `${e.table}?${cp}`, undefined, { Prefer: "count=exact" })).total ?? 0;
  if (total > MAX_EXPORT) throw new WebError(`Записей больше ${MAX_EXPORT}. Сузьте выборку фильтром или поиском.`, "too_many");
  const out: CrmRecord[] = [];
  for (let offset = 0; ; ) {
    const page = (await rest<CrmRecord[]>("GET", `${e.table}?${listParams(e, { ...base, limit: MAX_LIMIT, offset }, ws, me, new Date(), true, serverSearch)}`)).data ?? [];
    out.push(...page);
    // Сервер может отдавать меньше запрошенного (предел PostgREST max-rows, обычно 1 000): идём дальше, пока не
    // получим все посчитанные записи или пустую страницу.
    if (page.length === 0 || out.length >= total || out.length >= MAX_EXPORT) return out;
    offset += page.length;
  }
}

export interface ExportRequest { entity: string; collection?: string | null; query?: WsQuery; format: string; fields: string[]; lang: string }

export async function buildSheet(ctx: FilesContext, req: ExportRequest, serverSearch: boolean): Promise<{ sheet: Sheet; table: string }> {
  const { ws, me, perms } = await ctx.active();
  if (!perms.has("records.export")) throw new WebError("Недостаточно прав для экспорта записей.", "forbidden");
  let table = req.entity;
  let q: WsQuery = req.query ?? {};
  if (req.collection) {
    const c = (await rest<CrmRecord[]>("GET", `collections?select=*&workspace_id=eq.${ws}&id=eq.${encodeURIComponent(req.collection)}`)).data?.[0];
    if (!c) throw new WebError("Коллекция не найдена.", "not_found");
    const e = byType(String(c.entity_type));
    if (!e) throw new WebError("Неизвестный тип коллекции.", "bad_collection");
    table = e.table;
    const base = queryFromConfig(c.config);
    q = { ...base, filters: [...(base.filters ?? []), ...(q.filters ?? [])], sort: q.sort?.length ? q.sort : base.sort, search: q.search };
  }
  const spec = SPEC[table];
  if (!spec) throw new WebError("Эти записи не выгружаются.", "bad_entity");
  const lang = langOf(req.lang);
  const defs = await customDefs(table, ws);
  for (const k of req.fields) {
    const known = spec[0].some((c) => c.key === k) || (k.startsWith(CUSTOM) && defs.some((d) => d.id === k.slice(CUSTOM.length)));
    if (!known) throw new WebError(`Неизвестная колонка: ${k}`, "bad_field");
  }
  const chosen = spec[0].filter((c) => req.fields.includes(c.key));
  const custom = defs.filter((d) => req.fields.includes(`${CUSTOM}${d.id}`));
  if (!chosen.length && !custom.length) throw new WebError("Выберите хотя бы одну колонку.", "no_fields");

  const rows = await allRows(table, q, ws, me, serverSearch);
  const ids = rows.map((r) => String(r.id));
  const members = chosen.some((c) => c.src.k === "member") ? await ctx.members() : new Map<string, string>();
  const names = new Map<string, Map<string, string>>();
  const need = async (t: string, list: string[]) => {
    const m = names.get(t) ?? new Map<string, string>();
    const missing = list.filter((id) => id && !m.has(id));
    for (const [k, v] of await namesOf(t, ws, missing)) m.set(k, v);
    names.set(t, m);
  };
  const dealContact = new Map<string, string>();
  for (const c of chosen) {
    if (c.src.k === "name") await need(c.src.t, rows.map((r) => String(r[(c.src as { f: string }).f] ?? "")));
    if (c.src.k === "dealContact") {
      for (const part of chunks(ids, 150)) {
        const links = (await rest<CrmRecord[]>("GET", `deal_contacts?select=deal_id,contact_id&workspace_id=eq.${ws}&deleted_at=is.null&deal_id=in.(${part.join(",")})&order=created_at.asc,id.asc`)).data ?? [];
        // Первый добавленный контакт сделки.
        for (const l of links) if (!dealContact.has(String(l.deal_id))) dealContact.set(String(l.deal_id), String(l.contact_id));
      }
      await need("contacts", [...dealContact.values()]);
    }
    if (c.src.k === "related") {
      for (const t of ["companies", "contacts", "deals", "crm_leads"]) {
        const et = entity(t).entityType;
        await need(t, rows.filter((r) => r.entity_type === et).map((r) => String(r.entity_id ?? "")));
      }
    }
  }
  const customValues = new Map<string, unknown>();
  if (custom.length) {
    const et = entity(table).entityType;
    for (const part of chunks(ids, 150)) {
      const vals = (await rest<CrmRecord[]>("GET", `custom_field_values?select=entity_id,field_id,value&workspace_id=eq.${ws}&entity_type=eq.${et}&deleted_at=is.null&entity_id=in.(${part.join(",")})`)).data ?? [];
      for (const v of vals) customValues.set(`${v.entity_id}:${v.field_id}`, v.value);
    }
  }
  const nameOf = (t: string, id: unknown) => names.get(t)?.get(String(id ?? "")) ?? "";
  const cell = (r: CrmRecord, c: Col): Cell => {
    const s = c.src;
    switch (s.k) {
      case "text": return text(typeof r[s.f] === "string" ? (r[s.f] as string).trim() : "");
      case "list": return text(listText(r[s.f]));
      case "num": { const n = r[s.f] === null || r[s.f] === undefined || r[s.f] === "" ? NaN : Number(r[s.f]); return Number.isFinite(n) ? { t: "num", v: n } : { t: "empty" }; }
      case "date": return dateCell(r[s.f]);
      case "time": return timeCell(r[s.f]);
      case "member": return typeof r[s.f] === "string" ? { t: "text", v: members.get(r[s.f] as string) ?? pick(lang, "Участник", "Member") } : { t: "empty" };
      case "enum": { const v = r[s.f]; if (typeof v !== "string") return { t: "empty" }; const l = ENUMS[`${table}.${s.f}.${v}`]; return text(l ? pick(lang, l[0], l[1]) : v); }
      case "name": return text(nameOf(s.t, r[s.f]));
      case "dealContact": return text(nameOf("contacts", dealContact.get(String(r.id))));
      case "related": { const t = byType(String(r.entity_type ?? ""))?.table ?? ""; return text(nameOf(t, r.entity_id)); }
    }
  };
  const headers = [...chosen.map((c) => pick(lang, c.ru, c.en)), ...custom.map((d) => String(d.label ?? ""))];
  const data = rows.map((r) => [...chosen.map((c) => cell(r, c)), ...custom.map((d) => {
    const v = customValues.get(`${r.id}:${d.id}`);
    return v === undefined ? ({ t: "empty" } as Cell) : customCell(String(d.kind ?? "text"), v, lang);
  })]);
  return { sheet: { name: pick(lang, spec[1], spec[2]), headers, rows: data, lang }, table };
}

async function exportFile(ctx: FilesContext, req: ExportRequest, path: string, serverSearch: boolean) {
  if (req.format !== "csv" && req.format !== "xlsx") throw new WebError(`Неизвестный формат файла: ${req.format}`, "bad_format");
  const { ws } = await ctx.active();
  const { sheet, table } = await buildSheet(ctx, req, serverSearch);
  const bytes = req.format === "csv" ? toCsv(sheet) : await toXlsx(sheet);
  // Сервер проверяет право и записывает выгрузку в журнал; без его ответа файл не отдаётся.
  try {
    await rpc("log_export", { p_workspace: ws, p_entity: table, p_count: sheet.rows.length, p_format: req.format });
  } catch (e) {
    if (e instanceof WebError && e.code === "forbidden") throw new WebError("Недостаточно прав для экспорта записей.", "forbidden");
    throw e;
  }
  download(path, bytes, req.format === "csv" ? "text/csv;charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  return { count: sheet.rows.length };
}

// ================================================================ вложения

const MAX_ATTACHMENT = 5 * 1024 * 1024;

function quotaRefusal(used: unknown, limit: unknown, size: number): string | null {
  if (typeof used !== "number" || typeof limit !== "number" || used + size <= limit) return null;
  const mb = (b: number) => Math.round(b / 1_048_576);
  return `Место под вложения в этом Workspace закончилось: занято ${mb(used)} из ${mb(limit)} МБ. Удалите ненужные вложения и попробуйте снова.`;
}

async function attachAdd(ctx: FilesContext, args: Record<string, unknown>) {
  const { ws } = await ctx.active();
  let data: Uint8Array;
  try { data = fromBase64(String(args.data ?? "")); } catch { throw new WebError("Файл не читается.", "bad_file"); }
  if (data.length > MAX_ATTACHMENT) throw new WebError("Файл больше 5 МБ.", "too_big");
  const name = [...(String(args.name ?? "").split(/[\\/]/).pop() ?? "").trim()].slice(0, 255).join("");
  if (!name) throw new WebError("У файла нет имени.", "bad_name");
  const usage = await rpc<Record<string, unknown>>("attachment_usage", { p_workspace: ws }).catch(() => null);
  const refusal = usage ? quotaRefusal(usage.used, usage.limit, data.length) : null;
  if (refusal) throw new WebError(refusal, "attachmentQuota");
  const id = crypto.randomUUID();
  const fields = { entity_type: String(args.entityType ?? ""), entity_id: String(args.entityId ?? ""), name, mime: [...String(args.mime ?? "")].slice(0, 100).join(""), size: data.length };
  const [r] = await ctx.push(ws, [op("attachments", id, fields)]);
  if (r?.status === "rejected") throw new WebError(String(r.error ?? "").includes("permission") ? "Недостаточно прав." : `Сервер отклонил изменение: ${String(r.error ?? "")}`, "rejected");
  try {
    await rest("POST", "attachment_blobs", { attachment_id: id, workspace_id: ws, data: toBase64(data) }, { Prefer: "return=minimal,resolution=ignore-duplicates" });
  } catch (e) {
    // Файл не загрузился — метаданные без содержимого не оставляем.
    const v = (await rest<CrmRecord[]>("GET", `attachments?select=version&workspace_id=eq.${ws}&id=eq.${id}`).catch(() => null))?.data?.[0]?.version;
    await ctx.push(ws, [op("attachments", id, { deleted_at: now() }, "delete", Number(v ?? 1))]).catch(() => undefined);
    if (e instanceof WebError && /quota|53400/.test(`${e.message} ${e.code}`)) throw new WebError("Место под вложения в этом Workspace закончилось. Удалите ненужные вложения и попробуйте снова.", "attachmentQuota");
    throw e;
  }
  ctx.emit("workspace-changed");
  return (await rest<CrmRecord[]>("GET", `attachments?select=*&workspace_id=eq.${ws}&id=eq.${id}`)).data?.[0] ?? { id, ...fields };
}

async function attachSave(ctx: FilesContext, id: string, path: string) {
  const { ws } = await ctx.active();
  const meta = (await rest<CrmRecord[]>("GET", `attachments?select=name,mime&workspace_id=eq.${ws}&id=eq.${encodeURIComponent(id)}`)).data?.[0];
  if (!meta) throw new WebError("Вложение не найдено.", "not_found");
  const blob = (await rest<{ data: string }[]>("GET", `attachment_blobs?select=data&attachment_id=eq.${encodeURIComponent(id)}`)).data?.[0];
  if (!blob?.data) throw new WebError("Файл ещё не загружен автором в облако.", "not_found");
  let bytes: Uint8Array;
  try { bytes = fromBase64(blob.data); } catch { throw new WebError("Файл в облаке повреждён.", "bad_file"); }
  const name = String(meta.name ?? "file");
  download(path.startsWith(DOWNLOAD) ? path : `${DOWNLOAD}${name}`, bytes, String(meta.mime || "application/octet-stream"));
  return name;
}

// ================================================================ команды

/** Команды файлов. `undefined` — команда не отсюда. */
export async function filesCall(cmd: string, args: Record<string, unknown>, ctx: FilesContext, serverSearch: boolean): Promise<unknown> {
  const s = (k: string) => String(args[k] ?? "");
  switch (cmd) {
    case "ws_import_read": {
      const t = await readTable(s("name"), s("data"));
      return { headers: t.headers, rows: t.rows.length, sample: t.rows.slice(0, 5), mapping: suggest(t.headers), fields: FIELDS.map(([key, l]) => ({ key, label: l })) };
    }
    case "ws_import_preview": {
      const t = await readTable(s("name"), s("data"));
      const { ws } = await ctx.active();
      return previewOf(t, await plan(t, (args.options ?? { mapping: [] }) as ImportOptions, ws));
    }
    case "ws_import_run": {
      const t = await readTable(s("name"), s("data"));
      return runImport(ctx, s("name"), t, (args.options ?? { mapping: [] }) as ImportOptions);
    }
    case "ws_import_history": {
      const { ws, me } = await ctx.active();
      return readHistory(ws, me);
    }
    case "ws_import_undo":
      return undoImport(ctx, s("batch"));
    case "ws_export_fields":
      return exportFields(ctx, s("entity"), args.lang);
    case "ws_export":
      return exportFile(ctx, (args.request ?? {}) as ExportRequest, s("path"), serverSearch);
    case "ws_attach_add":
      return attachAdd(ctx, args);
    case "ws_attach_save":
      return attachSave(ctx, s("id"), s("path"));
    default:
      return undefined;
  }
}

