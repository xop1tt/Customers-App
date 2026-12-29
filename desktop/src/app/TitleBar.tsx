// Собственный заголовок окна (окно без системной рамки): название не выводится, глобальный поиск
// чуть левее середины, справа от него «Найти лиды» и кнопки окна Windows. Ещё в заголовке кнопки, которые
// показывают и скрывают левую (разделы) и правую (карточка) панели. Пустое место перетаскивает окно.

import { useEffect, useState } from "react";
import { isTauri, isWeb } from "../api/backend";
import { isLeadList } from "../lib/leads";
import { getState, patchDevice, setState, useStore } from "../state/store";
import { startSearch, stopSearch } from "../state/actions";
import { t } from "../lib/i18n";
import { moduleOf } from "../lib/modules";
import { Button, IconButton, Spinner } from "../ui/kit";
import { GlobalSearch } from "./GlobalSearch";

type Win = { minimize(): Promise<void>; toggleMaximize(): Promise<void>; close(): Promise<void>; isMaximized(): Promise<boolean>; onResized(f: () => void): Promise<() => void> };
let cached: Promise<Win | null> | null = null;
/** Окно Tauri; вне Tauri (браузер, тесты) его нет, кнопки ничего не делают. */
const appWindow = (): Promise<Win | null> => {
  if (!isTauri) return Promise.resolve(null);
  cached ??= import("@tauri-apps/api/window").then((m) => m.getCurrentWindow() as unknown as Win).catch(() => null);
  return cached;
};
const run = (f: (w: Win) => Promise<unknown>) => () => { void appWindow().then((w) => (w ? f(w) : undefined)); };

export function TitleBar() {
  const ready = useStore((s) => s.phase === "ready");
  return (
    <div className="titlebar win" data-tauri-drag-region role="banner">
      <div className="titlebar-side" data-tauri-drag-region>{ready && <LeftToggle />}</div>
      <div className="titlebar-center">{ready && <GlobalSearch />}</div>
      <div className="titlebar-side end" data-tauri-drag-region>
        {ready && <SearchButton />}
        <span className="grow" data-tauri-drag-region />
        {ready && <RightToggle />}
        {!isWeb && <WinControls />}
      </div>
    </div>
  );
}

/** «Найти лиды» — только в модуле «Поиск»; в CRM кнопки нет. */
function SearchButton() {
  const section = useStore((s) => s.section);
  const search = useStore((s) => s.search);
  if (moduleOf(section) !== "search") return null;
  if (!search.running) return <Button variant="primary" icon="search" onClick={() => void startSearch()} className="search-btn">Найти лиды</Button>;
  return (
    <Button onClick={() => void stopSearch()} icon="stop" className="search-btn" title={t("Остановить поиск")}>
      <span className="btn-inline"><span className="ellipsis search-progress">{search.progress ?? "Идёт поиск…"}</span><Spinner size={14} /></span>
    </Button>
  );
}

/** Разделы, где справа открывается карточка записи CRM (а не сведения о лиде). */
const CRM_SECTIONS = new Set(["collection", "today", "calendar", "deals", "reports", "trash", "journal"]);
/** Окно уже этой ширины: левая панель выезжает поверх (см. `App.tsx`). */
const NARROW = 900;

function LeftToggle() {
  const open = useStore((s) => s.device.navOpen);
  const peek = useStore((s) => s.navPeek);
  const toggle = () => {
    if (window.innerWidth < NARROW) setState({ navPeek: !getState().navPeek });
    else void patchDevice({ navOpen: !getState().device.navOpen });
  };
  const shown = typeof window !== "undefined" && window.innerWidth < NARROW ? peek : open;
  return <IconButton icon="sidebar" className="titlebar-toggle" tip={shown ? "Скрыть левую панель" : "Показать левую панель"} aria-pressed={shown} onClick={toggle} />;
}

function RightToggle() {
  const section = useStore((s) => s.section);
  const shownLead = useStore((s) => s.device.inspectorShown);
  const record = useStore((s) => s.record);
  const lead = isLeadList(section);
  const crm = CRM_SECTIONS.has(section);
  // В списке лидов панель сведений включается и выключается; в CRM справа только открытая карточка — её можно закрыть.
  const shown = lead ? shownLead : crm && !!record;
  const usable = lead || (crm && !!record);
  const toggle = () => {
    if (lead) void patchDevice({ inspectorShown: !getState().device.inspectorShown });
    else if (record) setState({ record: null });
  };
  const tip = !usable ? "Правая панель: откройте карточку" : shown ? "Скрыть правую панель" : "Показать правую панель";
  return <IconButton icon="panelRight" className="titlebar-toggle" tip={tip} aria-pressed={shown} disabled={!usable} onClick={toggle} />;
}

function WinControls() {
  const [max, setMax] = useState(false);
  useEffect(() => {
    let off: (() => void) | undefined;
    const sync = () => { void appWindow().then((w) => w?.isMaximized().then(setMax)); };
    sync();
    void appWindow().then((w) => w?.onResized(sync).then((f) => { off = f; }));
    return () => off?.();
  }, []);
  const ico = (d: string) => <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="0.9" aria-hidden="true"><path d={d} /></svg>;
  return (
    <div className="titlebar-win" role="group" aria-label="Окно">
      <button type="button" aria-label="Свернуть окно" onClick={run((w) => w.minimize())}>{ico("M0 5h10")}</button>
      <button type="button" aria-label={max ? "Восстановить окно" : "Развернуть окно"} onClick={run((w) => w.toggleMaximize())}>{max ? ico("M2 0h8v8M0 2h8v8H0z") : ico("M.5.5h9v9h-9z")}</button>
      <button type="button" className="close" aria-label="Закрыть окно" onClick={run((w) => w.close())}>{ico("M0 0l10 10M10 0L0 10")}</button>
    </div>
  );
}
