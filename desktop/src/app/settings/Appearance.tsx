import { useState } from "react";
import { SeeAlso } from "./SeeAlso";
import { ACCENTS, ACCENT_PARTS, DEFAULT_ACCENT, FONT_SCALES, isHex, partColor, type AccentPart } from "../../lib/theme";
import { clampThreshold, explanation } from "../../lib/powerPolicy";
import { Button, Group, Notice, NumberInput, Select, SettingRow, Switch, TextInput } from "../../ui/kit";
import { getState, patchDevice, setState, useStore } from "../../state/store";
import { intervalTitle } from "../../lib/format";
import type { LanguageChoice } from "../../lib/i18n";
import { LOCALES, type Language } from "../../lib/locales";
import { moduleOf } from "../../lib/modules";
import { saveTiles, TILE_SIZES, TILES, toggleTile, useTiles, type TileScreen } from "../../lib/tiles";
import { GLOBAL_SEARCH_LIMITS, saveGlobalSearch, useGlobalSearchPrefs } from "../../lib/globalSearch";

const SCALES = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2].map((v) => ({ value: v, label: `${Math.round(v * 100)}%` }));

const FONT_LABELS: Record<number, string> = { 0.9: "Мелкий", 1: "Стандартный", 1.1: "Крупнее", 1.2: "Крупный", 1.3: "Очень крупный" };
const FONTS = FONT_SCALES.map((v) => ({ value: v, label: `${FONT_LABELS[v] ?? ""} (${Math.round(v * 100)}%)` }));

const THEMES: Array<{ value: "system" | "dark" | "light"; label: string }> = [
  { value: "system", label: "Как в системе" },
  { value: "dark", label: "Тёмная" },
  { value: "light", label: "Светлая" },
];
// Названия языков не переводятся: их узнают на любом языке.
const LANGUAGES: Array<{ value: LanguageChoice; label: string }> = [
  { value: "system", label: "Как в системе" },
  ...(Object.keys(LOCALES) as Language[]).map((l) => ({ value: l, label: LOCALES[l].name })),
];

export function Appearance() {
  const d = useStore((s) => s.device);
  const custom = ACCENT_PARTS.some((p) => partColor(p.key, d.accent, d.accentParts));
  return (
    <>
      <Group title="Оформление" sub="look">
        <SettingRow title="Тема оформления" hint="«Как в системе» следует за светлой или тёмной темой Windows.">
          <Select width={170} value={d.theme} options={THEMES} onChange={(v) => void patchDevice({ theme: v })} label="Тема оформления" />
        </SettingRow>
        <SettingRow title="Язык интерфейса" isNew="2026-12-languages" hint="Для «Как в системе» берётся язык системы. Если его нет в списке, интерфейс будет на английском.">
          <Select width={210} value={d.language} options={LANGUAGES} onChange={(v) => void patchDevice({ language: v })} label="Язык интерфейса" />
        </SettingRow>
        <SettingRow title="Масштаб интерфейса" hint="Также меняется сочетаниями Ctrl + и Ctrl −, сброс: Ctrl 0.">
          <Select width={110} value={SCALES.find((s) => Math.abs(s.value - d.uiScale) < 0.01)?.value ?? 1} options={SCALES} onChange={(v) => void patchDevice({ uiScale: v })} label="Масштаб" />
        </SettingRow>
        <SettingRow title="Размер шрифтов" hint="Только текст: значки, отступы и панели остаются прежними.">
          <Select width={200} value={FONTS.find((f) => Math.abs(f.value - (d.fontScale ?? 1)) < 0.01)?.value ?? 1} options={FONTS} onChange={(v) => void patchDevice({ fontScale: v })} label="Размер шрифтов" />
        </SettingRow>
        <SettingRow title="Анимации" hint="Плавные переходы и появление окон."><Switch checked={d.animations} onChange={(v) => void patchDevice({ animations: v })} /></SettingRow>
        <SettingRow title="Акцентный цвет" hint="Задаётся каждому элементу ниже отдельно. Графики в «Отчётах» сохраняют свои цвета.">
          <Button disabled={!custom} onClick={() => void patchDevice({ accent: null, accentParts: {} })}>Стандартные цвета</Button>
        </SettingRow>
        {ACCENT_PARTS.map((p) => <AccentRow key={p.key} part={p.key} title={p.title} hint={p.hint} />)}
      <SeeAlso items={[{ section: "system", sub: "power", label: "Система — экономия энергии (анимации)" }]} />
      </Group>

      <Group title="Боковая панель" sub="sidebar">
        <SettingRow title="Числа у разделов"><Switch checked={d.sidebarCounts} onChange={(v) => void patchDevice({ sidebarCounts: v })} /></SettingRow>
        <SettingRow title="Список источников"><Switch checked={d.sidebarSources} onChange={(v) => void patchDevice({ sidebarSources: v })} /></SettingRow>
        <SettingRow title="Порядок и видимость разделов"><Button onClick={() => { const m = moduleOf(getState().section); setState({ settings: null, customizeNav: true, ...(m === "search" || m === "crm" ? {} : { section: "home" as const }) }); }}>Настроить панель</Button></SettingRow>
      <SeeAlso items={[{ section: "system", sub: "gsearch", label: "Система — поиск в шапке" }]} />
      </Group>
      <TilesGroup screen="home" title="Главная" />
      <TilesGroup screen="today" title="Сегодня" />
    </>
  );
}

