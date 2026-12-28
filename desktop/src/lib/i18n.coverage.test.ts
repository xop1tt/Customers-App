// Полнота перевода: каждая русская строка интерфейса, ядра и сервера переведена на английский, а остальные языки знают всё, что знает
// английский. Упал тест — добавьте перевод (docs/I18N.md) или, если строку никто не видит, впишите её в исключения ниже с причиной.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collect } from "../../scripts/i18n-strings.mjs";
import { EN } from "./i18n.en";
import { normalizeKey, pluralCategories, setLanguage, translate } from "./i18n";
import { LOCALES, dictionaryFiles, type Language } from "./locales";
import { CORE_KEYS, CORE_OWN } from "./locales/core";

interface Found { text: string; file: string; line: number }
const CYRILLIC = /[А-Яа-яЁё]/;
const LANGUAGES = (Object.keys(LOCALES) as Language[]).filter((l) => l !== "ru");
/** Полные словари: у региональных вариантов только отличия от базового языка. */
const FULL = LANGUAGES.filter((l) => l !== "en" && !LOCALES[l].base);
const key = (k: string) => normalizeKey(k).replace(/\$\{#\}/g, "${v}").trim();

/** Файлы, где русский текст — не интерфейс. */
const NOT_UI: Array<[RegExp, string]> = [
  [/lib\/(aiTools|aiFiles)\.ts$|state\/ai\.ts$/, "описания инструментов и данные для модели Ai"],
  [/lib\/format\.ts$|lib\/calendar\.ts$|lib\/team\.ts$/, "даты, числа и единицы: форматируются по языку, проверяет i18n.test.ts"],
  [/api\/web\/files\.ts$|workspace\/(import|export|dedupe)\.rs$|src\/export\.rs$/, "заголовки таблиц и слова для распознавания колонок"],
  [/search\/(scoring|settings|sources|contact)\.rs$|src\/(crm|contact|models|util|whatsnew|time)\.rs$/, "слова для поиска и оценки лидов, шаблоны текста"],
  [/src\/(reports|identity|db|mail)\.rs$|search\/http\.rs$|cloud\/http\.rs$/, "отчёт разработчику, служебные проверки и журнал"],
  [/src\/e2e\.rs$|\/tests?\.rs$|tray_text\.rs$|src\/locale\.rs$/, "проверки и тексты, у которых свой тест"],
];

/** Отдельные строки, которые никто не видит. */
const NOT_SHOWN = new Set([
  // запись в консоль и письмо разработчику
  "[web] команда недоступна в веб-версии: ${v}", "<details><summary>Журнал ошибок</summary>\n\n```\n${v}\n```\n</details>",
  // формы собственности, буква «ё» и слова, которые убираются при сравнении
  "ооо", "оао", "зао", "пао", "ао", "ип", "нко", "е", "тел", "город",
  // распознавание коллекций, созданных старыми версиями
  "Все клиенты|🤝", "Мои клиенты|⭐", "Новые лиды|🌱", "Сделки на этой неделе|📅", "Просроченные задачи|⏰", "Успешные сделки|🏆", "Потерянные сделки|🥀",
  // имя файла, проверка в тестах, хвост итога поиска (целиком — «Поиск завершён: … С ошибками: …»)
  "leadgen-${v}-перенос.db", "16 байт", "сессия открывается", ". С ошибками: ${v}",
  // уведомление Windows: перевод в locales/core.ts
  "${v} в «${v}»",
  // куски итога модерации, целиком — «… одобрен и опубликован в каталоге»
  "(коннектор снят с каталога)", "и опубликован в каталоге",
]);

let en: (ru: string) => string | null;
beforeAll(async () => { await setLanguage("en"); en = translate; });
afterAll(() => setLanguage("ru"));

/** Как строка выглядит на экране: вместо вставок — число. */
const sample = (text: string) => text.replace(/\$\{[^}]*\}/g, "7");

function untranslated(list: Found[]): string[] {
  const seen = new Set<string>();
  return list.filter((s) => !NOT_UI.some(([file]) => file.test(s.file)) && !NOT_SHOWN.has(s.text)).flatMap((s) => {
    const text = sample(s.text);
    if (!CYRILLIC.test(text) || seen.has(text)) return [];
    seen.add(text);
    const out = en(text);
    return out === null || CYRILLIC.test(out) ? [`${s.file}:${s.line}  ${s.text}`] : [];
  });
}

describe("полнота перевода", () => {
  it("интерфейс", () => { expect(untranslated(collect("ui"))).toEqual([]); });
  it("сообщения ядра", () => { expect(untranslated(collect("rust"))).toEqual([]); });
  it("сообщения сервера", () => { expect(untranslated(collect("sql"))).toEqual([]); });

  it("английский: вставки совпадают", () => { expect(broken("en", EN)).toEqual([]); });

  it.each(FULL)("%s: те же строки, что в английском, вставки и формы слов на месте", async (lang) => {
    const d = (await dictionaryFiles[lang]!()).default;
    const have = new Set(Object.keys(d).map(key));
    const need = new Set(Object.keys(EN).map(key));
    expect([...need].filter((k) => !have.has(k))).toEqual([]);
    expect([...have].filter((k) => !need.has(k))).toEqual([]);
    expect(broken(lang, d)).toEqual([]);
  });

  it.each(LANGUAGES.filter((l) => LOCALES[l].base && dictionaryFiles[l]))("%s: региональный словарь содержит только известные строки", async (lang) => {
    const d = (await dictionaryFiles[lang]!()).default;
    const need = new Set(Object.keys(EN).map(key));
    expect(Object.keys(d).filter((k) => !need.has(key(k)))).toEqual([]);
    expect(broken(lang, d)).toEqual([]);
  });

  it("тексты ядра (меню значка, уведомления) собраны из словарей", async () => {
    await expect(JSON.stringify(await coreTexts(), null, 1) + "\n").toMatchFileSnapshot("../../src-tauri/locales/core.json");
  });
});

/** Ошибки в словаре: пустой перевод, потерянная или лишняя вставка, русские буквы, неверное число форм. */
function broken(lang: Language, d: Record<string, string>): string[] {
  const forms = pluralCategories(new Intl.PluralRules(LOCALES[lang].intl)).length;
  return Object.entries(d).flatMap(([ru, out]) => {
    const slots = [...ru.matchAll(/\$\{/g)].map((_, i) => String(i + 1));
    const used = [...new Set([...out.matchAll(/\$(\d)|\{(\d):/g)].map((m) => m[1] ?? m[2]))].sort();
    const words = !ru.includes("{") && ru.split("|").length === 3 ? [out] : [...out.matchAll(/\{\d:([^{}]*)\}/g)].map((m) => m[1] ?? "");
    const names = [...ru.matchAll(/(?<!\$)\{[a-z]+\}/g)].map((m) => m[0]);
    const why = !out.trim() ? "пусто" : slots.join() !== used.join() ? "вставки" : words.some((w) => w.split("|").length !== forms) ? "формы слова"
      : names.some((n) => !out.includes(n)) ? "подстановка" : lang !== "uk" && CYRILLIC.test(out) ? "русские буквы" : "";
    return why ? [`${why}: ${ru} → ${out}`] : [];
  });
}

/** `src-tauri/locales/core.json`: язык → русский текст → перевод, региональные варианты уже дополнены базовым языком. */
async function coreTexts(): Promise<Record<string, Record<string, string>>> {
  const table = async (lang: Language) => new Map(Object.entries(lang === "en" ? EN : dictionaryFiles[lang] ? (await dictionaryFiles[lang]()).default : {}).map(([k, v]) => [key(k), v]));
  const result: Record<string, Record<string, string>> = {};
  for (const lang of [...LANGUAGES].sort()) {
    const base = LOCALES[lang].base;
    const own = await table(lang);
    const common = base ? await table(base) : own;
    const texts: Record<string, string> = {};
    for (const k of [...CORE_KEYS, ...Object.keys(CORE_OWN)].sort()) {
      const special = CORE_OWN[k];
      const out = special ? special[lang] ?? (base && special[base]) : own.get(key(k)) ?? common.get(key(k));
      if (!out || /\{\d:/.test(out)) throw new Error(`${lang}: ${k}`);
      texts[k] = lang === "de-CH" ? out.replace(/ß/g, "ss").replace(/„/g, "«").replace(/“/g, "»") : out;
    }
    result[lang] = texts;
  }
  return result;
}
