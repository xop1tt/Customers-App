// Источники лидов: ключи совпадают с Rust-ядром.

import type { SearchSettings, SourceItem } from "../api/types";

export interface SourceMeta {
  key: string;
  title: string;
  icon: string;
  group: "rss" | "telegram" | "vk" | "osm";
  access: string;
  note: string;
  /** Правила площадки ограничивают сбор: показать перед включением (ADR-119). */
  rules?: { message: string; url: string };
}

export const SOURCES: SourceMeta[] = [
  { key: "fl_ru", title: "RSS-ленты", icon: "rss", group: "rss", access: "Бесплатно", note: "Любые публичные RSS- и Atom-ленты заказов, например FL.ru. Ленты хранят только последние записи." },
  { key: "telegram_channels", title: "Telegram-каналы", icon: "telegram", group: "telegram", access: "Бесплатно", note: "Только публичные каналы с веб-превью t.me/s. Bot API чужие каналы не читает.",
    rules: { url: "https://telegram.org/tos/content-licensing", message: "Правила Telegram ограничивают автоматический сбор сообщений, в том числе для ИИ. Включая источник, вы сами отвечаете за соблюдение этих правил и законов о персональных данных в вашей стране." } },
  { key: "vk_communities", title: "VK-сообщества", icon: "vk", group: "vk", access: "Бесплатный ключ", note: "Нужен бесплатный сервисный ключ VK (dev.vk.com). Читаются стены выбранных сообществ.",
    rules: { url: "https://dev.vk.com/ru/rules", message: "Правила VK запрещают без согласия передавать другим, продавать и анализировать записи со стен сообществ, а также использовать их для рекламы. Включая источник, вы сами отвечаете за соблюдение этих правил и законов о персональных данных в вашей стране." } },
  { key: "osm_organizations", title: "OpenStreetMap", icon: "pin", group: "osm", access: "Бесплатно", note: "Overpass API, данные ODbL (© участники OpenStreetMap). Полнота в РФ ниже, чем у Яндекса и 2ГИС." },
];

export const sourceTitle = (key: string) => SOURCES.find((s) => s.key === key)?.title ?? key;

export function sourceSettings(s: SearchSettings, group: SourceMeta["group"]) {
  return group === "rss" ? s.rss : group === "telegram" ? s.telegram : group === "vk" ? s.vk : s.osm;
}

/** Сколько значений задано у источника: лент, каналов, сообществ, регионов. */
export function sourceItemCount(s: SearchSettings, group: SourceMeta["group"]): number {
  switch (group) {
    case "rss": return s.rss.feeds.length;
    case "telegram": return s.telegram.channels.length;
    case "vk": return s.vk.communities.length;
    case "osm": return s.osm.regions.length;
  }
}

/** Своя частота ленты, канала или сообщества, часы. Чаще раза в 2 часа площадки не опрашиваются (как автопоиск). */
export const ITEM_INTERVALS = [2, 3, 6, 12, 24, 48, 120, 168];

/** Назначить записи свою частоту; 0 — «По умолчанию». */
export function setItemInterval(items: Record<string, SourceItem>, value: string, hours: number): Record<string, SourceItem> {
  const { intervalHours: _old, ...rest } = items[value] ?? {};
  return { ...items, [value]: hours ? { ...rest, intervalHours: hours } : rest };
}

export const INTERVAL_OPTIONS = [1, 2, 3, 6, 12, 24, 48, 120, 168].map((h) => h);
