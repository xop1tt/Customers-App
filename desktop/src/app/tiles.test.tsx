// «Главная» и «Сегодня»: размер и показ плиток; меню значка в трее.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "../api";
import { resetWsMock } from "../api/wsMock";
import { resetTiles, saveTiles, TILES } from "../lib/tiles";
import { getState, patchDevice, refreshSnapshot, setState } from "../state/store";
import { TodayPage } from "./crm/TodayPage";
import { HomePage } from "./pages/Home";
import { Settings } from "./settings/Settings";

beforeEach(async () => { resetWsMock(); setState({ ws: await api.wsState(), phase: "ready" }); await refreshSnapshot(); });
afterEach(async () => { cleanup(); resetTiles(); setState({ settings: null, settingsSub: null }); await patchDevice({ trayHidden: [] }); });

describe("плитки", () => {
  it("«Главная»: скрытой плитки нет, размер меняет сетку, без плиток есть подсказка", async () => {
    const { container } = render(<HomePage />);
    expect(screen.getByText("Лучшие новые лиды")).toBeInTheDocument();
    expect(container.querySelector(".home.tiles-medium")).not.toBeNull();
    saveTiles("home", { size: "large", hidden: ["best", "favorites"] });
    await waitFor(() => expect(container.querySelector(".home.tiles-large")).not.toBeNull());
    expect(screen.queryByText("Лучшие новые лиды")).toBeNull();
    expect(screen.queryByText("Избранное")).toBeNull();
    expect(screen.getByText("Недавние ошибки")).toBeInTheDocument();
    saveTiles("home", { hidden: TILES.home.map((t) => t.id) });
    fireEvent.click(await screen.findByRole("button", { name: "Настроить плитки" }));
    expect(getState()).toMatchObject({ settings: "appearance", settingsSub: "home" });
  });

  it("«Сегодня» настраивается отдельно в «Оформление → Сегодня»", async () => {
    render(<TodayPage />);
    expect(await screen.findByRole("region", { name: "Просрочено" })).toBeInTheDocument();
    setState({ settings: "appearance", settingsSub: "today" });
    render(<Settings />);
    const dialog = await screen.findByRole("dialog", { name: "Настройки" });
    fireEvent.click(within(dialog).getByRole("switch", { name: "Просрочено" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Просрочено" })).toBeNull());
    expect(screen.getByRole("region", { name: "На сегодня" })).toBeInTheDocument();
  });
});

describe("меню значка в трее", () => {
  it("пункты выключаются, а обновлений, настроек и выхода в списке нет", async () => {
    setState({ settings: "system", settingsSub: "tray" });
    render(<Settings />);
    const dialog = await screen.findByRole("dialog", { name: "Настройки" });
    expect(within(dialog).getAllByRole("switch").map((s) => s.getAttribute("aria-label"))).toEqual(["Открыть Customers", "Найти лидов сейчас", "Показать новые лиды", "Синхронизировать"]);
    fireEvent.click(within(dialog).getByRole("switch", { name: "Показать новые лиды" }));
    await waitFor(() => expect(getState().device.trayHidden).toEqual(["new"]));
    fireEvent.click(within(dialog).getByRole("switch", { name: "Показать новые лиды" }));
    await waitFor(() => expect(getState().device.trayHidden).toEqual([]));
  });
});
