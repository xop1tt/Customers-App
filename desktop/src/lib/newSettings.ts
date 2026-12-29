// Пузырёк «Новое» в настройках: раздел или подраздел, где появились параметры, помечается, пока его не откроют.
// У самого параметра пузырёк стоит справа от названия: виден, пока открыт его раздел, а при следующем заходе пропадает.
// Как пометить новую функцию: вписать её в список ниже и передать код в `<SettingRow isNew="…">` или `<Group isNew="…">`.
// Какие метки уже просмотрены, хранится на этом устройстве (localStorage).

import { useSyncExternalStore } from "react";

export interface NewSetting {
  /** Уникальный код метки; новый параметр — новый код. */
  id: string;
  section: string;
  /** Подраздел; без него метка у самого раздела. */
  sub?: string;
}

const LIST = [
  { id: "2026-11-gsearch", section: "system", sub: "gsearch" },
  { id: "2026-12-cloud-ai", section: "aicloud", sub: "providers" },
  { id: "2026-12-quiet-windows", section: "notifications" },
  { id: "2026-12-source-rss", section: "sources", sub: "fl_ru" },
  { id: "2026-12-source-telegram", section: "sources", sub: "telegram_channels" },
  { id: "2026-12-source-vk", section: "sources", sub: "vk_communities" },
  { id: "2026-12-energy", section: "system", sub: "power" },
  { id: "2026-12-osm-categories", section: "sources", sub: "osm_organizations" },
  { id: "2026-12-tray", section: "system", sub: "tray" },
  { id: "2026-12-tiles", section: "appearance", sub: "today" },
  { id: "2026-12-languages", section: "appearance", sub: "look" },
] as const satisfies readonly NewSetting[];

/** Код метки: опечатку в `isNew` ловит проверка типов. */
export type NewSettingId = (typeof LIST)[number]["id"];
export const NEW_SETTINGS: readonly NewSetting[] = LIST;

const KEY = "customers.settingsSeen";
const EVENT = "customers:settings-seen";

function load(): string[] {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);
    const v = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

let seen = load();
let version = 0;
/** Что впервые показано в открытом сейчас подразделе: у этих параметров пузырёк остаётся до ухода из него. */
let visit: { place: string; ids: string[] } = { place: "", ids: [] };

const changed = () => {
  version++;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(EVENT));
};

/** Пометить параметры раздела (и подраздела) просмотренными. */
export function markSettingsSeen(section: string, sub: string | null) {
  const place = `${section}/${sub ?? ""}`;
  const moved = visit.place !== place;
  const had = visit.ids.length > 0;
  if (moved) visit = { place, ids: [] };
  const add = NEW_SETTINGS.filter((n) => n.section === section && (n.sub ? n.sub === sub : true) && !seen.includes(n.id)).map((n) => n.id);
  if (!add.length) {
    if (moved && had) changed();
    return;
  }
  visit = { place, ids: [...visit.ids, ...add] };
  seen = [...seen, ...add];
  try { localStorage.setItem(KEY, JSON.stringify(seen)); } catch { /* без хранилища метка вернётся при следующем запуске */ }
  changed();
}

/** Настройки закрыты или открываются заново: у просмотренных параметров пузырьков больше нет. */
export function endSettingsVisit() {
  visit = { place: "", ids: [] };
}

/** Для тестов. */
export function resetSettingsSeen() {
  seen = [];
  visit = { place: "", ids: [] };
  version++;
  try { localStorage.removeItem(KEY); } catch { /* нет хранилища */ }
}

const subscribe = (f: () => void) => { window.addEventListener(EVENT, f); return () => window.removeEventListener(EVENT, f); };

/** Непросмотренные метки; перерисовка при каждом просмотре. */
export function useUnseenSettings(): NewSetting[] {
  useSyncExternalStore(subscribe, () => version);
  return NEW_SETTINGS.filter((n) => !seen.includes(n.id));
}

/** Показывать ли пузырёк у самого параметра: ещё не видели или впервые видят прямо сейчас. */
export function useSettingIsNew(id: NewSettingId | undefined): boolean {
  useSyncExternalStore(subscribe, () => version);
  return !!id && (!seen.includes(id) || visit.ids.includes(id));
}

export const sectionIsNew = (list: NewSetting[], section: string) => list.some((n) => n.section === section);
export const subIsNew = (list: NewSetting[], section: string, sub: string) => list.some((n) => n.section === section && n.sub === sub);
