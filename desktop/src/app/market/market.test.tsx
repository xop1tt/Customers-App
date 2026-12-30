// Коннекторы в демо-режиме облачного рабочего пространства (?team): каталог, установка, кнопки в карточке, проверка компании, подача и модерация.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => { window.history.replaceState({}, "", "/?team"); });

import { resetChatMock } from "../../api/chatMock";
import { resetMarketMock } from "../../api/marketMock";
import { resetWsMock, setWsMockRole } from "../../api/wsMock";
import { getState, setState } from "../../state/store";
import { openCrmCard } from "../../state/team";
import { App } from "../App";

afterEach(cleanup);
beforeEach(() => { resetWsMock(); resetChatMock(); resetMarketMock(); });

async function openMarketFromMenu() {
  render(<App />);
  await screen.findByLabelText("Навигация");
  fireEvent.click(screen.getByLabelText("Учётная запись"));
  fireEvent.click(await screen.findByText("Коннекторы", { selector: ".menu-item" }));
  return screen.findByRole("dialog", { name: "Коннекторы" });
}

async function confirm(label: string) {
  // Подтверждение — последнее открытое диалоговое окно.
  await waitFor(() => expect(document.querySelectorAll(".dialog").length).toBeGreaterThan(0));
  const dlgs = document.querySelectorAll<HTMLElement>(".dialog");
  fireEvent.click(within(dlgs[dlgs.length - 1]!).getByRole("button", { name: label }));
}

