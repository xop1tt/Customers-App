// Языки интерфейса. `base` — язык, из которого берётся всё, чего нет в региональном словаре.
// Региональный словарь хранит только отличия от базового.

export type Language =
  | "ru" | "en" | "en-GB" | "uk" | "de" | "de-AT" | "de-CH" | "fr" | "fr-CA" | "es" | "es-419"
  | "it" | "pt-BR" | "pt-PT" | "pl" | "zh-Hans" | "zh-Hant" | "ja";

export interface Locale {
  /** Название на самом языке: его узнают при любом языке интерфейса. */
  name: string;
  /** Тег BCP 47 для `Intl`: даты, числа, формы множественного числа. */
  intl: string;
  base?: Language;
}

export const LOCALES: Record<Language, Locale> = {
  ru: { name: "Русский", intl: "ru-RU" },
  en: { name: "English (US)", intl: "en-US" },
  "en-GB": { name: "English (UK)", intl: "en-GB", base: "en" },
  uk: { name: "Українська", intl: "uk-UA" },
  de: { name: "Deutsch (Deutschland)", intl: "de-DE" },
  "de-AT": { name: "Deutsch (Österreich)", intl: "de-AT", base: "de" },
  "de-CH": { name: "Deutsch (Schweiz)", intl: "de-CH", base: "de" },
  es: { name: "Español (España)", intl: "es-ES" },
  "es-419": { name: "Español (Latinoamérica)", intl: "es-419", base: "es" },
  fr: { name: "Français (France)", intl: "fr-FR" },
  "fr-CA": { name: "Français (Canada)", intl: "fr-CA", base: "fr" },
  it: { name: "Italiano", intl: "it-IT" },
  pl: { name: "Polski", intl: "pl-PL" },
  "pt-BR": { name: "Português (Brasil)", intl: "pt-BR" },
  "pt-PT": { name: "Português (Portugal)", intl: "pt-PT", base: "pt-BR" },
  "zh-Hans": { name: "简体中文", intl: "zh-Hans-CN" },
  "zh-Hant": { name: "繁體中文", intl: "zh-Hant-TW" },
  ja: { name: "日本語", intl: "ja-JP" },
};

const swiss = (d: Record<string, string>) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.replace(/ß/g, "ss").replace(/„/g, "«").replace(/“/g, "»")]));

type Load = () => Promise<{ default: Record<string, string> }>;

/**
 * Словари грузятся по требованию: в памяти только выбранный язык, его база и английский.
 * У австрийского немецкого своих слов в интерфейсе нет: отличаются только даты и числа (`Intl`).
 */
export const dictionaryFiles: Partial<Record<Language, Load>> = {
  "en-GB": () => import("./en-GB.json"),
  uk: () => import("./uk.json"),
  de: () => import("./de.json"),
  // В Швейцарии нет «ß», а кавычки — «ёлочки»: словарь получается из немецкого по правилу.
  "de-CH": async () => ({ default: swiss((await import("./de.json")).default) }),
  es: () => import("./es.json"),
  "es-419": () => import("./es-419.json"),
  fr: () => import("./fr.json"),
  "fr-CA": () => import("./fr-CA.json"),
  it: () => import("./it.json"),
  pl: () => import("./pl.json"),
  "pt-BR": () => import("./pt-BR.json"),
  "pt-PT": () => import("./pt-PT.json"),
  "zh-Hans": () => import("./zh-Hans.json"),
  "zh-Hant": () => import("./zh-Hant.json"),
  ja: () => import("./ja.json"),
};
