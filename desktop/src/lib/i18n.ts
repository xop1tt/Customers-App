// Язык интерфейса. Тексты в коде написаны по-русски; перевод берётся из словаря по русской строке: английский — `i18n.en.ts`,
// остальные — `locales/<язык>.json` (загружаются, когда язык выбран). Устройство и правила — docs/I18N.md (ADR-120).
// Перевод делается на лету: `translate` для строки и `startDomTranslation` для всего окна (текст, подсказки, поля).
// Нет перевода — берётся базовый язык (de-AT → de), затем английский, затем русский: новый текст не ломает экран.

import { EN } from "./i18n.en";
import { LOCALES, dictionaryFiles, type Language } from "./locales";

export type { Language } from "./locales";
export type LanguageChoice = "system" | Language;
type Dictionary = Record<string, string>;

let current: Language = "ru";
let wanted: Language = "ru";
const listeners = new Set<() => void>();

export const getLanguage = (): Language => current;
/** Тег для `Intl`: даты, числа и формы множественного числа выбранного языка. */
export const intlTag = (): string => LOCALES[current].intl;
export const subscribeLanguage = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };

/** Язык по выбору пользователя; «как в системе» — ближайший поддерживаемый к языку системы, иначе английский. */
export function resolveLanguage(choice: string | null | undefined, systemLanguage: string | null | undefined): Language {
  const chosen = (Object.keys(LOCALES) as Language[]).find((l) => l.toLowerCase() === (choice ?? "").toLowerCase());
  if (chosen) return chosen;
  const [base = "", ...rest] = (systemLanguage ?? "").replace(/_/g, "-").toLowerCase().split("-");
  const has = (...tags: string[]) => tags.some((t) => rest.includes(t));
  switch (base) {
    case "zh": return has("hant") || (!has("hans") && has("tw", "hk", "mo")) ? "zh-Hant" : "zh-Hans";
    case "pt": return has("br") || !rest.length ? "pt-BR" : "pt-PT";
    case "es": return has("es") || !rest.length ? "es" : "es-419";
    case "de": return has("at") ? "de-AT" : has("ch", "li") ? "de-CH" : "de";
    case "fr": return has("ca") ? "fr-CA" : "fr";
    case "en": return has("gb", "au", "nz", "ie", "in", "za") ? "en-GB" : "en";
    case "ru": case "uk": case "it": case "pl": case "ja": return base;
    default: return "en";
  }
}

export const systemLanguage = (): string => (typeof navigator === "undefined" ? "ru" : navigator.language || "ru");

// ------------------------------------------------------------------ словарь

const loaded = new Map<string, Dictionary>();

/** Словари языка от точного к общему: региональный, базовый, английский. */
function chain(lang: Language): Dictionary[] {
  const out: Dictionary[] = [];
  for (let l: Language | undefined = lang; l && l !== "ru"; l = LOCALES[l].base) {
    const d = l === "en" ? EN : loaded.get(l);
    if (d) out.push(d);
  }
  if (!out.includes(EN)) out.push(EN);
  return out;
}

/** Загружает словари языка (и базового). Русский и английский есть всегда. */
async function load(lang: Language): Promise<void> {
  for (let l: Language | undefined = lang; l; l = LOCALES[l].base) {
    const file = dictionaryFiles[l];
    if (file && !loaded.has(l)) loaded.set(l, (await file()).default);
  }
}
const ready = (lang: Language): boolean => {
  for (let l: Language | undefined = lang; l; l = LOCALES[l].base) if (dictionaryFiles[l] && !loaded.has(l)) return false;
  return true;
};

