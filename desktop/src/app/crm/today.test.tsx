// Экран «Сегодня»: руководитель выбирает сотрудника отдельно от «Мои»/«Все».
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api";
import { resetWsMock, setWsMockRole } from "../../api/wsMock";
import { setState } from "../../state/store";
import { TodayPage } from "./TodayPage";

vi.hoisted(() => { window.history.replaceState({}, "", "/?team"); });

const VERA = "00000000-0000-4000-8000-000000000003";
afterEach(cleanup);
beforeEach(() => resetWsMock());

const setup = async (role: "owner" | "employee") => {
  setWsMockRole(role);
  const ws = await api.wsState();
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  await api.wsSave("tasks", null, { title: "Задача Веры", status: "todo", due_at: yesterday, assignee_id: VERA });
  await api.wsSave("tasks", null, { title: "Моя задача", status: "todo", due_at: yesterday, assignee_id: ws.me });
  setState({ ws: await api.wsState() });
  render(<TodayPage />);
  return screen.findByRole("region", { name: /Просрочено/ });
};

describe("«Сегодня»: выбор сотрудника", () => {
  it("руководитель видит отдельную кнопку и день выбранного сотрудника; «Мои» возвращает свой день", async () => {
    const overdue = await setup("owner");
    expect(within(overdue).getByText("Моя задача")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Сотрудник" }));
    fireEvent.click(await screen.findByRole("option", { name: /Вера Ким/ }));
    const now = screen.getByRole("region", { name: /Просрочено/ });
    expect(within(now).getByText("Задача Веры")).toBeTruthy();
    expect(within(now).queryByText("Моя задача")).toBeNull();
    expect(screen.getByRole("tab", { name: "Мои" })).toHaveAttribute("aria-selected", "false");
    fireEvent.click(screen.getByRole("tab", { name: "Мои" }));
    expect(within(screen.getByRole("region", { name: /Просрочено/ })).getByText("Моя задача")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Сотрудник" })).toHaveTextContent("Сотрудник…");
  });

  it("рядовой сотрудник выбора сотрудника не видит", async () => {
    await setup("employee");
    expect(screen.queryByRole("button", { name: "Сотрудник" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Все" })).toBeTruthy();
  });
});
