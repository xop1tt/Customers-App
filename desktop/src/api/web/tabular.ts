// Таблицы для импорта и экспорта в веб-версии (пакет W4): чтение CSV и первого листа .xlsx, запись CSV и .xlsx.
// Правила те же, что у ядра (`workspace/import.rs`, `workspace/export.rs`, `csvfmt.rs`): кодировки UTF-8, UTF-16 и
// Windows-1251, разделитель по первой строке, защита ячеек от формул, пределы размера файла и числа строк.

import { unzip, zip, ZipError } from "./zip";

export const MAX_FILE = 10 * 1024 * 1024;
export const MAX_ROWS = 20_000;
const MAX_UNZIPPED = 64 * 1024 * 1024;

export class TableError extends Error {}

export interface Table {
  headers: string[];
  rows: string[][];
}

// ---------------------------------------------------------------- чтение

export function decode(data: Uint8Array): string {
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return new TextDecoder("utf-8").decode(data.subarray(3));
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data.subarray(2));
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder("utf-16be").decode(data.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return new TextDecoder("windows-1251").decode(data);
  }
}

/** Разделитель — тот из `;`, `,`, табуляции, которого больше всего в первой строке вне кавычек. */
function delimiter(text: string): string {
  const counts: [string, number][] = [[";", 0], [",", 0], ["\t", 0]];
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (ch === "\n" && !quoted) break;
    else if (!quoted) for (const c of counts) if (c[0] === ch) c[1]++;
  }
  let best: [string, number] = [";", 0];
  for (const c of counts) if (c[1] > best[1]) best = c;
  return best[1] > 0 ? best[0] : ";";
}