/** Вставка в ключе: `${#…}` — только число, иначе любой текст; `{a|b|c}` — любая из форм слова. */
const SLOT = /\$\{(#?)[^}]*\}|\{([^{}|]*(?:\|[^{}|]*)+)\}/g;
/** Ключ без имён переменных: `${integer(n)}` и `${v}` — одно и то же. */
export const normalizeKey = (key: string): string => key.replace(/\$\{(?!#)[^}]*\}/g, "${v}");

interface Rule { re: RegExp; out: string; literal: number }
interface Compiled { exact: Map<string, string>; rules: Rule[]; plurals: Map<string, string>; numbers: Intl.PluralRules; categories: string[] }
let compiled: { lang: Language; data: Compiled } | null = null;
let cache = new Map<string, string | null>();
/** Готовые тексты на кириллице (украинский): страница не должна переводить их ещё раз. */
let produced = new Set<string>();

function compile(lang: Language): Compiled {
  if (compiled?.lang === lang) return compiled.data;
  const escape = (s: string) => s.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  const exact = new Map<string, string>();
  const plurals = new Map<string, string>();
  const rules = new Map<string, Rule>();
  for (const d of chain(lang)) {
    for (const [raw, value] of Object.entries(d)) {
      // Пробелы по краям страница сохраняет сама, поэтому в словаре они не важны.
      const key = raw.trim(), out = value.trim();
      if (!key.includes("{")) {
        if (key.split("|").length === 3) { if (!plurals.has(key)) plurals.set(key, out); } else if (!exact.has(key)) exact.set(key, out);
        continue;
      }
      const id = normalizeKey(key);
      if (rules.has(id)) continue;
      let source = "", literal = 0, last = 0;
      for (const m of key.matchAll(SLOT)) {
        const text = key.slice(last, m.index);
        literal += text.length;
        source += escape(text);
        if (m[2] !== undefined) { source += `(?:${m[2].split("|").map(escape).join("|")})`; literal += 1; }
        else if (m[1]) source += "(\\d[\\d\\s.,’]*)";
        // Вставка вплотную к слову бывает пустой: «Задачи${n ? ` · ${n}` : ""}».
        else source += /\S$/.test(text) || (!m.index && /^\p{L}/u.test(key.slice(m[0].length))) ? "(.*?)" : "(.+?)";
        last = m.index + m[0].length;
      }
      const tail = key.slice(last);
      rules.set(id, { re: new RegExp(`^${source}${escape(tail)}$`, "s"), out, literal: literal + tail.length + (key.includes("${#") ? 0.5 : 0) });
    }
  }
  // Слово без числа («сделка» в журнале): формы уже есть у «сделка|сделки|сделок».
  for (const [key, out] of plurals) {
    const forms = out.split("|");
    key.split("|").forEach((word, i) => { if (!exact.has(word)) exact.set(word, forms[Math.min(i, forms.length - 1)] ?? out); });
  }
  const numbers = new Intl.PluralRules(LOCALES[lang].intl);
  // Чем длиннее неизменяемая часть шаблона, тем он точнее: «Каждые ${n} ч» раньше, чем «${n} ч».
  const data = { exact, plurals, rules: [...rules.values()].sort((a, b) => b.literal - a.literal), numbers, categories: pluralCategories(numbers) };
  compiled = { lang, data };
  cache = new Map();
  produced = new Set();
  return data;
}

/** Порядок форм в словаре: one, few, many, other — только те, что различаются для целых чисел. */
export function pluralCategories(rules: Intl.PluralRules): string[] {
  const seen = new Set<string>();
  for (let n = 0; n <= 200; n++) seen.add(rules.select(n));
  return ["zero", "one", "two", "few", "many", "other"].filter((c) => seen.has(c));
}

function pickForm(forms: string, n: number, c: Compiled): string {
  const list = forms.split("|");
  const at = c.categories.indexOf(c.numbers.select(n));
  return list[at < 0 ? list.length - 1 : Math.min(at, list.length - 1)] ?? forms;
}

const numberIn = (s: string): number => Number(s.replace(/\D/g, "") || 0);

/** Слово при числе на текущем языке: ключ словаря — три русские формы («лид|лида|лидов»). */
export function pluralWord(n: number, one: string, few: string, many: string): string | null {
  if (current === "ru") return null;
  const c = compile(current);
  const forms = c.plurals.get(`${one}|${few}|${many}`);
  return forms === undefined ? null : remember(pickForm(forms, n, c));
}

const hasCyrillic = (s: string) => /[А-Яа-яЁё]/.test(s);
function remember(s: string): string {
  if (hasCyrillic(s)) { if (produced.size > 5000) produced.clear(); produced.add(s.trim()); }
  return s;
}

/** Перевод русской строки или null, если его нет. Пробелы по краям сохраняются. Для русского языка — английский. */
export function translate(ru: string): string | null {
  if (!hasCyrillic(ru)) return null;
  const core = ru.trim();
  const at = ru.indexOf(core);
  const c = compile(current === "ru" ? "en" : current);
  let out = cache.get(core);
  if (out === undefined) {
    out = produced.has(core) ? null : translateCore(core, c);
    if (cache.size > 5000) cache.clear();
    cache.set(core, out);
  }
  return out === null ? null : ru.slice(0, at) + out + ru.slice(at + core.length);
}

function translateCore(core: string, c: Compiled, depth = 0): string | null {
  if (depth > 0 && produced.has(core)) return null; // уже готовое слово, например из `plural`
  const exact = c.exact.get(core) ?? c.exact.get(core.replace(/\s+/g, " "));
  if (exact !== undefined) return exact;
  if (depth > 2 || !hasCyrillic(core)) return null;
  for (const r of c.rules) {
    const m = r.re.exec(core);
    if (!m) continue;
    // `{1:one|other}` — форма слова по числу из первой вставки.
    const forms = r.out.replace(/\{(\d):([^{}]*)\}/g, (_, i: string, f: string) => pickForm(f, numberIn(m[Number(i)] ?? ""), c));
    // Вставки тоже могут быть русскими словами («лидов», «мин»): их переводим отдельно.
    return forms.replace(/\$(\d)/g, (_, i: string) => {
      const part = m[Number(i)] ?? "";
      const word = part.trim();
      const done = word && translateCore(word, c, depth + 1);
      return done ? part.replace(word, () => done) : part;
    });
  }
  // Продолжение подписи («· обн. 3»): переводим то, что после точки.
  if (core.startsWith("· ")) {
    const rest = translateCore(core.slice(2).trim(), c, depth + 1);
    return rest === null ? null : `· ${rest}`;
  }
  // Составные подписи («1 запись · 15:16»): переводим каждый кусок.
  if (core.includes(" · ")) {
    // Кусок бывает записан в словаре вместе с точкой: «· последняя проверка ${v}».
    const piece = (p: string) => translateCore(p, c, depth + 1) ?? translateCore(`· ${p}`, c, depth + 1)?.replace(/^·\s*/, "") ?? null;
    const parts = core.split(" · ").map((p) => ({ p, out: piece(p.trim()) }));
    if (parts.some((x) => x.out !== null)) return parts.map((x) => x.out ?? x.p).join(" · ");
  }
  return null;
}

/** Для кода: русская строка → строка на текущем языке. */
export function t(ru: string): string {
  if (current === "ru") return ru;
  const out = translate(ru);
  return out === null ? ru : remember(out);
}

// ------------------------------------------------------------------ перевод страницы

const ATTRS = ["aria-label", "placeholder", "title", "data-tip", "alt"] as const;
/** Исходные (русские) значения, чтобы вернуть русский язык и не переводить дважды. */
const textOriginal = new WeakMap<Text, { ru: string; shown: string }>();
const attrOriginal = new WeakMap<Element, Map<string, { ru: string; shown: string }>>();
let observer: MutationObserver | null = null;

function translateText(node: Text) {
  const known = textOriginal.get(node);
  if (known && node.data === known.shown) return; // это уже наш перевод
  const ru = node.data;
  const en = translate(ru);
  if (en === null || en === ru) { textOriginal.delete(node); return; }
  textOriginal.set(node, { ru, shown: en });
  node.data = en;
}

function translateAttrs(el: Element) {
  for (const name of ATTRS) {
    const value = el.getAttribute(name);
    if (value === null) continue;
    const known = attrOriginal.get(el)?.get(name);
    if (known && value === known.shown) continue;
    const en = translate(value);
    if (en === null || en === value) { attrOriginal.get(el)?.delete(name); continue; }
    if (!attrOriginal.has(el)) attrOriginal.set(el, new Map());
    attrOriginal.get(el)?.set(name, { ru: value, shown: en });
    el.setAttribute(name, en);
  }
}

function walk(root: Node, visit: (n: Node) => void) {
  visit(root);
  if (root.nodeType === Node.ELEMENT_NODE || root.nodeType === Node.DOCUMENT_NODE || root.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let n = w.nextNode();
    while (n) { visit(n); n = w.nextNode(); }
  }
}

const SKIP = new Set(["SCRIPT", "STYLE", "TEXTAREA", "INPUT"]);

function visitForward(n: Node) {
  if (n.nodeType === Node.TEXT_NODE) {
    const p = n.parentElement;
    if (p && !SKIP.has(p.tagName) && !p.closest("[data-no-translate]")) translateText(n as Text);
  } else if (n.nodeType === Node.ELEMENT_NODE) {
    const el = n as Element;
    if (!el.closest("[data-no-translate]")) translateAttrs(el);
  }
}

function visitBack(n: Node) {
  if (n.nodeType === Node.TEXT_NODE) {
    const k = textOriginal.get(n as Text);
    if (k && (n as Text).data === k.shown) (n as Text).data = k.ru;
    textOriginal.delete(n as Text);
  } else if (n.nodeType === Node.ELEMENT_NODE) {
    const el = n as Element;
    const m = attrOriginal.get(el);
    if (m) {
      for (const [name, k] of m) if (el.getAttribute(name) === k.shown) el.setAttribute(name, k.ru);
      attrOriginal.delete(el);
    }
  }
}

function startDomTranslation() {
  if (observer || typeof document === "undefined") return;
  walk(document.body, visitForward);
  observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "characterData") visitForward(r.target);
      else if (r.type === "attributes") visitForward(r.target);
      else r.addedNodes.forEach((n) => walk(n, visitForward));
    }
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [...ATTRS] });
}

function stopDomTranslation() {
  if (!observer || typeof document === "undefined") return;
  observer.disconnect();
  observer = null;
  walk(document.body, visitBack);
}

/**
 * Переключает язык: страница переводится или возвращается к русскому, подписчики перерисовываются.
 * Если словарь уже загружен (русский и английский — всегда), это происходит сразу, до возврата из функции.
 */
export function setLanguage(lang: Language): Promise<void> {
  wanted = lang;
  if (ready(lang)) { apply(lang); return Promise.resolve(); }
  // Пока словарь загружался, могли выбрать другой язык: применяем только последний выбор.
  return load(lang).then(() => { if (wanted === lang) apply(lang); });
}

function apply(lang: Language) {
  if (lang === current && (lang === "ru") === (observer === null)) return;
  stopDomTranslation();
  current = lang;
  if (typeof document !== "undefined") document.documentElement.lang = lang;
  if (lang !== "ru") startDomTranslation();
  listeners.forEach((f) => f());
}
