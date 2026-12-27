// Сотрудники, профили, чат и уведомления в демо-режиме облачного рабочего пространства (?team).
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => { window.history.replaceState({}, "", "/?team"); });

import { api } from "../../api";
import { resetChatMock } from "../../api/chatMock";
import { resetWsMock, setWsMockRole } from "../../api/wsMock";
import { DEFAULT_PREFS, isMuted, loadPrefs, savePrefs, shouldToast } from "../../lib/notifyPrefs";
import { getState, setState } from "../../state/store";
import { pollChat } from "../../state/team";
import { App } from "../App";

afterEach(cleanup);
beforeEach(() => { resetWsMock(); resetChatMock(); setState({ section: "home", record: null, chatPopup: false, bellOpen: false }); });

async function nav() {
  render(<App />);
  await screen.findByLabelText("Навигация");
  // Бейдж непрочитанного появляется после первого опроса.
  await waitFor(() => expect(getState().chat?.available).toBe(true));
  // Группа «Команда» — в модуле «Команда» рейки (C2).
  fireEvent.click(within(screen.getByRole("navigation", { name: "Модули" })).getByRole("button", { name: /^Команда/ }));
  await within(screen.getByLabelText("Навигация")).findByRole("button", { name: /Сотрудники/ });
  return screen.getByLabelText("Навигация");
}

describe("команда в левой панели", () => {
  it("«Чат» — кнопка рейки с числом непрочитанных; в группе «Команда» уведомления, группа сворачивается", async () => {
    const n = await nav();
    const rail = within(screen.getByRole("navigation", { name: "Модули" }));
    await waitFor(() => expect(rail.getByRole("button", { name: "Чат, новых: 3" })).toBeInTheDocument());
    expect(Array.from(n.querySelectorAll(".side-scroll .nav-item")).some((b) => /Сообщения|Чат/.test(b.textContent ?? ""))).toBe(false);
    // Уведомления — колокольчик у учётной записи с красным числом; в группе «Команда» их больше нет.
    const bell = within(n).getByRole("button", { name: "Уведомления, новых: 2" });
    expect(bell.parentElement?.querySelector(".red-badge")?.textContent).toBe("2");
    expect(within(n).queryByRole("button", { name: /Входящие/ })).toBeNull();
    fireEvent.click(within(n).getByRole("button", { name: "Команда" }));
    // В свёрнутой группе остаётся только открытый раздел («Сотрудники»).
    await waitFor(() => expect(getState().device.sidebarCollapsed).toContain("team"));
    expect(within(n).getByRole("button", { name: /Сотрудники/ })).toBeInTheDocument();
    fireEvent.click(within(n).getByRole("button", { name: "Команда" }));
    await waitFor(() => expect(getState().device.sidebarCollapsed).not.toContain("team"));
    expect(await within(n).findByRole("button", { name: /Сотрудники/ })).toBeInTheDocument();
  });
});

describe("структура организации", () => {
  it("вкладка в левой панели: вертикальное дерево, правый клик по карточке открывает меню, клик — профиль", async () => {
    const n = await nav();
    fireEvent.click(within(n).getByRole("button", { name: /Структура организации/ }));
    const tree = await screen.findByRole("tree");
    const items = within(tree).getAllByRole("treeitem").map((li) => li.querySelector(".org-name")?.textContent ?? "");
    // Борис — глава, под ним вы, под вами Вера и Глеб.
    expect(items.findIndex((t) => t.includes("Борис"))).toBeLessThan(items.findIndex((t) => t.includes("Вера")));
    expect(within(tree).getByText("подчинённых: 2")).toBeInTheDocument();
    fireEvent.contextMenu(within(tree).getByText("Вера Ким"));
    expect((await screen.findAllByRole("menuitem")).map((i) => i.textContent)).toEqual(["Открыть профиль", "Открыть чат", "Скопировать имя", "Скопировать почту"]);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(within(tree).getByText("Вера Ким"));
    expect(await screen.findByRole("heading", { name: "Вера Ким" })).toBeInTheDocument();
  });

  it("правый клик по карточке сотрудника в «Сотрудниках» открывает меню", async () => {
    const n = await nav();
    fireEvent.click(within(n).getByRole("button", { name: /Сотрудники/ }));
    const list = await screen.findByRole("list", { name: "Сотрудники" });
    fireEvent.contextMenu(within(list).getByText("Вера Ким"));
    expect((await screen.findAllByRole("menuitem")).map((i) => i.textContent)).toContain("Скопировать имя");
    expect(getState().section).toBe("people");
  });

  it("возле каждого сотрудника, кроме вас, кнопка «Открыть чат»: открывает личный чат", async () => {
    const n = await nav();
    fireEvent.click(within(n).getByRole("button", { name: /Сотрудники/ }));
    const list = await screen.findByRole("list", { name: "Сотрудники" });
    expect(within(list).queryByRole("button", { name: /Открыть чат: Алексей/ })).toBeNull();
    fireEvent.click(within(list).getByRole("button", { name: "Открыть чат: Борис Петров" }));
    await waitFor(() => expect(getState().chatPopup).toBe(true));
    expect(getState().chatOpen).toBeTruthy();
  });
});

