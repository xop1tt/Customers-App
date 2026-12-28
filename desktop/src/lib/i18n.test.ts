import { afterEach, describe, expect, it } from "vitest";
import { getLanguage, resolveLanguage, setLanguage, t, translate, type Language } from "./i18n";
import { LOCALES } from "./locales";
import { periodTitle, weekdays } from "./calendar";
import { resolveTheme } from "./theme";
import { bytes, dateOnly, fullRu, integer, plural } from "./format";

afterEach(() => setLanguage("ru"));

describe("язык", () => {
  it("выбор пользователя главнее языка системы", () => {
    expect(resolveLanguage("en", "ru-RU")).toBe("en");
    expect(resolveLanguage("ru", "en-US")).toBe("ru");
    expect(resolveLanguage("system", "ru-RU")).toBe("ru");
    expect(resolveLanguage("system", "de-DE")).toBe("de");
    expect(resolveLanguage("system", "sv-SE")).toBe("en");
    expect(resolveLanguage("неизвестный", "ja-JP")).toBe("ja");
  });

  it("диалект системы: ближайший региональный вариант", () => {
    const pairs: Array<[string, string]> = [
      ["en-US", "en"], ["en-AU", "en-GB"], ["de-AT", "de-AT"], ["de-LI", "de-CH"], ["fr-BE", "fr"], ["fr-CA", "fr-CA"], ["es-ES", "es"], ["es-MX", "es-419"],
      ["pt", "pt-BR"], ["pt-PT", "pt-PT"], ["pt-AO", "pt-PT"], ["zh-CN", "zh-Hans"], ["zh-TW", "zh-Hant"], ["zh-HK", "zh-Hant"], ["zh-Hant-HK", "zh-Hant"], ["zh-Hans-HK", "zh-Hans"],
      ["uk", "uk"], ["pl_PL", "pl"], ["it-CH", "it"],
    ];
    for (const [system, lang] of pairs) expect(resolveLanguage("system", system), system).toBe(lang);
  });

  it("переводит точные строки, шаблоны и склонения", () => {
    expect(translate("Настройки")).not.toBeNull();
    expect(translate("Каждые 15 мин")).toBe("Every 15 min");
    expect(translate("Выбрано: 3 лида")).toBe("Selected: 3 leads");
    expect(translate("5 записей")).toBe("5 items");
    expect(translate("  Сбросить ")).toBe("  Reset ");
  });

  it("непереведённое остаётся русским, а не ломает экран", () => {
    expect(translate("Совсем новая строка без перевода")).toBeNull();
    expect(translate("English only")).toBeNull();
    setLanguage("en");
    expect(t("Совсем новая строка без перевода")).toBe("Совсем новая строка без перевода");
  });

  it("t() переводит только в английском режиме", () => {
    expect(t("Сбросить")).toBe("Сбросить");
    setLanguage("en");
    expect(t("Сбросить")).toBe("Reset");
  });

  it("страница переводится и возвращается обратно", async () => {
    document.body.innerHTML = `<button aria-label="Сбросить">Сбросить</button><p>Новый текст</p>`;
    setLanguage("en");
    expect(document.body.querySelector("button")?.textContent).toBe("Reset");
    expect(document.body.querySelector("button")?.getAttribute("aria-label")).toBe("Reset");
    // новые узлы тоже переводятся
    const p = document.createElement("span");
    p.textContent = "Сбросить";
    document.body.append(p);
    await Promise.resolve();
    expect(p.textContent).toBe("Reset");
    setLanguage("ru");
    expect(document.body.querySelector("button")?.textContent).toBe("Сбросить");
    expect(p.textContent).toBe("Сбросить");
  });

  it("даты, размеры и числа следуют языку", () => {
    const iso = "2026-11-05T09:42:00";
    expect(fullRu(iso)).toBe("5 ноября 2026, 09:42");
    expect(bytes(1536)).toBe("1,5 КБ");
    setLanguage("en");
    expect(fullRu(iso)).toBe("November 5, 2026, 09:42");
    expect(bytes(1536)).toBe("1.5 KB");
    expect(integer(12345)).toBe("12,345");
  });
});