/** CSV по RFC 4180: поля в кавычках могут содержать разделитель, перевод строки и `""`. */
export function parseCsv(text: string): string[][] {
  const d = delimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === d) { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      rows.push(row); row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function xmlDoc(bytes: Uint8Array | undefined): Document | null {
  if (!bytes) return null;
  const doc = new DOMParser().parseFromString(new TextDecoder().decode(bytes), "application/xml");
  return doc.getElementsByTagName("parsererror").length ? null : doc;
}
const byLocal = (root: Document | Element, name: string) => Array.from(root.getElementsByTagNameNS("*", name));
const attr = (e: Element, name: string) => e.getAttribute(name) ?? Array.from(e.attributes).find((a) => a.localName === name)?.value ?? null;

function firstSheet(files: Map<string, Uint8Array>): string | null {
  const wb = xmlDoc(files.get("xl/workbook.xml"));
  const sheet = wb ? byLocal(wb, "sheet")[0] : undefined;
  const rid = sheet ? attr(sheet, "id") : null;
  const rels = xmlDoc(files.get("xl/_rels/workbook.xml.rels"));
  if (!rid || !rels) return null;
  const rel = byLocal(rels, "Relationship").find((r) => r.getAttribute("Id") === rid);
  const t = rel?.getAttribute("Target")?.replace(/^\/+/, "");
  if (!t) return null;
  return t.startsWith("xl/") ? t : `xl/${t}`;
}

function sharedStrings(files: Map<string, Uint8Array>): string[] {
  const doc = xmlDoc(files.get("xl/sharedStrings.xml"));
  if (!doc) return [];
  // Фонетические подсказки (rPh) в текст ячейки не входят.
  return byLocal(doc, "si").map((si) => byLocal(si, "t").filter((t) => !t.parentElement || t.parentElement.localName !== "rPh").map((t) => t.textContent ?? "").join(""));
}

/** «AB12» → 27 (номер колонки с нуля). */
export function columnIndex(ref: string): number | null {
  const letters = /^[A-Za-z]{1,3}/.exec(ref)?.[0];
  if (!letters) return null;
  return [...letters.toUpperCase()].reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
}

/** Целые числа без «.0»: телефоны и ИНН, сохранённые как числа. */
function numberText(v: string): string {
  const f = Number(v);
  return v !== "" && Number.isFinite(f) && Number.isInteger(f) && Math.abs(f) < 1e15 ? String(f) : v;
}

export async function parseXlsx(data: Uint8Array): Promise<string[][]> {
  let files: Map<string, Uint8Array>;
  try {
    files = await unzip(data, (n) => n === "xl/workbook.xml" || n === "xl/_rels/workbook.xml.rels" || n === "xl/sharedStrings.xml" || n.startsWith("xl/worksheets/"), MAX_UNZIPPED);
  } catch (e) {
    const p = e instanceof ZipError ? e.problem : "corrupt";
    throw new TableError(p === "too_big" ? "Файл Excel слишком большой после распаковки." : p === "method" ? "Файл Excel сжат неподдерживаемым способом. Сохраните его как .csv." : "Файл Excel повреждён или это не .xlsx.");
  }
  let sheet = firstSheet(files);
  if (!sheet || !files.has(sheet)) sheet = files.has("xl/worksheets/sheet1.xml") ? "xl/worksheets/sheet1.xml" : null;
  if (!sheet) throw new TableError("В файле Excel нет листов.");
  const strings = sharedStrings(files);
  const doc = xmlDoc(files.get(sheet));
  if (!doc) throw new TableError("Лист Excel не читается: файл повреждён.");
  const rows: string[][] = [];
  for (const r of byLocal(doc, "row")) {
    const row: string[] = [];
    for (const c of byLocal(r, "c")) {
      const ref = attr(c, "r");
      const col = (ref ? columnIndex(ref) : null) ?? row.length;
      const kind = attr(c, "t") ?? "";
      const v = byLocal(c, "v")[0]?.textContent ?? "";
      const inline = byLocal(c, "t").map((t) => t.textContent ?? "").join("");
      const text = kind === "s" ? (strings[Number(v.trim())] ?? "") : kind === "b" ? (v.trim() === "1" ? "да" : "нет") : kind === "inlineStr" ? inline : kind === "str" || kind === "e" ? v : numberText(v.trim());
      if (col < 16_384) {
        while (row.length <= col) row.push("");
        row[col] = text;
      }
    }
    rows.push(row);
    if (rows.length > MAX_ROWS + 1) throw new TableError(`В файле больше ${MAX_ROWS} строк. Разделите его на части.`);
  }
  return rows;
}

/** CSV или XLSX (первый лист) → заголовки и строки одинаковой ширины (как `import::parse`). */
export async function parseTable(fileName: string, data: Uint8Array): Promise<Table> {
  if (data.length > MAX_FILE) throw new TableError("Файл больше 10 МБ. Разделите его на части.");
  const lower = fileName.toLowerCase();
  let cells: string[][];
  if ((data[0] === 0x50 && data[1] === 0x4b && data[2] === 3 && data[3] === 4) || lower.endsWith(".xlsx")) cells = await parseXlsx(data);
  else if (lower.endsWith(".xls")) throw new TableError("Старый формат Excel (.xls) не поддерживается. Сохраните файл как .xlsx или .csv.");
  else cells = parseCsv(decode(data));
  cells = cells.filter((r) => r.some((c) => c.trim() !== ""));
  if (!cells.length) throw new TableError("В файле нет данных.");
  const width = Math.max(...cells.map((r) => r.length));
  const headers = cells.shift()!.map((h) => h.trim());
  while (headers.length < width) headers.push("");
  headers.forEach((h, i) => { if (!h) headers[i] = `Колонка ${i + 1}`; });
  if (cells.length > MAX_ROWS) throw new TableError(`В файле больше ${MAX_ROWS} строк. Разделите его на части.`);
  for (const r of cells) while (r.length < width) r.push("");
  return { headers, rows: cells };
}

// ---------------------------------------------------------------- запись

export type Cell = { t: "empty" } | { t: "text"; v: string } | { t: "num"; v: number } | { t: "date"; y: number; m: number; d: number } | { t: "time"; at: Date };
export interface Sheet {
  name: string;
  headers: string[];
  rows: Cell[][];
  lang: "ru" | "en";
}

/** Ячейки, которые табличные редакторы считают формулами, экранируются апострофом (кроме номеров телефонов). */
function neutralize(s: string): string {
  if (!s || !"=+-@\t\r".includes(s[0]!)) return s;
  if (/^[0-9+\-() ]+$/.test(s) && /\d/.test(s)) return s;
  return `'${s}`;
}

export function csvEscape(raw: string): string {
  const s = neutralize(raw);
  return /[,"\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const pad = (n: number) => String(n).padStart(2, "0");
function numberText2(n: number, lang: "ru" | "en"): string {
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  return lang === "ru" ? String(n).replace(".", ",") : String(n);
}
export function cellText(c: Cell, lang: "ru" | "en"): string {
  switch (c.t) {
    case "empty": return "";
    case "text": return c.v;
    case "num": return numberText2(c.v, lang);
    case "date": return `${pad(c.d)}.${pad(c.m)}.${c.y}`;
    case "time": return `${pad(c.at.getDate())}.${pad(c.at.getMonth() + 1)}.${c.at.getFullYear()} ${pad(c.at.getHours())}:${pad(c.at.getMinutes())}`;
  }
}

/** CSV для Excel и Google Таблиц: BOM, `;`, CRLF. Несколько телефонов через запятую апострофа не получают. */
export function toCsv(sheet: Sheet): Uint8Array {
  const text = (s: string) => (s.includes(",") && /^[0-9+\-() ,]+$/.test(s) && /\d/.test(s) ? `"${s}"` : csvEscape(s));
  let out = sheet.headers.map(csvEscape).join(";") + "\r\n";
  for (const row of sheet.rows) out += row.map((c) => (c.t === "text" ? text(c.v) : cellText(c, sheet.lang))).join(";") + "\r\n";
  const body = new TextEncoder().encode(out);
  const res = new Uint8Array(body.length + 3);
  res.set([0xef, 0xbb, 0xbf]);
  res.set(body, 3);
  return res;
}

function xml(s: string): string {
  let out = "";
  for (const c of s) {
    const code = c.codePointAt(0)!;
    if (c === "&") out += "&amp;";
    else if (c === "<") out += "&lt;";
    else if (c === ">") out += "&gt;";
    else if (c === '"') out += "&quot;";
    else if ((code < 0x20 && c !== "\t" && c !== "\n" && c !== "\r") || code === 0xfffe || code === 0xffff) continue;
    else out += c;
  }
  return out;
}

export function columnName(i: number): string {
  let s = "";
  for (;;) {
    s = String.fromCharCode(65 + (i % 26)) + s;
    if (i < 26) break;
    i = Math.floor(i / 26) - 1;
  }
  return s;
}

/** Дата и время как число Excel: дни от 30.12.1899 (местное время пользователя). */
const BASE = Date.UTC(1899, 11, 30);
const serialOf = (y: number, m: number, d: number, h = 0, mi = 0) => (Date.UTC(y, m - 1, d, h, mi) - BASE) / 86_400_000;

function sheetXml(sheet: Sheet): string {
  const widths = sheet.headers.map((h) => [...h].length);
  for (const row of sheet.rows.slice(0, 200)) {
    row.forEach((c, i) => {
      const w = Math.max(0, ...cellText(c, sheet.lang).split("\n").map((l) => [...l].length));
      if (i < widths.length) widths[i] = Math.max(widths[i]!, w);
    });
  }
  let x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>';
  widths.forEach((w, i) => { x += `<col min="${i + 1}" max="${i + 1}" width="${Math.min(Math.max(w + 2, 10), 60)}" customWidth="1"/>`; });
  x += "</cols><sheetData>";
  const text = (at: string, s: string, style: number) => `<c r="${at}"${style ? ` s="${style}"` : ""} t="inlineStr"><is><t xml:space="preserve">${xml(s)}</t></is></c>`;
  x += '<row r="1">' + sheet.headers.map((h, i) => text(`${columnName(i)}1`, h, 1)).join("") + "</row>";
  sheet.rows.forEach((row, n) => {
    const r = n + 2;
    x += `<row r="${r}">`;
    row.forEach((c, i) => {
      const at = `${columnName(i)}${r}`;
      if (c.t === "text") x += text(at, c.v, 0);
      else if (c.t === "num" && Number.isFinite(c.v)) x += `<c r="${at}"><v>${c.v}</v></c>`;
      else if (c.t === "date") x += `<c r="${at}" s="2"><v>${serialOf(c.y, c.m, c.d)}</v></c>`;
      else if (c.t === "time") x += `<c r="${at}" s="3"><v>${serialOf(c.at.getFullYear(), c.at.getMonth() + 1, c.at.getDate(), c.at.getHours(), c.at.getMinutes())}</v></c>`;
    });
    x += "</row>";
  });
  return x + "</sheetData></worksheet>";
}

const CONTENT_TYPES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>';
const ROOT_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
const WORKBOOK_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>';
const STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="22" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>';

function workbookXml(sheetName: string): string {
  const name = [...sheetName].filter((c) => !"\\/?*[]:".includes(c)).slice(0, 31).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets><sheet name="${xml(name || "Sheet1")}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
}

/** Книга Excel с одним листом: закреплённая строка заголовков, ширина колонок по содержимому. */
export async function toXlsx(sheet: Sheet): Promise<Uint8Array> {
  const e = new TextEncoder();
  return zip([
    ["[Content_Types].xml", e.encode(CONTENT_TYPES)],
    ["_rels/.rels", e.encode(ROOT_RELS)],
    ["xl/workbook.xml", e.encode(workbookXml(sheet.name))],
    ["xl/_rels/workbook.xml.rels", e.encode(WORKBOOK_RELS)],
    ["xl/styles.xml", e.encode(STYLES)],
    ["xl/worksheets/sheet1.xml", e.encode(sheetXml(sheet))],
  ]);
}
