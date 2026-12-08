// Шапка окна: кнопки, которые показывают и скрывают левую и правую панели.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getState, patchDevice, setState } from "../state/store";
import { TitleBar } from "./TitleBar";

beforeEach(() => { setState({ phase: "ready", section: "all", record: null, navPeek: false }); });
afterEach(async () => { cleanup(); setState({ record: null, section: "home" }); await patchDevice({ navOpen: true, inspectorShown: true }); });

describe("кнопки панелей в шапке", () => {
  it("левая кнопка скрывает и показывает панель разделов", async () => {
    await patchDevice({ navOpen: true });
    render(<TitleBar />);
    fireEvent.click(screen.getByRole("button", { name: "Скрыть левую панель" }));
    await waitFor(() => expect(getState().device.navOpen).toBe(false));
    fireEvent.click(await screen.findByRole("button", { name: "Показать левую панель" }));
    await waitFor(() => expect(getState().device.navOpen).toBe(true));
  });

  it("в списке лидов правая кнопка включает и выключает панель сведений", async () => {
    await patchDevice({ inspectorShown: true });
    render(<TitleBar />);
    const btn = screen.getByRole("button", { name: "Скрыть правую панель" });
    expect(btn).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(btn);
    await waitFor(() => expect(getState().device.inspectorShown).toBe(false));
    expect(await screen.findByRole("button", { name: "Показать правую панель" })).toHaveAttribute("aria-pressed", "false");
  });

  it("в CRM правая кнопка закрывает открытую карточку, без карточки недоступна", async () => {
    setState({ section: "today", record: { table: "tasks", id: "t1" } });
    render(<TitleBar />);
    fireEvent.click(screen.getByRole("button", { name: "Скрыть правую панель" }));
    await waitFor(() => expect(getState().record).toBeNull());
    expect(await screen.findByRole("button", { name: "Правая панель: откройте карточку" })).toBeDisabled();
  });

  it("на экране входа кнопок панелей нет", () => {
    setState({ phase: "auth" });
    render(<TitleBar />);
    expect(screen.queryByRole("button", { name: /левую панель/ })).toBeNull();
  });
});
