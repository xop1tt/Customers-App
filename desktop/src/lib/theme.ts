// Акцентные цвета (ADR-103): у иконок, кнопок, переключателей, выделения и ссылок свой цвет, по умолчанию — стандартный
// синий. Из одного значения получаются наведённое и мягкое состояния. Графики «Отчётов» акцентом не красятся.

export const DEFAULT_ACCENT = "#4c8dff";
export const ACCENTS = ["#4c8dff", "#7b6cf0", "#2fb5a0", "#4cae6e", "#e08a3c", "#e5645c", "#d65fa8"];

export const isHex = (v: string) => /^#[0-9a-fA-F]{6}$/.test(v);

function rgb(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}
const toHex = (c: [number, number, number]) => `#${c.map((x) => Math.round(Math.max(0, Math.min(255, x))).toString(16).padStart(2, "0")).join("")}`;
const mix = (a: [number, number, number], b: [number, number, number], t: number): [number, number, number] => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

export type ThemeChoice = "system" | "dark" | "light";
export type Theme = "dark" | "light";

/** Тема, которая применяется на самом деле: выбор пользователя или тема системы. */
export function resolveTheme(choice: string | null | undefined, systemDark: boolean): Theme {
  if (choice === "dark" || choice === "light") return choice;
  return systemDark ? "dark" : "light";
}

const channel = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
const luminance = (c: [number, number, number]) => 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);
/** Контраст двух цветов по WCAG 2.x (1…21). */
export function contrast(a: [number, number, number], b: [number, number, number]): number {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const LIGHT_SIDE = rgb("#ebedf1"); // самая тёмная поверхность светлой темы, на которой бывают ссылки и фокус
const DARK_TEXT = "#14151a";

/** Элемент интерфейса со своим акцентным цветом. `icons` хранится в `DevicePrefs.accent`, остальные — в `accentParts`. */
export type AccentPart = "icons" | "buttons" | "controls" | "selection" | "links";
export const ACCENT_PARTS: Array<{ key: AccentPart; title: string; hint: string }> = [
  { key: "icons", title: "Иконки", hint: "Значки панели модулей, разделов и подсказок." },
  { key: "buttons", title: "Кнопки", hint: "Главная кнопка окна: «Сохранить», «Создать» и подобные." },
  { key: "controls", title: "Переключатели и флажки", hint: "Включённые переключатели, флажки, вкладки и рамка поля ввода." },
  { key: "selection", title: "Выделение", hint: "Выбранная строка, карточка, сегодняшний день, упоминания." },
  { key: "links", title: "Ссылки", hint: "Ссылки в тексте и кнопки-ссылки." },
];
/** Префиксы CSS-переменных элементов: `--accent-icon`, `--accent-icon-hover`, `--accent-icon-soft`, `--on-accent-icon`. */
const VAR: Record<AccentPart, string> = { icons: "icon", buttons: "btn", controls: "ctl", selection: "sel", links: "link" };

/** Свой цвет элемента или null — стандартный. */
export function partColor(part: AccentPart, accent: string | null | undefined, parts: Record<string, string> | null | undefined): string | null {
  const v = part === "icons" ? accent : parts?.[part];
  return v && isHex(v) ? v : null;
}

function shades(accent: string | null | undefined, dark: boolean) {
  let c = rgb(accent && isHex(accent) ? accent : DEFAULT_ACCENT);
  // Светлая тема: акцент служит цветом ссылок и кольца фокуса, поэтому темнеет до 4.5 : 1 к поверхности.
  if (!dark) for (let i = 0; i < 40 && contrast(c, LIGHT_SIDE) < 4.5; i++) c = mix(c, [0, 0, 0], 0.06);
  // Текст на акценте: белый или тёмный, что контрастнее (не менее 4.5 : 1 для штатных цветов).
  const on = contrast(c, [255, 255, 255]) >= contrast(c, rgb(DARK_TEXT)) ? "#ffffff" : DARK_TEXT;
  return {
    base: toHex(c),
    // В тёмной теме наведение светлее, в светлой темнее.
    hover: toHex(dark ? mix(c, [255, 255, 255], 0.18) : mix(c, [0, 0, 0], 0.14)),
    soft: toHex(mix(rgb(dark ? "#1c1c1d" : "#f5f6f8"), c, dark ? 0.24 : 0.18)),
    on,
  };
}

/**
 * CSS-переменные акцентов. `--accent` — стандартный цвет для мелочей (индикатор загрузки, места вставки, фокус);
 * элементы из `ACCENT_PARTS` получают свои переменные. `accent` — цвет иконок (старое поле настроек).
 */
export function accentVars(accent: string | null | undefined, theme: Theme = "dark", parts?: Record<string, string> | null): Record<string, string> {
  const dark = theme === "dark";
  const std = shades(null, dark);
  const vars: Record<string, string> = { "--accent": std.base, "--accent-hover": std.hover, "--accent-soft": std.soft, "--text-on-accent": std.on };
  for (const { key } of ACCENT_PARTS) {
    const sh = shades(partColor(key, accent, parts), dark);
    const v = VAR[key];
    vars[`--accent-${v}`] = sh.base;
    vars[`--accent-${v}-hover`] = sh.hover;
    vars[`--accent-${v}-soft`] = sh.soft;
    vars[`--on-accent-${v}`] = sh.on;
  }
  return vars;
}

export function applyAccent(accent: string | null | undefined, theme: Theme = "dark", parts?: Record<string, string> | null) {
  const vars = accentVars(accent, theme, parts);
  for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(k, v);
}

/** Размеры шрифтов (как `FONT_SCALES` в `prefs.rs`). */
export const FONT_SCALES = [0.9, 1, 1.1, 1.2, 1.3];
const FONT_BASE: Record<string, number> = { xs: 11, sm: 12, md: 13, lg: 15, xl: 20, xxl: 26 };
/** Переменные размеров шрифта `--fs-*` для множителя `scale` (стандарт — 1). */
export function fontVars(scale: number | null | undefined): Record<string, string> {
  const k = typeof scale === "number" && Number.isFinite(scale) ? Math.min(Math.max(scale, 0.85), 1.3) : 1;
  return Object.fromEntries(Object.entries(FONT_BASE).map(([n, px]) => [`--fs-${n}`, `${Math.round(px * k * 2) / 2}px`]));
}
export function applyFontScale(scale: number | null | undefined) {
  for (const [k, v] of Object.entries(fontVars(scale))) document.documentElement.style.setProperty(k, v);
  document.documentElement.style.setProperty("--font-k", String(scale ?? 1));
}

/** Ставит тему на <html>: атрибут для стилей и `color-scheme` для встроенных элементов (полосы прокрутки, поля). */
export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

/** Тема системы сейчас: тёмная ли. */
export const systemIsDark = (): boolean => typeof window === "undefined" || !window.matchMedia || window.matchMedia("(prefers-color-scheme: dark)").matches;
