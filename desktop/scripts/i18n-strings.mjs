// Русские строки приложения для перевода: интерфейс (TypeScript/TSX), сообщения ядра (Rust) и сервера (SQL).
// Используют тест полноты `src/lib/i18n.coverage.test.ts` и `node scripts/i18n-strings.mjs` (печатает список).
// Вставки приводятся к виду `${…}` — так же записаны ключи словаря.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst } from "vite";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CYRILLIC = /[А-Яа-яЁё]/;

/** Не интерфейс: тесты, демо-данные, сами словари. */
const SKIP_TS = /\.test\.tsx?$|\.d\.ts$|\/golden\/|\/lib\/i18n|\/lib\/locales\/|\/api\/(mock|wsMock|chatMock|marketMock)\.ts$|\/test-setup\.ts$/;

function files(dir, ext) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? files(p, ext) : ext.test(e.name) ? [p] : [];
  });
}

/** Строки одного файла TypeScript: литералы, шаблоны и текст JSX. */
export function fromTypeScript(source, lang = "tsx") {
  const found = [];
  const add = (text, start) => { const s = text.trim(); if (s && CYRILLIC.test(s)) found.push({ text: s, line: source.slice(0, start).split("\n").length }); };
  const visit = (n) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (n.type === "Literal" && typeof n.value === "string") add(n.value, n.start);
    else if (n.type === "JSXText") {
      // Как это делает React: переносы с отступами схлопываются в пробел.
      add(n.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(" "), n.start);
    } else if (n.type === "TemplateLiteral") {
      add(n.quasis.map((q, i) => q.value.cooked + (i < n.expressions.length ? "${v}" : "")).join(""), n.start);
    }
    for (const [k, v] of Object.entries(n)) if (k !== "type" && v && typeof v === "object") visit(v);
  };
  visit(parseAst(source, { lang }).body);
  return found;
}

/** Строки одного файла Rust: без комментариев и модулей тестов; `{имя}` в format! становится `${v}`. */
export function fromRust(source) {
  const found = [];
  const cut = source.search(/^#\[cfg\(test\)\]\s*\n(?:#\[[^\n]*\n)*\s*(?:pub(?:\([^)]*\))? )?mod /m);
  const code = cut < 0 ? source : source.slice(0, cut);
  const token = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|r(#+)"([\s\S]*?)"\1|"((?:[^"\\]|\\[\s\S])*)"|'(?:[^'\\\n]|\\[^\n]{1,8})'/g;
  for (const m of code.matchAll(token)) {
    const raw = m[2] ?? m[3];
    if (raw === undefined || !CYRILLIC.test(raw)) continue;
    const text = m[3] === undefined ? raw : raw.replace(/\\\n\s*/g, "").replace(/\\n/g, "\n").replace(/\\"/g, "\"").replace(/\\\\/g, "\\");
    found.push({ text: text.replace(/\{[A-Za-z0-9_.]*(?::[^{}]*)?\}/g, "${v}").trim(), line: code.slice(0, m.index).split("\n").length });
  }
  return found;
}

/** Строки одной миграции: тексты ошибок, уведомлений, названия прав и ролей. Куски, которые склеиваются через `||`, пропускаются. */
export function fromSql(source) {
  const code = source.replace(/--[^\n]*/g, "").replace(/^comment on [^;]*;/gim, "");
  return [...code.matchAll(/(\|\|\s*)?'((?:[^']|'')*)'(?=(\s*\|\|)?)/g)]
    .filter((m) => !m[1] && !m[3] && CYRILLIC.test(m[2]))
    .map((m) => ({ text: m[2].replace(/''/g, "'").replace(/%[sI]?/g, "${v}").trim(), line: code.slice(0, m.index).split("\n").length }));
}

export function collect(kind) {
  if (kind === "sql") {
    const dir = join(ROOT, "../supabase/migrations");
    return files(dir, /\.sql$/).flatMap((f) => fromSql(readFileSync(f, "utf8")).map((s) => ({ ...s, file: relative(ROOT, f).replace(/\\/g, "/") })));
  }
  const [dir, ext] = kind === "rust" ? ["src-tauri/src", /\.rs$/] : ["src", /\.tsx?$/];
  return files(join(ROOT, dir), ext).filter((f) => kind === "rust" || !SKIP_TS.test(f.replace(/\\/g, "/"))).flatMap((f) => {
    const source = readFileSync(f, "utf8");
    const list = kind === "rust" ? fromRust(source) : fromTypeScript(source, f.endsWith("x") ? "tsx" : "ts");
    return list.map((s) => ({ ...s, file: relative(ROOT, f).replace(/\\/g, "/") }));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const s of [...collect("ui"), ...collect("rust"), ...collect("sql")]) console.log(`${s.file}:${s.line}\t${JSON.stringify(s.text)}`);
}
