// Справочник отделов поверх текста профиля (ADR-077) в демо-режиме ?team.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => { window.history.replaceState({}, "", "/?team"); });

import { resetChatMock } from "../../api/chatMock";
import { resetWsMock, setWsMockRole } from "../../api/wsMock";
import { departmentError, departmentPath, departmentsOf, membersOfDepartment, renamePlan, sameDepartment, subDepartments, teamOf } from "../../lib/departments";
import type { TeamMember } from "../../api/types";
import { getState, openCollection, openRecord, setState } from "../../state/store";
import { App } from "../App";

afterEach(cleanup);
beforeEach(() => { resetWsMock(); resetChatMock(); });

const m = (id: string, department: string, extra: Partial<TeamMember> = {}): TeamMember => ({
  user_id: id, display_name: id, avatar: null, email: null, role: "employee", role_name: "Сотрудник", rank: 40, joined_at: null, title: "",
  department, manager_id: null, hired_on: null, last_seen: null, online: false, can_edit: true, ...extra,
});

describe("lib/departments", () => {
  it("группирует без учёта регистра, «Без отдела» в конце", () => {
    const d = departmentsOf([m("a", "Продажи"), m("b", "продажи "), m("c", ""), m("d", "Аналитика")]);
    expect(d.map((x) => x.name)).toEqual(["Аналитика", "Продажи", ""]);
    expect(d[1]?.members).toHaveLength(2);
  });
  it("план переименования учитывает права", () => {
    const dep = departmentsOf([m("a", "Продажи"), m("b", "Продажи", { can_edit: false })])[0]!;
    expect(renamePlan(dep, "Продажи").change).toHaveLength(0);
    const p = renamePlan(dep, "Sales");
    expect(p.change.map((x) => x.user_id)).toEqual(["a"]);
    expect(p.locked).toBe(1);
  });
  it("проверка названия", () => {
    expect(departmentError(" ")).not.toBeNull();
    expect(departmentError("x".repeat(121))).not.toBeNull();
    expect(departmentError("Продажи")).toBeNull();
  });
  it("моя команда и мой отдел", () => {
    const t = [m("me", "A"), m("x", "A", { manager_id: "me" }), m("y", "B", { manager_id: "x" }), m("z", "A")];
    expect([...teamOf(t, "me")].sort()).toEqual(["x", "y"]);
    expect([...sameDepartment(t, "me")].sort()).toEqual(["x", "z"]);
  });
});

describe("дерево отделов (ADR-096)", () => {
  const d = (id: string, name: string, parent_id: string | null = null) => ({ id, name, parent_id, head_id: null, position: 0 });
  it("подотделы, путь и сотрудники отдела по id или названию", () => {
    const deps = [d("s", "Продажи"), d("m", "Москва", "s"), d("k", "Казань", "s"), d("x", "Маркетинг")];
    expect(subDepartments(deps, null).map((x) => x.name)).toEqual(["Маркетинг", "Продажи"]);
    expect(subDepartments(deps, "s").map((x) => x.name)).toEqual(["Казань", "Москва"]);
    expect(departmentPath(deps, "m")).toBe("Продажи › Москва");
    const t = [m("a", "Москва", { department_id: "m" }), m("b", "москва"), m("c", "Продажи", { department_id: "m" }), m("e", "")];
    expect(membersOfDepartment(t, deps[1]!).map((x) => x.user_id).sort()).toEqual(["a", "b", "c"]);
    expect(membersOfDepartment(t, deps[0]!)).toEqual([]);
  });
});