describe("коннекторы", () => {
  it("открывается из меню учётной записи, каталог ищет и фильтрует по категориям", async () => {
    const dlg = await openMarketFromMenu();
    expect(dlg.className).toContain("market");
    const grid = await within(dlg).findByRole("list", { name: "Коннекторы" });
    expect(within(grid).getByText("Звонилка")).toBeInTheDocument();
    expect(within(grid).getByText("Документы+")).toBeInTheDocument();
    // Заявка на проверке в каталог не попадает.
    expect(within(grid).queryByText("Уведомления в Telegram")).toBeNull();
    fireEvent.change(within(dlg).getByLabelText("Поиск коннекторов"), { target: { value: "счета" } });
    await waitFor(() => expect(within(dlg).queryByText("Звонилка")).toBeNull());
    expect(within(dlg).getByText("Документы+")).toBeInTheDocument();
    fireEvent.change(within(dlg).getByLabelText("Поиск коннекторов"), { target: { value: "" } });
    fireEvent.click(within(within(dlg).getByRole("group", { name: "Категории" })).getByRole("button", { name: "Телефония" }));
    await waitFor(() => expect(within(dlg).queryByText("Документы+")).toBeNull());
    expect(within(dlg).getByText("Звонилка")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(getState().market).toBeNull());
  });

  it("менеджер видит коннектор, но ставит его владелец или администратор", async () => {
    const dlg = await openMarketFromMenu();
    fireEvent.click(await within(dlg).findByText("Звонилка"));
    expect(await within(dlg).findByRole("button", { name: "Установить" })).toBeDisabled();
    expect(within(dlg).getByText("Устанавливает владелец или администратор рабочего пространства")).toBeInTheDocument();
  });

  it("установка с показом прав, кнопка коннектора в карточке, выключение и удаление", async () => {
    setWsMockRole("owner");
    const dlg = await openMarketFromMenu();
    fireEvent.click(await within(dlg).findByText("Звонилка"));
    expect(await within(dlg).findByRole("heading", { name: "Звонилка" })).toBeInTheDocument();
    expect(within(dlg).getByText("Доступ к данным")).toBeInTheDocument();
    fireEvent.click(within(dlg).getByRole("button", { name: "Установить" }));
    await confirm("Установить");
    await waitFor(() => expect(getState().marketInstalled.map((x) => x.name)).toContain("Звонилка"));
    expect(await within(dlg).findByRole("button", { name: "Удалить" })).toBeInTheDocument();

    // Кнопка коннектора в карточке компании.
    setState({ market: null });
    const { api } = await import("../../api");
    const list = await api.wsList("companies", { limit: 1 });
    await waitFor(() => expect(getState().collections.length).toBeGreaterThan(0));
    openCrmCard("company", list.items[0]!.id);
    expect(await screen.findByRole("button", { name: /Звонки компании/ })).toBeInTheDocument();

    // Выключенный коннектор пропадает из карточек.
    setState({ market: "installed" });
    const d2 = await screen.findByRole("dialog", { name: "Коннекторы" });
    fireEvent.click(await within(d2).findByText("Звонилка"));
    fireEvent.click(await within(d2).findByRole("switch", { name: "Включена" }));
    await waitFor(() => expect(getState().marketInstalled).toHaveLength(0));
    fireEvent.click(within(d2).getByRole("button", { name: "Удалить" }));
    await confirm("Удалить");
    expect(await within(d2).findByRole("button", { name: "Установить" })).toBeInTheDocument();
  });

  it("без проверенной компании коннектор не отправить; компанию проверяет модератор", async () => {
    const dlg = await openMarketFromMenu();
    fireEvent.click(within(dlg).getByRole("button", { name: "Для разработчиков" }));
    const newBtn = await within(dlg).findByRole("button", { name: "Новый коннектор" });
    expect(newBtn).toBeDisabled();
    fireEvent.click(await within(dlg).findByRole("button", { name: "Пройти проверку компании" }));
    const form = await screen.findByRole("dialog", { name: "Проверка компании" });
    const send = within(form).getByRole("button", { name: "Отправить на проверку" });
    expect(send).toBeDisabled();
    const fill = (label: string, value: string) => fireEvent.change(within(form).getByLabelText(label), { target: { value } });
    fill("Юридическое название", "ООО Склад");
    fill("Страна регистрации", "Россия");
    fill("Регистрационный номер", "7712345678");
    fill("Сайт компании", "https://sklad.example.com");
    fill("Политика конфиденциальности", "https://sklad.example.com/privacy");
    fill("Контактное лицо", "Пётр Складов");
    // Личная почта не подходит: домен должен совпадать с сайтом компании.
    fill("Рабочая почта", "petr@gmail.com");
    expect(send).toBeDisabled();
    fill("Рабочая почта", "petr@sklad.example.com");
    expect(send).toBeEnabled();
    fireEvent.click(send);
    expect(await within(dlg).findByText("Заявка на проверке")).toBeInTheDocument();
    expect(within(dlg).getByRole("button", { name: "Новый коннектор" })).toBeDisabled();

    // Модератор на разделе «Заявки на добавление» подтверждает компанию.
    fireEvent.click(within(dlg).getByRole("button", { name: "Заявки на добавление" }));
    const queue = await within(dlg).findByRole("list", { name: "Заявки компаний" });
    fireEvent.click(within(queue).getByRole("button", { name: /Подтвердить компанию/ }));
    await confirm("Подтвердить");
    fireEvent.click(within(dlg).getByRole("button", { name: "Для разработчиков" }));
    expect(await within(dlg).findByText("Проверена")).toBeInTheDocument();
    expect(within(dlg).getByRole("button", { name: "Новый коннектор" })).toBeEnabled();
  });

  it("проверенная компания подаёт коннектор: автопроверка, статус в «Для разработчиков», модерация, публикация в каталог", async () => {
    // Демо-разработчик уже проверен: подтверждаем компанию так же, как в предыдущем тесте, через сервер демо.
    const { api } = await import("../../api");
    await api.wsMarket("market_company_save", { company: { legal_name: "ООО Склад", country: "Россия", reg_number: "7712345678", website: "https://sklad.example.com",
      contact_name: "Пётр Складов", contact_email: "petr@sklad.example.com", privacy_url: "https://sklad.example.com/privacy" } });
    const me = getState().ws!.me!;
    await api.wsMarket("market_company_review", { user: me, approve: true });

    const dlg = await openMarketFromMenu();
    fireEvent.click(within(dlg).getByRole("button", { name: "Для разработчиков" }));
    fireEvent.click(await within(dlg).findByRole("button", { name: "Новый коннектор" }));
    const form = await screen.findByRole("dialog", { name: "Новый коннектор" });
    const send = within(form).getByRole("button", { name: "Отправить на проверку" });
    expect(within(form).getByLabelText("Разработчик")).toHaveValue("ООО Склад");
    fireEvent.change(within(form).getByLabelText("Название"), { target: { value: "Склад онлайн" } });
    fireEvent.change(within(form).getByLabelText("Адрес в каталоге"), { target: { value: "sklad-online" } });
    fireEvent.change(within(form).getByLabelText("Кратко"), { target: { value: "Остатки товаров в сделке" } });
    fireEvent.change(within(form).getByLabelText("Описание"), { target: { value: "Показывает остатки товаров на складе прямо в карточке сделки." } });
    // Неверный манифест не отправить, причина видна в списке автоматической проверки.
    const manifest = within(form).getByLabelText("Манифест");
    fireEvent.change(manifest, { target: { value: "{" } });
    expect(within(within(form).getByRole("list", { name: "Автоматическая проверка" })).getByText("Манифест — неверный JSON.")).toBeInTheDocument();
    expect(send).toBeDisabled();
    // Адрес не https — отказ автопроверки.
    fireEvent.change(manifest, { target: { value: JSON.stringify({ schema: 1, actions: [{ id: "stock", label: "Остатки", entity: "deal", url: "http://sklad.example.com/{id}" }] }) } });
    expect(send).toBeDisabled();
    fireEvent.change(manifest, { target: { value: JSON.stringify({ schema: 1, actions: [{ id: "stock", label: "Остатки", entity: "deal", url: "https://sklad.example.com/{id}" }] }) } });
    expect(send).toBeEnabled();
    fireEvent.click(send);

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Новый коннектор" })).toBeNull());
    const mine = await within(dlg).findByRole("list", { name: "Мои коннекторы" });
    expect(await within(mine).findByText("1.0.0: Отправлена на проверку")).toBeInTheDocument();
    fireEvent.click(within(dlg).getByRole("button", { name: "Заявки на добавление" }));
    const queue = await within(dlg).findByRole("list", { name: "Заявки" });
    const row = within(queue).getByText(/Склад онлайн/).closest("li") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Опубликовать" }));
    await confirm("Опубликовать");
    await waitFor(() => expect(within(within(dlg).getByRole("list", { name: "Опубликованные коннекторы" })).getByText("Склад онлайн")).toBeInTheDocument());
    fireEvent.click(within(dlg).getByRole("button", { name: "Каталог" }));
    expect(await within(await within(dlg).findByRole("list", { name: "Коннекторы" })).findByText("Склад онлайн")).toBeInTheDocument();
  });

  it("черновик сохраняется на компьютере и виден во вкладке «Для разработчиков»", async () => {
    const { api } = await import("../../api");
    await api.wsMarket("market_company_save", { company: { legal_name: "ООО Склад", country: "Россия", reg_number: "7712345678", website: "https://sklad.example.com",
      contact_name: "Пётр Складов", contact_email: "petr@sklad.example.com", privacy_url: "https://sklad.example.com/privacy" } });
    await api.wsMarket("market_company_review", { user: getState().ws!.me!, approve: true });
    localStorage.removeItem("customers.connectorDrafts");
    const dlg = await openMarketFromMenu();
    fireEvent.click(within(dlg).getByRole("button", { name: "Для разработчиков" }));
    fireEvent.click(await within(dlg).findByRole("button", { name: "Новый коннектор" }));
    const form = await screen.findByRole("dialog", { name: "Новый коннектор" });
    fireEvent.change(within(form).getByLabelText("Название"), { target: { value: "Мой черновик" } });
    fireEvent.click(within(form).getByRole("button", { name: "Сохранить черновик" }));
    const mine = await within(dlg).findByRole("list", { name: "Мои коннекторы" });
    expect(within(mine).getByText("Мой черновик")).toBeInTheDocument();
    expect(within(mine).getByText("1.0.0: Черновик")).toBeInTheDocument();
    localStorage.removeItem("customers.connectorDrafts");
  });
});

