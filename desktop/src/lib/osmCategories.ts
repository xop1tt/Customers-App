// Категории организаций (OpenStreetMap): группы для меню и подбор по введённому тексту. Сам справочник — в ядре
// (`src-tauri/data/osm_catalog.json`): у каждой категории свои признаки на карте, поэтому произвольную категорию добавить нельзя.

import type { OsmCategory } from "../api/types";
import { t } from "./i18n";

/** Названия групп; те же, что `groupTitles` в справочнике ядра (сверяет тест). */
export const GROUP_TITLES: Record<string, string> = {
  beauty: "Красота и уход", dance: "Танцы", restaurant: "Питание", education: "Образование", medical: "Здоровье", fitness: "Спорт и фитнес",
  shop: "Магазины", retail: "Розница", hospitality: "Отели и туризм", auto: "Авто", services: "Услуги и офисы", construction: "Строительство",
  home: "Дом и интерьер", leisure: "Досуг и мероприятия",
};

export interface CategoryGroup { key: string; title: string; items: OsmCategory[] }

export function categoryGroups(list: OsmCategory[]): CategoryGroup[] {
  const groups = new Map<string, OsmCategory[]>();
  for (const c of list) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
  return [...groups].map(([key, items]) => ({ key, title: GROUP_TITLES[key] ?? items[0]?.label ?? key, items }));
}

const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е").trim();

/**
 * Категории под введённый текст: по названию на языке интерфейса и по-русски, по группе и по признакам карты
 * (`dentist`, `bakery`). Сначала те, чьё название начинается с текста, потом с него начинается слово, потом остальные.
 */
export function matchCategories(list: OsmCategory[], text: string): OsmCategory[] {
  const q = norm(text);
  if (!q) return [];
  const rank = (c: OsmCategory): number => {
    const names = [norm(t(c.label)), norm(c.label)];
    if (names.some((n) => n.startsWith(q))) return 0;
    if (names.some((n) => n.split(/[\s,-]+/).some((w) => w.startsWith(q)))) return 1;
    if (names.some((n) => n.includes(q))) return 2;
    const group = GROUP_TITLES[c.group] ?? "";
    if ([norm(t(group)), norm(group)].some((n) => n.includes(q))) return 3;
    return c.filters.some((f) => f.includes(q)) ? 4 : -1;
  };
  return list.map((c) => ({ c, r: rank(c) })).filter((x) => x.r >= 0).sort((a, b) => a.r - b.r).map((x) => x.c);
}