/** Размер плиток экрана и какие из них показывать. Хранится на этом устройстве. */
function TilesGroup({ screen, title }: { screen: TileScreen; title: string }) {
  const p = useTiles(screen);
  return (
    <Group title={title} sub={screen} note="Скрытая плитка только не показывается: данные остаются на месте.">
      <SettingRow title="Размер плиток" isNew="2026-12-tiles">
        <Select width={150} value={p.size} options={TILE_SIZES} onChange={(size) => saveTiles(screen, { size })} label="Размер плиток" />
      </SettingRow>
      {TILES[screen].map((x) => (
        <SettingRow key={x.id} title={x.title}><Switch checked={!p.hidden.includes(x.id)} onChange={(v) => toggleTile(screen, x.id, v)} /></SettingRow>
      ))}
    </Group>
  );
}

/** Строка выбора цвета одного элемента: готовые цвета и поле для своего (#RRGGBB). */
function AccentRow({ part, title, hint }: { part: AccentPart; title: string; hint: string }) {
  const d = useStore((s) => s.device);
  const own = partColor(part, d.accent, d.accentParts);
  const [hex, setHex] = useState(own ?? "");
  const current = (own ?? DEFAULT_ACCENT).toLowerCase();
  const save = (c: string | null) => {
    if (part === "icons") { void patchDevice({ accent: c }); return; }
    const next = { ...getState().device.accentParts };
    if (c) next[part] = c; else delete next[part];
    void patchDevice({ accentParts: next });
  };
  return (
    <SettingRow title={title} hint={hint}>
      <div className="swatches" role="radiogroup" aria-label={`Цвет: ${title}`}>
        {ACCENTS.map((c) => (
          <button key={c} type="button" role="radio" aria-checked={current === c} className={`swatch${current === c ? " on" : ""}`} style={{ background: c }} aria-label={c === DEFAULT_ACCENT ? `${c} (стандартный)` : c} onClick={() => { const v = c === DEFAULT_ACCENT ? null : c; setHex(v ?? ""); save(v); }} />
        ))}
      </div>
      <TextInput value={hex} onChange={(v) => { setHex(v); if (isHex(v)) save(v); else if (v === "") save(null); }} placeholder={DEFAULT_ACCENT} invalid={hex !== "" && !isHex(hex)} wrapClass="hex-input" aria-label={`Свой цвет: ${title}`} />
    </SettingRow>
  );
}

// Подписи к вариантам ядра (`prefs::ENERGY_UPDATE_HOURS`).
const ENERGY_UPDATES = [0, 24, 72, 168, 336].map((h) => ({ value: h, label: h ? intervalTitle(h) : "Как обычно" }));

export function SystemSection() {
  const d = useStore((s) => s.device);
  const light = useStore((s) => s.lightMode);
  const saving = useStore((s) => s.energySaving);
  return (
    <>
      <Group title="Запуск и фон" sub="startup">
        <SettingRow title="Запускать при входе в систему"><Switch checked={d.launchAtLogin} onChange={(v) => void patchDevice({ launchAtLogin: v })} /></SettingRow>
        <SettingRow title="Запускать свёрнутым" hint="Окно не показывается при запуске, приложение работает в фоне и в значке в трее."><Switch checked={d.startMinimized} onChange={(v) => void patchDevice({ startMinimized: v })} /></SettingRow>
        <SettingRow title="Закрытие окна сворачивает в трей" hint="Автопоиск и синхронизация продолжают работать. Выйти полностью можно из меню значка."><Switch checked={d.closeToTray} onChange={(v) => void patchDevice({ closeToTray: v })} /></SettingRow>
      <SeeAlso items={[{ section: "notifications", label: "Уведомления" }, { section: "updates", sub: "version", label: "Обновления" }]} />
      </Group>
      <TrayGroup />
      <Group title="Экономия энергии" sub="power" note="При экономии энергии поиск не мешает компьютеру уснуть. Запущенный вручную поиск может прерваться.">
        <SettingRow title="Облегчённый режим автоматически" hint="Отключает анимации, когда включено энергосбережение или заряд батареи низкий.">
          <Switch checked={d.lightModeAuto} onChange={(v) => void patchDevice({ lightModeAuto: v })} />
        </SettingRow>
        <SettingRow title="Порог заряда" hint="Ниже этого заряда без зарядки начинается экономия энергии. Режим энергосбережения Windows включает её при любом заряде.">
          <NumberInput value={clampThreshold(d.lightModeThreshold)} min={5} max={50} step={5} suffix="%" width={130} onChange={(v) => void patchDevice({ lightModeThreshold: v })} />
        </SettingRow>
        <SettingRow title="Искать лиды при экономии энергии" isNew="2026-12-energy" hint="Если выключено, автопоиск ждёт, пока экономия энергии закончится, в том числе для источников со своей частотой. Кнопка «Найти лиды» работает всегда.">
          <Switch label="Искать лиды при экономии энергии" checked={d.energySearch} onChange={(v) => void patchDevice({ energySearch: v })} />
        </SettingRow>
        <SettingRow title="Проверять обновления при экономии энергии" isNew="2026-12-energy" hint="Реже, чем обычно, в том числе при запуске. Чаще обычного программа не проверяет.">
          <Select width={170} disabled={!d.checkUpdates} value={d.energyUpdateHours} options={ENERGY_UPDATES} onChange={(v) => void patchDevice({ energyUpdateHours: v })} label="Проверять обновления при экономии энергии" />
        </SettingRow>
        {light && <Notice tone="info">{explanation(light)}</Notice>}
        {saving && !d.energySearch && <Notice tone="info">Идёт экономия энергии: автопоиск приостановлен.</Notice>}
      <SeeAlso items={[{ section: "appearance", sub: "look", label: "Оформление — анимации" }, { section: "search", label: "Автопоиск" }, { section: "updates", sub: "version", label: "Обновления" }]} />
      </Group>
      <GlobalSearchGroup />

    </>
  );
}