describe("модерация коннекторов (ADR-095)", () => {
  async function verifyMe() {
    const { api } = await import("../../api");
    await api.wsMarket("market_company_save", { company: { legal_name: "ООО Склад", country: "Россия", reg_number: "7712345678", website: "https://sklad.example.com",
      contact_name: "Пётр Складов", contact_email: "petr@sklad.example.com", privacy_url: "https://sklad.example.com/privacy" } });
    await api.wsMarket("market_company_review", { user: getState().ws!.me!, approve: true });
    return api;
  }

  it("заявку без проверенной компании нельзя опубликовать, подробности показывают адреса и манифест", async () => {
    const dlg = await openMarketFromMenu();
    fireEvent.click(within(dlg).getByRole("button", { name: "Заявки на добавление" }));
    const queue = await within(dlg).findByRole("list", { name: "Заявки" });
    const row = within(queue).getByText(/Уведомления в Telegram/).closest("li") as HTMLElement;
    expect(within(row).getByRole("button", { name: "Опубликовать" })).toBeDisabled();
    expect(within(row).getByText(/Компания разработчика не проверена/)).toBeInTheDocument();
    fireEvent.click(within(row).getByText("Подробности для проверки"));
    const urls = within(row).getByRole("list", { name: "Адреса манифеста" });
    expect(within(urls).getByText("https://tg.example.com/hook")).toBeInTheDocument();
    expect(within(row).getByText(/"scopes"/)).toBeInTheDocument();
  });

  it("отказ с причиной попадает в журнал и в решения разработчика", async () => {
    const api = await verifyMe();
    await api.wsMarket("market_submit", { app: { slug: "sklad-online", name: "Склад онлайн", developer_name: "x", tagline: "Остатки товаров в сделке",
      description: "Показывает остатки товаров на складе прямо в карточке сделки.", category: "other", icon: "📦", website: "https://sklad.example.com",
      support_email: "help@sklad.example.com", version: "1.0.0", manifest: { schema: 1, actions: [{ id: "stock", label: "Остатки", entity: "deal", url: "https://sklad.example.com/{id}" }] } } });
    const dlg = await openMarketFromMenu();
    fireEvent.click(within(dlg).getByRole("button", { name: "Заявки на добавление" }));
    const queue = await within(dlg).findByRole("list", { name: "Заявки" });
    const row = within(queue).getByText(/Склад онлайн/).closest("li") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Отклонить" }));
    const reason = await screen.findByRole("dialog", { name: /Отклонить «Склад онлайн»/ });
    fireEvent.change(within(reason).getByLabelText("Причина"), { target: { value: "Нет политики конфиденциальности" } });
    fireEvent.click(within(reason).getByRole("button", { name: "Отклонить" }));
    await waitFor(() => expect(within(dlg).queryByRole("list", { name: "Заявки" })?.textContent ?? "").not.toContain("Склад онлайн"));

    fireEvent.click(within(dlg).getByRole("tab", { name: "Журнал решений" }));
    const journal = await within(dlg).findByRole("list", { name: "Журнал решений" });
    expect(within(journal).getByText("Версия отклонена")).toBeInTheDocument();
    expect(within(journal).getByText("Причина: Нет политики конфиденциальности")).toBeInTheDocument();

    // Разработчик (в демо — тот же пользователь) видит решение при следующем открытии вкладки.
    fireEvent.click(within(dlg).getByRole("button", { name: "Каталог" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "Для разработчиков" }));
    const decisions = await within(dlg).findByRole("list", { name: "Решения модераторов" });
    expect(within(decisions).getByText("«Склад онлайн» 1.0.0 отклонён модератором")).toBeInTheDocument();
    expect(within(decisions).getByText("Модератор: Нет политики конфиденциальности")).toBeInTheDocument();
    const { api: again } = await import("../../api");
    await waitFor(async () => expect((await again.wsMarket<{ unread: number }>("market_notices")).unread).toBe(0));
  });

  it("снятый с каталога коннектор возвращается из вкладки «Снятые с каталога»", async () => {
    const dlg = await openMarketFromMenu();
    fireEvent.click(within(dlg).getByRole("button", { name: "Заявки на добавление" }));
    const published = await within(dlg).findByRole("list", { name: "Опубликованные коннекторы" });
    await within(published).findByText("Звонилка");
    const row = within(published).getByText("Звонилка").closest("li") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Снять с каталога" }));
    const reason = await screen.findByRole("dialog", { name: /Снять «Звонилка»/ });
    fireEvent.change(within(reason).getByLabelText("Причина"), { target: { value: "Жалобы" } });
    fireEvent.click(within(reason).getByRole("button", { name: "Снять" }));
    fireEvent.click(await within(dlg).findByRole("tab", { name: "Снятые с каталога" }));
    const off = await within(dlg).findByRole("list", { name: "Снятые с каталога" });
    expect(within(off).getByText("Причина: Жалобы")).toBeInTheDocument();
    fireEvent.click(within(off).getByRole("button", { name: "Вернуть Звонилка в каталог" }));
    await confirm("Вернуть");
    await waitFor(() => expect(within(dlg).getByText("Снятых с каталога коннекторов нет.")).toBeInTheDocument());
  });

  it("модераторы добавляют коллегу по почте и убирают его", async () => {
    const dlg = await openMarketFromMenu();
    fireEvent.click(within(dlg).getByRole("button", { name: "Заявки на добавление" }));
    fireEvent.click(await within(dlg).findByRole("tab", { name: "Модераторы" }));
    const list = await within(dlg).findByRole("list", { name: "Модераторы" });
    expect(within(list).getByText("moderator@example.com")).toBeInTheDocument();
    fireEvent.change(within(dlg).getByLabelText("Почта нового модератора"), { target: { value: "new@example.com" } });
    fireEvent.click(within(dlg).getByRole("button", { name: "Добавить" }));
    expect(await within(list).findByText("new@example.com")).toBeInTheDocument();
    fireEvent.click(within(list).getByRole("button", { name: "Убрать модератора new@example.com" }));
    await confirm("Убрать");
    await waitFor(() => expect(within(list).queryByText("new@example.com")).toBeNull());
  });
});