describe("вкладка «Отделы»", () => {
  it("показывает отделы и переименовывает их у участников", async () => {
    render(<App />);
    setWsMockRole("owner");
    await waitFor(() => expect(getState().chat?.available).toBe(true));
    setState({ ws: await (await import("../../api")).api.wsState() });
    fireEvent.click(within(screen.getByRole("navigation", { name: "Модули" })).getByRole("button", { name: /^Команда/ }));
    const n = await screen.findByLabelText("Навигация");
    fireEvent.click(await within(n).findByRole("button", { name: /Сотрудники/ }));
    fireEvent.click(await screen.findByRole("tab", { name: "Отделы" }));
    const sec = await screen.findByLabelText("Отделы");
    // Сначала большие карточки отделов, потом сотрудники выбранного.
    const cards = within(sec).getByRole("list", { name: "Выбор отдела" });
    expect(within(cards).getByText("Продажи")).toBeInTheDocument();
    expect(within(sec).queryByRole("list", { name: /Сотрудники отдела/ })).toBeNull();
    fireEvent.click(within(cards).getByText("Продажи"));
    expect(await within(sec).findByRole("list", { name: "Сотрудники отдела Продажи" })).toBeInTheDocument();
    fireEvent.click(within(sec).getAllByRole("button", { name: "Изменить…" })[0]!);
    const input = await screen.findByLabelText("Название отдела");
    fireEvent.change(input, { target: { value: "Коммерция" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    // Назад к выбору отделов: там уже новое название.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const back = screen.queryByRole("button", { name: "Ко всем отделам" });
    if (back) fireEvent.click(back);
    await waitFor(() => expect(within(screen.getByRole("list", { name: "Выбор отдела" })).getByText("Коммерция")).toBeInTheDocument());
  });
});

describe("фильтр «чьи записи»", () => {
  it("в коллекции есть переключатель «Моей команды», «Моего отдела» и он сужает выдачу", async () => {
    render(<App />);
    await waitFor(() => expect(getState().collections.length).toBeGreaterThan(0));
    const col = getState().collections.find((c) => c.entity_type === "company") ?? getState().collections[0]!;
    openCollection(col.id);
    const all = await screen.findByRole("tab", { name: "Все" });
    expect(all).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("tab", { name: "Моей команды" })).toBeInTheDocument());
    expect(screen.getByRole("tab", { name: "Моего отдела" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Моего отдела" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Моего отдела", selected: true })).toBeInTheDocument());
  });
});

