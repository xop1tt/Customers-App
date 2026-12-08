// Видимость записей роли (ADR-096) в редакторе ролей на демо-ядре облачной команды.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api";
import { resetWsMock, setWsMockRole, setWsMockScopeReadFails } from "../../api/wsMock";
import { setState } from "../../state/store";
import { RolesEditor } from "./Editors";

vi.hoisted(() => { window.history.replaceState({}, "", "/?team"); });

afterEach(cleanup);
beforeEach(() => resetWsMock());

describe("видимость записей роли", () => {
  it("владелец переключает «Сотрудника» на «Свой отдел»; свою роль и роль выше не изменить", async () => {
    setWsMockRole("owner");
    setState({ ws: await api.wsState() });
    render(<RolesEditor onClose={() => undefined} />);
    const emp = await screen.findByRole("button", { name: /Какие записи видит роль «Сотрудник»/ });
    expect(emp).toHaveTextContent("Только свои");
    fireEvent.click(emp);
    fireEvent.click(await screen.findByRole("option", { name: "Свой отдел и подотделы" }));
    await waitFor(() => expect(emp).toHaveTextContent("Свой отдел и подотделы"));
    expect((await api.wsRoles()).roles.find((r) => r.key === "employee")?.scope).toBe("department");
    expect(screen.getAllByText("видит все записи").length).toBe(1); // владелец видит всё всегда
  });

  it("умолчания по роли сохраняются, когда владелец открывает «Роли»: администратор — все, менеджер и наблюдатель — отдел, сотрудник — свои", async () => {
    setWsMockRole("owner");
    setState({ ws: await api.wsState() });
    expect((await api.wsRoles()).roles.every((r) => r.scope === null)).toBe(true);
    render(<RolesEditor onClose={() => undefined} />);
    await waitFor(async () => {
      const scopes = Object.fromEntries((await api.wsRoles()).roles.map((r) => [r.key, r.scope]));
      expect(scopes).toMatchObject({ admin: "all", manager: "department", employee: "own", viewer: "department" });
    });
    expect(await screen.findByRole("button", { name: /Какие записи видит роль «Менеджер»/ })).toHaveTextContent("Свой отдел и подотделы");
  });

  it("если видимость ролей прочитать не удалось, умолчания не записываются поверх сохранённой", async () => {
    setWsMockRole("owner");
    setState({ ws: await api.wsState() });
    await api.wsSetRoleScope("employee", "all");
    setWsMockScopeReadFails(true);
    const spy = vi.spyOn(api, "wsSetRoleScope");
    render(<RolesEditor onClose={() => undefined} />);
    await screen.findByRole("button", { name: /Какие записи видит роль «Сотрудник»/ });
    await new Promise((r) => setTimeout(r, 50));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    setWsMockScopeReadFails(false);
    expect((await api.wsRoles()).roles.find((r) => r.key === "employee")?.scope).toBe("all");
  });

  it("менеджер с правом на роли видимость не меняет и умолчания не сохраняет", async () => {
    setWsMockRole("manager");
    setState({ ws: await api.wsState() });
    await expect(api.wsSetRoleScope("viewer", "all")).rejects.toThrow(/владелец и администратор|Нет прав/);
    render(<RolesEditor onClose={() => undefined} />);
    expect(await screen.findByRole("button", { name: /Какие записи видит роль «Сотрудник»/ })).toBeDisabled();
    expect(screen.getByText("Какие записи видит роль, выбирают владелец и администратор.")).toBeTruthy();
    expect((await api.wsRoles()).roles.every((r) => r.scope === null)).toBe(true);
  });

  it("администратор не меняет видимость своей роли", async () => {
    setWsMockRole("admin");
    setState({ ws: await api.wsState() });
    await expect(api.wsSetRoleScope("admin", "own")).rejects.toThrow(/ниже вашей/);
    render(<RolesEditor onClose={() => undefined} />);
    expect(await screen.findByRole("button", { name: /Какие записи видит роль «Администратор»/ })).toBeDisabled();
  });
});