describe("статусы и раздел «Заявки на добавление»", () => {
  it("раздела «На проверке» нет; у модератора пункт «Заявки на добавление» со счётчиком заявок", async () => {
    const dlg = await openMarketFromMenu();
    expect(within(dlg).queryByRole("button", { name: "На проверке" })).toBeNull();
    const item = await within(dlg).findByRole("button", { name: /Заявки на добавление/ });
    // В демо ждёт решения одна версия («Уведомления в Telegram»).
    await waitFor(() => expect(item.querySelector(".nav-count")?.textContent).toBe("1"));
    fireEvent.click(item);
    expect(await within(dlg).findByRole("heading", { name: "Заявки на добавление" })).toBeInTheDocument();
    expect(await within(dlg).findByRole("list", { name: "Заявки" })).toBeInTheDocument();
  });

  it("сбой загрузки очереди показан с «Повторить», а не как «Заявок нет.»", async () => {
    const { api } = await import("../../api");
    const real = api.wsMarket.bind(api);
    let broken = true;
    const spy = vi.spyOn(api, "wsMarket").mockImplementation(((action: string, args?: Record<string, unknown>) =>
      broken && action === "market_review_queue" ? Promise.reject({ message: "Нет связи с сервером." }) : real(action as never, args as never)) as typeof api.wsMarket);
    try {
      const dlg = await openMarketFromMenu();
      fireEvent.click(await within(dlg).findByRole("button", { name: /Заявки на добавление/ }));
      expect(await within(dlg).findByText("Нет связи с сервером.")).toBeInTheDocument();
      expect(within(dlg).queryByText("Заявок нет.")).toBeNull();
      broken = false;
      fireEvent.click(within(dlg).getByRole("button", { name: "Повторить" }));
      expect(await within(dlg).findByRole("list", { name: "Заявки" })).toBeInTheDocument();
      expect(within(dlg).queryByText("Нет связи с сервером.")).toBeNull();
      // Решение принято, но список не обновился: решённая заявка не остаётся на экране с кнопками.
      broken = true;
      const row = within(within(dlg).getByRole("list", { name: "Заявки" })).getByText(/Уведомления в Telegram/).closest("li") as HTMLElement;
      fireEvent.click(within(row).getByRole("button", { name: "Отклонить" }));
      const reason = await screen.findByRole("dialog", { name: /Отклонить «Уведомления в Telegram»/ });
      fireEvent.change(within(reason).getByLabelText("Причина"), { target: { value: "Нет сайта" } });
      fireEvent.click(within(reason).getByRole("button", { name: "Отклонить" }));
      expect(await within(dlg).findByText("Нет связи с сервером.")).toBeInTheDocument();
      expect(within(dlg).queryByRole("list", { name: "Заявки" })).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("разработчик без прав модератора не видит «Заявки на добавление», даже если она была открыта", async () => {
    const { api } = await import("../../api");
    const real = api.wsMarket.bind(api);
    const spy = vi.spyOn(api, "wsMarket").mockImplementation(((action: string, args?: Record<string, unknown>) =>
      action === "market_is_moderator" ? Promise.resolve(false) : real(action as never, args as never)) as typeof api.wsMarket);
    try {
      setState({ market: "moderation" });
      render(<App />);
      const dlg = await screen.findByRole("dialog", { name: "Коннекторы" });
      await waitFor(() => expect(within(dlg).getByRole("heading", { name: "Для разработчиков" })).toBeInTheDocument());
      expect(within(dlg).queryByRole("button", { name: /Заявки на добавление/ })).toBeNull();
      expect(within(dlg).queryByRole("list", { name: "Заявки" })).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("статусы всех версий на проверке и отклонённых, с причиной и датой, видны в «Для разработчиков»", async () => {
    const { api } = await import("../../api");
    await api.wsMarket("market_company_save", { company: { legal_name: "ООО Склад", country: "Россия", reg_number: "7712345678", website: "https://sklad.example.com",
      contact_name: "Пётр Складов", contact_email: "petr@sklad.example.com", privacy_url: "https://sklad.example.com/privacy" } });
    await api.wsMarket("market_company_review", { user: getState().ws!.me!, approve: true });
    await api.wsMarket("market_submit", { app: { slug: "sklad-online", name: "Склад онлайн", developer_name: "x", tagline: "Остатки товаров в сделке",
      description: "Показывает остатки товаров на складе прямо в карточке сделки.", category: "other", icon: "📦", website: "https://sklad.example.com",
      support_email: "help@sklad.example.com", version: "1.0.0", manifest: { schema: 1, actions: [{ id: "stock", label: "Остатки", entity: "deal", url: "https://sklad.example.com/{id}" }] } } });
    const queue = await api.wsMarket<{ version_id: string; app: { name: string } }[]>("market_review_queue");
    const v = queue.find((r) => r.app.name === "Склад онлайн")!;
    await api.wsMarket("market_review", { version: v.version_id, approve: false, note: "Нет политики конфиденциальности" });
    // Следующая версия отправлена: отклонённая 1.0.0 не пропадает из списка.
    const mineApps = await api.wsMarket<{ id: string; name: string }[]>("market_my_apps");
    const appId = mineApps.find((x) => x.name === "Склад онлайн")!.id;
    await api.wsMarket("market_submit", { app: { id: appId, slug: "sklad-online", name: "Склад онлайн", developer_name: "x", tagline: "Остатки товаров в сделке",
      description: "Показывает остатки товаров на складе прямо в карточке сделки.", category: "other", icon: "📦", website: "https://sklad.example.com",
      support_email: "help@sklad.example.com", version: "1.0.1", manifest: { schema: 1, actions: [{ id: "stock", label: "Остатки", entity: "deal", url: "https://sklad.example.com/{id}" }] } } });
    const dlg = await openMarketFromMenu();
    fireEvent.click(within(dlg).getByRole("button", { name: /Для разработчиков/ }));
    const mine = await within(dlg).findByRole("list", { name: "Мои коннекторы" });
    const row = (await within(mine).findByText("Склад онлайн")).closest("li") as HTMLElement;
    expect(within(row).getByText("1.0.0: Отклонена")).toBeInTheDocument();
    expect(within(row).getByText("Модератор: Нет политики конфиденциальности")).toBeInTheDocument();
    expect(within(row).getByText("1.0.1: Отправлена на проверку")).toBeInTheDocument();
    expect(within(row).getAllByText(/^Подана /)).toHaveLength(2);
  });
});

describe("адрес кнопки интеграции", () => {
  it("значения кодируются, название записи — только с правом crm.read", async () => {
    const { actionUrl } = await import("../../state/market");
    const action = { id: "a", label: "A", entity: "company" as const, url: "https://x.example.com/{type}/{id}?n={title}" };
    expect(actionUrl(action, ["crm.read"], { id: "1/2", type: "company", title: "ООО & Ко" })).toBe("https://x.example.com/company/1%2F2?n=%D0%9E%D0%9E%D0%9E%20%26%20%D0%9A%D0%BE");
    expect(actionUrl(action, [], { id: "1", type: "company", title: "секрет" })).toBe("https://x.example.com/company/1?n=");
  });
});