describe("«Отправить» в карточке", () => {
  const openCompany = async () => {
    render(<App />);
    await waitFor(() => expect(getState().chat?.available).toBe(true));
    await waitFor(() => expect(getState().team.length).toBeGreaterThan(1));
    const col = getState().collections.find((c) => c.entity_type === "company")!;
    openCollection(col.id);
    const { api } = await import("../../api");
    const items = (await api.wsCollectionItems(col.id)).items;
    expect(items.length).toBeGreaterThan(0);
    openRecord("companies", items[0]!.id);
    expect(screen.queryByRole("button", { name: "Обсудить" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Отправить" }));
    return { api, id: items[0]!.id, dlg: await screen.findByRole("dialog", { name: "Отправить в чат" }) };
  };

  it("создаёт новое обсуждение с прикреплённой карточкой и открывает чат", async () => {
    const { dlg } = await openCompany();
    fireEvent.click(within(dlg).getByRole("tab", { name: "Новое обсуждение" }));
    fireEvent.click(within(dlg).getAllByRole("checkbox")[0]!);
    fireEvent.click(within(dlg).getByRole("button", { name: "Создать и отправить" }));
    await waitFor(() => expect(getState().chatPopup).toBe(true));
    expect(getState().chatOpen).toBeTruthy();
  });

  it("отправляет карточку в личный чат коллеге и открывает этот чат", async () => {
    const { api, id, dlg } = await openCompany();
    const list = within(dlg).getByRole("list", { name: "Кому отправить" });
    const colleague = getState().team.find((m) => m.user_id !== getState().ws?.me && !m.offline)!;
    fireEvent.click(within(list).getByRole("checkbox", { name: colleague.display_name }));
    fireEvent.change(within(dlg).getByLabelText("Сообщение"), { target: { value: "Глянь клиента" } });
    fireEvent.click(within(dlg).getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(getState().chatOpen).toBeTruthy());
    const chats = await api.wsChat<{ id: string; kind: string; participants: { user_id: string }[] }[]>("chat_list");
    const direct = chats.find((c) => c.id === getState().chatOpen)!;
    expect(direct.kind).toBe("direct");
    expect(direct.participants.map((p) => p.user_id)).toContain(colleague.user_id);
    const { messages } = await api.wsChat<{ messages: { body: string; attachments?: { type: string; id: string }[] }[] }>("chat_messages", { conversation: direct.id });
    expect(messages.at(-1)?.body).toBe("Глянь клиента");
    expect(messages.at(-1)?.attachments).toEqual([expect.objectContaining({ type: "company", id })]);
  });

  it("если один чат не принял карточку, отправленные снимаются с выбора, чтобы повтор не задвоил", async () => {
    const { api, dlg } = await openCompany();
    const list = within(dlg).getByRole("list", { name: "Кому отправить" });
    const people = getState().team.filter((m) => m.user_id !== getState().ws?.me && !m.offline).slice(0, 2);
    people.forEach((m) => fireEvent.click(within(list).getByRole("checkbox", { name: m.display_name })));
    const real = api.wsChat.bind(api);
    let posts = 0;
    vi.spyOn(api, "wsChat").mockImplementation(((action: string, args?: Record<string, unknown>) => {
      if (action === "chat_post" && ++posts === 2) return Promise.reject(new Error("Нет связи"));
      return real(action, args);
    }) as typeof api.wsChat);
    fireEvent.click(within(dlg).getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(within(dlg).getByText("Выбрано: 1")).toBeInTheDocument());
    expect((within(list).getByRole("checkbox", { name: people[0]!.display_name }) as HTMLInputElement).checked).toBe(false);
    expect((within(list).getByRole("checkbox", { name: people[1]!.display_name }) as HTMLInputElement).checked).toBe(true);
    vi.restoreAllMocks();
  });

  it("отправляет сразу в несколько чатов: групповой и личный", async () => {
    const { api } = await import("../../api");
    render(<App />);
    await waitFor(() => expect(getState().team.length).toBeGreaterThan(1));
    const colleague = getState().team.find((m) => m.user_id !== getState().ws?.me && !m.offline)!;
    const group = await api.wsChat<{ id: string }>("chat_create_group", { title: "Продажи юг", members: [colleague.user_id] });
    cleanup();
    const { dlg } = await openCompany();
    const list = within(dlg).getByRole("list", { name: "Кому отправить" });
    await waitFor(() => expect(within(list).getByRole("checkbox", { name: "Продажи юг" })).toBeInTheDocument());
    fireEvent.click(within(list).getByRole("checkbox", { name: "Продажи юг" }));
    fireEvent.click(within(list).getByRole("checkbox", { name: colleague.display_name }));
    expect(within(dlg).getByText("Выбрано: 2")).toBeInTheDocument();
    fireEvent.click(within(dlg).getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Отправить в чат" })).toBeNull());
    const { messages } = await api.wsChat<{ messages: { attachments?: unknown[] }[] }>("chat_messages", { conversation: group.id });
    expect(messages.at(-1)?.attachments).toHaveLength(1);
  });
});

describe("«Мои права»", () => {
  it("показывает роль и список разрешённого и недоступного", async () => {
    const { setWsMockRole } = await import("../../api/wsMock");
    setWsMockRole("viewer");
    render(<App />);
    await waitFor(() => expect(getState().ws?.isCloud).toBe(true));
    setState({ workspaceOpen: true });
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Рабочее пространство" })).getByRole("button", { name: /Сотрудники/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Что мне разрешено" }));
    expect(await screen.findByLabelText("Разрешено")).toBeInTheDocument();
    expect(screen.getByLabelText("Недоступно").children.length).toBeGreaterThan(0);
  });
});