describe("остальные языки", () => {
  it("формы слова при числе", async () => {
    const said = async (lang: Language) => { await setLanguage(lang); return [1, 2, 5, 21].map((n) => `${n} ${plural(n, "день", "дня", "дней")}`); };
    expect(await said("ru")).toEqual(["1 день", "2 дня", "5 дней", "21 день"]);
    expect(await said("uk")).toEqual(["1 день", "2 дні", "5 днів", "21 день"]);
    expect(await said("pl")).toEqual(["1 dzień", "2 dni", "5 dni", "21 dni"]);
    expect(await said("de")).toEqual(["1 Tag", "2 Tage", "5 Tage", "21 Tage"]);
    expect(await said("ja")).toEqual(["1 日", "2 日", "5 日", "21 日"]);
  });

  it("фраза из ядра склоняется по правилам языка", async () => {
    await setLanguage("pl");
    expect([1, 3, 12].map((n) => translate(`${n} лида`))).toEqual(["1 lead", "3 leady", "12 leadów"]);
  });

  it("слово из форм числа и кусок подписи переводятся отдельно", async () => {
    await setLanguage("en");
    expect(translate("сделка")).toBe("deal");
    expect(translate("1 item · последняя проверка 21:29")).toBe("1 item · last checked 21:29");
    expect(translate("· обн. 3")).toBe("· upd. 3");
  });

  it("региональный вариант дополняется базовым языком", async () => {
    await setLanguage("de-AT");
    expect(t("Настройки")).toBe("Einstellungen");
    expect(dateOnly("2026-01-05T09:42:00")).toBe("5. Jänner 2026");
    await setLanguage("de");
    expect(dateOnly("2026-01-05T09:42:00")).toBe("5. Januar 2026");
    await setLanguage("de-CH");
    expect(t("Закрыть")).not.toContain("ß");
    await setLanguage("en-GB");
    expect(t("Цвет: Чат")).toMatch(/^Colour/);
    expect(dateOnly("2026-01-05T09:42:00")).toBe("5 January 2026");
    await setLanguage("pt-PT");
    expect(t("Настройки")).toBe("Definições");
    await setLanguage("pt-BR");
    expect(t("Настройки")).toBe("Configurações");
  });

  it("словарь грузится в фоне: действует последний выбор", async () => {
    const first = setLanguage("fr-CA");
    const second = setLanguage("ru");
    await Promise.all([first, second]);
    expect(getLanguage()).toBe("ru");
  });

  it("числа и размеры", async () => {
    await setLanguage("fr");
    expect(bytes(1536)).toBe("1,5 Ko");
    await setLanguage("uk");
    expect(bytes(1536)).toBe("1,5 КБ");
    await setLanguage("de");
    expect(integer(1234567)).toBe("1.234.567");
    expect(bytes(1536)).toBe("1,5 KB");
  });

  it("календарь", async () => {
    const day = new Date(2026, 10, 11);
    await setLanguage("de");
    expect(weekdays()).toEqual(["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"]);
    expect(periodTitle("month", day)).toBe("November 2026");
    await setLanguage("es");
    expect(periodTitle("month", day)).toBe("Noviembre de 2026");
    await setLanguage("ja");
    expect(periodTitle("month", day)).toBe("2026年11月");
    expect(periodTitle("week", day)).toContain("2026");
  });

  it("украинский текст не переводится второй раз", async () => {
    document.body.innerHTML = "<p>Настройки</p><b>Задачи · 3</b>";
    await setLanguage("uk");
    const p = document.body.querySelector("p")!;
    expect(p.textContent).toBe("Налаштування");
    p.textContent = t("Закрыть");
    await Promise.resolve();
    expect(p.textContent).toBe("Закрити");
    await setLanguage("de");
    expect(document.body.querySelector("b")?.textContent).toBe("Aufgaben · 3");
  });

  it("имена языков на экране остаются на своём языке", async () => {
    await setLanguage("en");
    for (const l of Object.values(LOCALES)) expect(translate(l.name)).toBeNull();
  });
});

describe("тема", () => {
  it("«как в системе» берёт тему системы", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
    expect(resolveTheme(undefined, false)).toBe("light");
  });
});
