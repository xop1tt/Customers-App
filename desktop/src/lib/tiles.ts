// Плитки экранов «Главная» и «Сегодня»: размер и какие показывать. Настройки — «Оформление → Главная» и «Оформление → Сегодня».
// Хранятся на этом устройстве (localStorage), как настройки глобального поиска.

import { useSyncExternalStore } from "react";

export type TileScreen = "home" | "today";
export type TileSize = "small" | "medium" | "large";
export interface TilePrefs { size: TileSize; hidden: string[] }

/** Плитки по экранам в том порядке, в каком они стоят. Код хранится в настройках, поэтому не меняется. */
export const TILES: Record<TileScreen, { id: string; title: string }[]> = {
  home: [
    { id: "new", title: "Новые" },
    { id: "all", title: "Все лиды" },
    { id: "favorites", title: "Избранное" },
    { id: "lastSearch", title: "Последний поиск" },
    { id: "best", title: "Лучшие новые лиды" },
    { id: "chart", title: "Новые за 14 дней" },
    { id: "sources", title: "Источники" },
    { id: "errors", title: "Недавние ошибки" },
  ],
  today: [
    { id: "overdue", title: "Просрочено" },
    { id: "stale", title: "Сделки без движения" },
    { id: "today", title: "На сегодня" },
    { id: "leads", title: "Новые лиды из поиска" },
  ],
};
export const TILE_SIZES: { value: TileSize; label: string }[] = [
  { value: "small", label: "Малый" },
  { value: "medium", label: "Средний" },
  { value: "large", label: "Крупный" },
];

type All = Record<TileScreen, TilePrefs>;
const KEY = "customers.tiles";
const EVENT = "customers:tiles";
const defaults = (): All => ({ home: { size: "medium", hidden: [] }, today: { size: "medium", hidden: [] } });

/** Неизвестный размер — средний, неизвестные плитки отбрасываются. */
function clean(screen: TileScreen, p: Partial<TilePrefs> | undefined): TilePrefs {
  const hidden = Array.isArray(p?.hidden) ? p.hidden : [];
  return { size: TILE_SIZES.find((s) => s.value === p?.size)?.value ?? "medium", hidden: TILES[screen].map((t) => t.id).filter((id) => hidden.includes(id)) };
}

export function loadTiles(): All {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);
    const v = raw ? (JSON.parse(raw) as Partial<All> | null) : null;
    return { home: clean("home", v?.home), today: clean("today", v?.today) };
  } catch {
    return defaults();
  }
}

let cache = loadTiles();

function store(next: All) {
  cache = next;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(EVENT));
}

export function saveTiles(screen: TileScreen, patch: Partial<TilePrefs>) {
  const next = { ...cache, [screen]: clean(screen, { ...cache[screen], ...patch }) };
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* без хранилища настройка живёт до закрытия окна */ }
  store(next);
}

export function toggleTile(screen: TileScreen, id: string, show: boolean) {
  const hidden = cache[screen].hidden.filter((x) => x !== id);
  saveTiles(screen, { hidden: show ? hidden : [...hidden, id] });
}

/** Для тестов: вернуть настройки по умолчанию. */
export function resetTiles() {
  try { localStorage.removeItem(KEY); } catch { /* нет хранилища */ }
  store(defaults());
}

const subscribe = (f: () => void) => { window.addEventListener(EVENT, f); return () => window.removeEventListener(EVENT, f); };

export function useTiles(screen: TileScreen): TilePrefs {
  return useSyncExternalStore(subscribe, () => cache[screen]);
}