describe("сотрудники и профили", () => {
  it("список и профиль коллеги с кнопкой «Отправить сообщение»", async () => {
    const n = await nav();
    fireEvent.click(within(n).getByRole("button", { name: /Сотрудники/ }));
    const list = await screen.findByRole("list", { name: "Сотрудники" });
    expect(within(list).getByText("Борис Петров")).toBeInTheDocument();
    expect(within(list).getAllByLabelText("В сети").length).toBeGreaterThan(0);
    fireEvent.click(within(list).getByText("Вера Ким"));
    expect(await screen.findByRole("heading", { name: "Вера Ким" })).toBeInTheDocument();
    expect(screen.getByText("Менеджер по продажам · Продажи")).toBeInTheDocument();
    expect(screen.getByText("vera@example.com")).toBeInTheDocument();
    expect(screen.getByText(/с 1 февраля 2023/)).toBeInTheDocument();
    // Руководитель — ссылка на профиль.
    const facts = screen.getByText("Руководитель").closest(".profile-fact") as HTMLElement;
    expect(within(facts).getByRole("button", { name: /alex|Алексей/i })).toBeInTheDocument();

    // Кнопка «Назад» возвращает к списку сотрудников.
    fireEvent.click(screen.getByRole("button", { name: "Назад" }));
    await waitFor(() => expect(getState().section).toBe("people"));
    fireEvent.click(await screen.findByText("Вера Ким"));
    await screen.findByRole("heading", { name: "Вера Ким" });
    fireEvent.click(screen.getByRole("button", { name: "Отправить сообщение" }));
    await waitFor(() => expect(getState().chatPopup).toBe(true));
    // Личный чат открывается во всплывающем окне, профиль остаётся под ним.
    expect(await within(await screen.findByRole("dialog", { name: "Чат" })).findByRole("heading", { name: "Вера Ким" })).toBeInTheDocument();
  });

  it("руководитель меняет карточку подчинённого; круг руководителей не предлагается", async () => {
    const n = await nav();
    fireEvent.click(within(n).getByRole("button", { name: /Сотрудники/ }));
    fireEvent.click(await screen.findByText("Глеб Орлов"));
    fireEvent.click(await screen.findByRole("button", { name: "Изменить карточку" }));
    const dialog = await screen.findByRole("dialog", { name: /Карточка: Глеб Орлов/ });
    // Должность — выпадающий список справочника, а не текст (ADR-079); руководитель-менеджер (ранг 60) её не назначает.
    expect(within(dialog).getByRole("button", { name: "Должность" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Отдел" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("владелец назначает должность из списка, и ей выдаётся роль", async () => {
    setWsMockRole("owner");
    const n = await nav();
    fireEvent.click(within(n).getByRole("button", { name: /Сотрудники/ }));
    fireEvent.click(await screen.findByText("Глеб Орлов"));
    fireEvent.click(await screen.findByRole("button", { name: "Изменить карточку" }));
    const dialog = await screen.findByRole("dialog", { name: /Карточка: Глеб Орлов/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Должность" }));
    fireEvent.click(await screen.findByRole("option", { name: /^Менеджер\s*Работает/ }));
    expect(within(dialog).queryByPlaceholderText("Например, менеджер по продажам")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("Менеджер · Продажи")).toBeInTheDocument();
    expect(getState().ws?.members.find((m) => m.displayName === "Глеб Орлов")?.role).toBe("manager");
  });

  it("свой профиль открывается из меню и ведёт в настройки", async () => {
    await nav();
    fireEvent.click(screen.getByLabelText("Учётная запись"));
    fireEvent.click(await screen.findByText("Профиль", { selector: ".menu-item" }));
    expect(await screen.findByText("Руководитель группы · Продажи")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Отправить сообщение" })).toBeNull();
    expect(screen.getByRole("button", { name: "Изменить профиль" })).toBeInTheDocument();
  });
});

describe("сообщения", () => {
  it("лента, отправка с @упоминанием из подсказки, непрочитанное сбрасывается", async () => {
    await nav();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Модули" })).getByRole("button", { name: /^Чат/ }));
    const items = await screen.findByRole("complementary", { name: "Обсуждения" });
    fireEvent.click(await within(items).findByText("Отдел продаж"));
    expect(await screen.findByText(/подскажи, где шаблон договора/)).toBeInTheDocument();
    expect(screen.getByText(`@${getState().session?.displayName}`).className).toContain("mention");

    const box = screen.getByLabelText("Сообщение") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Шаблон в папке, @Ве", selectionStart: 19 } });
    box.setSelectionRange(19, 19);
    fireEvent.change(box, { target: { value: "Шаблон в папке, @Ве" } });
    const opt = await screen.findByRole("option", { name: /Вера Ким/ });
    fireEvent.mouseDown(opt);
    await waitFor(() => expect(box.value).toBe("Шаблон в папке, @Вера Ким "));
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByText("Вы")).toBeInTheDocument();
    await waitFor(() => expect(box.value).toBe(""));
    const mine = screen.getAllByText("@Вера Ким").at(-1)!;
    expect(mine.className).toContain("mention");
  });

  it("карточка CRM в сообщении: выбор, отправка без текста и переход к карточке", async () => {
    await nav();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Модули" })).getByRole("button", { name: /^Чат/ }));
    const items = await screen.findByRole("complementary", { name: "Обсуждения" });
    fireEvent.click(await within(items).findByText("Отдел продаж"));
    await screen.findByText(/подскажи, где шаблон договора/);
    fireEvent.click(screen.getByRole("button", { name: "Прикрепить вложение" }));
    const dlg = await screen.findByRole("dialog", { name: "Прикрепить вложение" });
    fireEvent.click(within(dlg).getByRole("button", { name: "Компании" }));
    const list = await within(dlg).findByRole("list", { name: "Карточки" });
    const first = within(list).getAllByRole("button")[0]!;
    const name = first.textContent!.replace("🏢", "").trim();
    fireEvent.click(first);
    const pending = await screen.findByLabelText("Вложения сообщения");
    expect(within(pending).getByText(name.split(/\s{2,}/)[0]!, { exact: false })).toBeInTheDocument();
    // Без текста: отправляется одна карточка.
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(screen.queryByLabelText("Вложения сообщения")).toBeNull());
    const sent = (await screen.findAllByRole("button", { name: /Компания/ })).at(-1)!;
    expect(sent.className).toContain("chat-card");
    fireEvent.click(sent);
    await waitFor(() => expect(getState().record?.table).toBe("companies"));
  });

  it("новое групповое обсуждение с участниками, участники добавляют коллег", async () => {
    await nav();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Модули" })).getByRole("button", { name: /^Чат/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Новое сообщение или обсуждение" }));
    fireEvent.click(await screen.findByText("Групповое обсуждение"));
    const dialog = await screen.findByRole("dialog", { name: "Новое обсуждение" });
    fireEvent.change(within(dialog).getByPlaceholderText(/Например, Сделка/), { target: { value: "Сделка «Зерно»" } });
    fireEvent.click(within(dialog).getByText("Вера Ким"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Создать" }));
    expect(await screen.findByRole("heading", { name: "Сделка «Зерно»" })).toBeInTheDocument();
    expect((await screen.findAllByText(/создаёт обсуждение «Сделка «Зерно»»/)).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Участники" }));
    const members = await screen.findByRole("dialog", { name: "Участники и настройки" });
    expect(within(members).getByText("Владелец")).toBeInTheDocument();
    fireEvent.click(within(members).getByRole("button", { name: "Добавить участников" }));
    const pick = await screen.findByRole("dialog", { name: "Добавить в обсуждение" });
    fireEvent.click(within(pick).getByText("Глеб Орлов"));
    await waitFor(() => expect(within(members).getByText("Глеб Орлов")).toBeInTheDocument());
  });
});

describe("колокольчик: правый клик", () => {
  it("меню: прочитать все, настройки, отключение на время и «пока не включу»", async () => {
    const n = await nav();
    const bell = within(n).getByRole("button", { name: /^Уведомления/ });
    fireEvent.contextMenu(bell);
    fireEvent.click(within(await screen.findByRole("menuitem", { name: /Прочитать все/ })).getByRole("button"));
    await waitFor(() => expect(getState().chat?.notifications.every((x) => x.read)).toBe(true));
    fireEvent.contextMenu(bell);
    fireEvent.click(within(await screen.findByRole("menuitem", { name: /Отключить уведомления/ })).getByRole("button"));
    fireEvent.click(within(await screen.findByRole("menuitem", { name: "2 часа" })).getByRole("button"));
    expect(isMuted(loadPrefs())).toBe(true);
    expect(loadPrefs().muteUntil).toBeGreaterThan(Date.now() + 1.9 * 3_600_000);
    expect(shouldToast("message", loadPrefs())).toBe(false);
    await waitFor(() => expect(within(n).getByRole("button", { name: "Уведомления отключены" })).toBeInTheDocument());
    fireEvent.contextMenu(within(n).getByRole("button", { name: "Уведомления отключены" }));
    fireEvent.click(within(await screen.findByRole("menuitem", { name: /Включить уведомления/ })).getByRole("button"));
    expect(isMuted(loadPrefs())).toBe(false);
  });
});

describe("подсказки и «Не беспокоить» Windows", () => {
  afterEach(() => { savePrefs({ ...DEFAULT_PREFS }); vi.restoreAllMocks(); });

  it("в режиме «Как в Windows» подсказка молчит, пока режим включён, и показывается, когда выключен или неизвестен", async () => {
    await nav();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const poll = await api.wsChatPoll();
    const fresh = [{ conversation_id: "c-dnd", kind: "direct", title: null, author_name: "Вера Ким", body: "проверка режима" }] as unknown as typeof poll.fresh;
    vi.spyOn(api, "wsChatPoll").mockResolvedValue({ ...poll, fresh, freshNotifications: [] });
    const dnd = vi.spyOn(api, "doNotDisturb").mockResolvedValue(true);
    const shown = () => getState().toasts.filter((t) => t.text.includes("проверка режима")).length;
    savePrefs({ ...DEFAULT_PREFS, quiet: true, quietMode: "windows" });
    setState({ toasts: [] });
    await pollChat();
    await new Promise((r) => setTimeout(r, 20));
    expect(dnd).toHaveBeenCalled();
    expect(shown()).toBe(0);
    dnd.mockResolvedValue(false);
    await pollChat();
    await waitFor(() => expect(shown()).toBe(1));
    dnd.mockRejectedValue(new Error("нет ответа"));
    await pollChat();
    await waitFor(() => expect(shown()).toBe(2));
  });
});

describe("уведомления", () => {
  it("список упоминаний, переход к обсуждению отмечает прочитанным", async () => {
    const n = await nav();
    fireEvent.click(within(n).getByRole("button", { name: /^Уведомления/ }));
    const list = await screen.findByRole("list", { name: "Уведомления" });
    // Всплывающее окно у колокольчика, а не отдельный экран: раздел не меняется.
    expect(list.closest(".popover")).not.toBeNull();
    expect(getState().section).toBe("people");
    expect(within(list).getByText("Глеб Орлов упоминает вас в заметке")).toBeInTheDocument();
    fireEvent.click(within(list).getByText("Вера Ким упоминает вас в обсуждении"));
    await waitFor(() => expect(getState().chatPopup).toBe(true));
    await waitFor(() => expect(getState().chat?.notifications.find((x) => x.kind === "mention")?.read).toBe(true));
  });
});
