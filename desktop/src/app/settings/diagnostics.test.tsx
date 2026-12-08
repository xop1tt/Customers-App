// Отправка отчётов разработчику в «Настройки → Диагностика» (ADR-105).
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boot, getState } from "../../state/store";
import { ReportsSection } from "./SystemSections";

afterEach(cleanup);
beforeEach(async () => { await boot(); });

describe("отправка диагностики разработчику", () => {
  it("переключает «Спрашивать после сбоя» и «Не отправлять»", async () => {
    render(<ReportsSection />);
    const ask = screen.getByRole("tab", { name: "Спрашивать после сбоя" });
    const off = screen.getByRole("tab", { name: "Не отправлять" });
    expect(ask.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(off);
    await waitFor(() => expect(getState().device.reportsOfferAfterCrash).toBe(false));
    expect(await screen.findByText(/Отчёты остаются на этом компьютере/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Спрашивать после сбоя" }));
    await waitFor(() => expect(getState().device.reportsOfferAfterCrash).toBe(true));
  });

  it("объясняет, что, куда и зачем отправляется", async () => {
    render(<ReportsSection />);
    fireEvent.click(screen.getByRole("button", { name: "Подробнее" }));
    for (const t of [/Данных клиентов и сделок/, /Issues\) на GitHub/, /при трёх одинаковых/]) expect(await screen.findByText(t)).toBeTruthy();
  });
});