// Коды — `tray_text::OPTIONAL` в ядре.
const TRAY_ROWS: { id: string; title: string; hint?: string }[] = [
  { id: "open", title: "Открыть Customers", hint: "Окно также открывает щелчок по значку." },
  { id: "search", title: "Найти лидов сейчас", hint: "Пока идёт поиск, на этом месте «Остановить поиск»." },
  { id: "new", title: "Показать новые лиды" },
  { id: "sync", title: "Синхронизировать", hint: "Пункт появляется после входа в учётную запись." },
];

/** Какие пункты показывать в меню значка в трее. */
function TrayGroup() {
  const hidden = useStore((s) => s.device.trayHidden);
  const toggle = (id: string, show: boolean) => {
    const rest = getState().device.trayHidden.filter((x) => x !== id);
    void patchDevice({ trayHidden: show ? rest : [...rest, id] });
  };
  return (
    <Group title="Меню значка в трее" sub="tray" isNew="2026-12-tray" note="«Проверить обновления», «Настройки…» и «Выйти» есть в меню всегда.">
      {TRAY_ROWS.map((r) => (
        <SettingRow key={r.id} title={r.title} hint={r.hint}><Switch checked={!hidden.includes(r.id)} onChange={(v) => toggle(r.id, v)} /></SettingRow>
      ))}
    </Group>
  );
}

const GSEARCH_ROWS: { key: "leads" | "company" | "contact" | "deal" | "task" | "crm_lead" | "actions"; title: string; hint: string }[] = [
  { key: "leads", title: "Лиды", hint: "Найденные поиском клиентов." },
  { key: "company", title: "Компании", hint: "Записи CRM." },
  { key: "contact", title: "Контакты", hint: "Записи CRM." },
  { key: "deal", title: "Сделки", hint: "Записи CRM." },
  { key: "task", title: "Задачи", hint: "Записи CRM." },
  { key: "crm_lead", title: "Заявки", hint: "Записи CRM." },
  { key: "actions", title: "Действия", hint: "«Новая компания», «Перейти: Календарь» и подобные." },
];

/** Подраздел «Поиск»: что предлагает поле глобального поиска в шапке. Настройки хранятся на этом устройстве. */
function GlobalSearchGroup() {
  const p = useGlobalSearchPrefs();
  return (
    <Group title="Поиск" sub="gsearch" note="Поле поиска в шапке приложения: результаты появляются в выпадающем списке по мере ввода.">
      <SettingRow title="Поле поиска в шапке" isNew="2026-11-gsearch"><Switch checked={p.enabled} onChange={(v) => saveGlobalSearch({ enabled: v })} /></SettingRow>
      {p.enabled && (
        <>
          <SettingRow title="Результатов в группе" hint="Сколько записей показывать в каждой группе списка.">
            <Select value={String(p.limit)} width={110} onChange={(v) => saveGlobalSearch({ limit: Number(v) })} options={GLOBAL_SEARCH_LIMITS.map((n) => ({ value: String(n), label: String(n) }))} />
          </SettingRow>
          {GSEARCH_ROWS.map((r) => (
            <SettingRow key={r.key} title={r.title} hint={r.hint}><Switch checked={p[r.key]} onChange={(v) => saveGlobalSearch({ [r.key]: v })} /></SettingRow>
          ))}
        </>
      )}
    <SeeAlso items={[{ section: "search", label: "Автопоиск" }, { section: "exclusions", label: "Исключения из поиска" }]} />
      </Group>
  );
}
