// Настройки: «Оформление» и «Уведомления» в категории «Приложение»; пузырёк «Новое» у раздела и подраздела (ADR-090).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { AI_GROUPS } from "../lib/hub";
import { DEFAULT_PREFS, loadPrefs, savePrefs } from "../lib/notifyPrefs";
import { NEW_SETTINGS, markSettingsSeen, resetSettingsSeen } from "../lib/newSettings";
import { openSettings, setState, useStore } from "../state/store";
import { CATEGORIES, Settings } from "./settings/Settings";

afterEach(() => { cleanup(); setState({ settings: null, settingsSub: null }); });
beforeEach(() => resetSettingsSeen());

describe("категории настроек", () => {
  it("«Оформление» и «Уведомления» — в «Приложении» (после «Системы»), в «Личном» остался «Аккаунт»", () => {
    const of = (t: string) => CATEGORIES.find((c) => c.title === t)!.items.map((i) => i.title);
    expect(of("Приложение")).toEqual(["Система", "Оформление", "Уведомления", "Обновления"]);
    expect(of("Личное")).toEqual(["Аккаунт"]);
  });
});

describe("пузырёк «Новое»", () => {
  const open = (section: "account" | "system" | "sources", sub: string | null = null) => {
    setState({ settings: section, settingsSub: sub });
    render(<Settings />);
    return screen.getByRole("navigation", { name: "Разделы настроек" });
  };
  const badges = (el: HTMLElement) => within(el).queryAllByText("Новое");

  it("у раздела с новыми параметрами — пузырёк, у других нет", () => {
    const nav = open("account");
    const system = within(nav).getByRole("button", { name: /Система/ });
    expect(within(system).getByText("Новое")).toBeInTheDocument();
    expect(badges(within(nav).getByRole("button", { name: /Аккаунт/ }))).toHaveLength(0);
    expect(NEW_SETTINGS.length).toBeGreaterThan(0);
  });

  it("внутри раздела пузырёк стоит у подраздела «Поиск» и пропадает, когда его открыли", () => {
    markSettingsSeen("system", "power"); // у «Энергии» своя метка, проверяется отдельно
    markSettingsSeen("system", "tray");
    const nav = open("system");
    const subs = within(nav).getByRole("group", { name: /Подразделы: Система/ });
    const search = within(subs).getByRole("button", { name: /Поиск/ });
    expect(within(search).getByText("Новое")).toBeInTheDocument();
    expect(badges(within(nav).getByRole("button", { name: /Система/ }))).toHaveLength(0);
    fireEvent.click(search);
    expect(badges(within(nav).getByRole("group", { name: /Подразделы: Система/ }))).toHaveLength(0);
  });

  it("просмотренное не возвращается; открыть другой подраздел метку не снимает", () => {
    // Метки остальных разделов и подразделов здесь ни при чём: считаем их просмотренными.
    for (const n of NEW_SETTINGS) if (n.section !== "system" || n.sub !== "gsearch") markSettingsSeen(n.section, n.sub ?? null);
    markSettingsSeen("system", "startup");
    const first = open("system");
    expect(badges(first)).toHaveLength(1);
    cleanup();
    markSettingsSeen("system", "gsearch");
    const nav = open("account");
    expect(badges(nav)).toHaveLength(0);
  });

  // Пузырёк у самой функции — в строке параметра, справа от названия.
  const rowBadge = (title: string) => within(screen.getByText(title, { selector: ".srow-title" })).queryByText("Новое");

  it("у новой функции пузырёк справа от названия, пока открыт её подраздел; при следующем заходе его нет", () => {
    open("system", "gsearch");
    expect(rowBadge("Поле поиска в шапке")).toBeInTheDocument();
    expect(rowBadge("Результатов в группе")).toBeNull();
    act(() => openSettings("system", "power"));
    act(() => openSettings("system", "gsearch"));
    expect(rowBadge("Поле поиска в шапке")).toBeNull();
  });

  it("экономия энергии: пузырьки у обоих новых параметров и ни у одного старого", async () => {
    setState({ device: await api.devicePrefs() });
    open("system", "power");
    expect(rowBadge("Искать лиды при экономии энергии")).toBeInTheDocument();
    expect(rowBadge("Проверять обновления при экономии энергии")).toBeInTheDocument();
    expect(rowBadge("Порог заряда")).toBeNull();
  });

  it("источники: пузырёк у списка со своей частотой, отдельно в RSS, Telegram и VK; у карт — только у категорий", async () => {
    setState({ overview: await api.searchOverview() });
    for (const [sub, title] of [["fl_ru", "Ленты"], ["telegram_channels", "Каналы"], ["vk_communities", "Сообщества"]] as const) {
      open("sources", sub);
      const head = screen.getByRole("heading", { name: title }).parentElement!;
      expect(badges(head)).toHaveLength(1);
      cleanup();
    }
    open("sources", "osm_organizations");
    const heads = [...document.querySelectorAll<HTMLElement>(".group-head")];
    expect(heads.length).toBeGreaterThan(0);
    for (const h of heads) expect(badges(h)).toHaveLength(h.textContent?.startsWith("Категории организаций") ? 1 : 0);
  });

  it("закрыли настройки и открыли снова — пузырька у функции уже нет", async () => {
    setState({ account: await api.accountPrefs() });
    setState({ settings: "notifications", settingsSub: null });
    // Как в приложении: закрытые настройки снимаются с экрана целиком; StrictMode повторяет эффекты.
    const Host = () => (useStore((s) => s.settings) ? <Settings /> : null);
    render(<StrictMode><Host /></StrictMode>);
    expect(rowBadge("Тихие часы")).toBeInTheDocument();
    act(() => openSettings(null));
    act(() => openSettings("notifications"));
    expect(rowBadge("Тихие часы")).toBeNull();
  });
});

describe("«Доступ и подтверждения»", () => {
  it("разрешения — тумблеры, как в остальных настройках, без галочек", async () => {
    setState({ settings: "ai", settingsSub: "access" });
    render(<Settings />);
    const dialog = screen.getByRole("dialog", { name: "Настройки" });
    expect(within(dialog).queryAllByRole("checkbox")).toHaveLength(0);
    const allow = within(dialog).getAllByRole("switch", { name: /^Разрешить: / });
    expect(allow).toHaveLength(AI_GROUPS.length);
    const before = allow[0]!.getAttribute("aria-checked");
    fireEvent.click(allow[0]!);
    await waitFor(() => expect(allow[0]!.getAttribute("aria-checked")).not.toBe(before));
    fireEvent.click(allow[0]!);
    await waitFor(() => expect(allow[0]!.getAttribute("aria-checked")).toBe(before));
  });
});

describe("«Тихие часы»", () => {
  const openNotifications = async () => {
    setState({ account: await api.accountPrefs(), settings: "notifications", settingsSub: null });
    render(<Settings />);
  };
  const pick = async (label: string) => {
    fireEvent.click(screen.getByRole("button", { name: "Когда не беспокоить" }));
    fireEvent.click(await screen.findByRole("option", { name: label }));
  };
  beforeEach(() => savePrefs({ ...DEFAULT_PREFS }));
  afterEach(() => { savePrefs({ ...DEFAULT_PREFS }); vi.restoreAllMocks(); });

  it("выбор: своё время или как в Windows; поля времени — только для своего", async () => {
    vi.spyOn(api, "doNotDisturb").mockResolvedValue(true);
    await openNotifications();
    expect(screen.queryByRole("button", { name: "Когда не беспокоить" })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Тихие часы" }));
    expect(screen.getByLabelText("Тихие часы с")).toHaveValue("22:00");
    await pick("Как в Windows");
    expect(loadPrefs()).toMatchObject({ quiet: true, quietMode: "windows" });
    expect(screen.queryByLabelText("Тихие часы с")).toBeNull();
    expect(await screen.findByText(/Сейчас в Windows включён режим/)).toBeInTheDocument();
    await pick("Своё время");
    expect(screen.getByLabelText("Тихие часы с")).toBeInTheDocument();
  });

  it("Windows не сообщает о режиме — об этом сказано прямо", async () => {
    vi.spyOn(api, "doNotDisturb").mockResolvedValue(null);
    savePrefs({ ...DEFAULT_PREFS, quiet: true, quietMode: "windows" });
    await openNotifications();
    expect(await screen.findByText(/Эта версия Windows не сообщает/)).toBeInTheDocument();
  });
});

describe("клавиши macOS", () => {
  it("в подсказке о масштабе только клавиши Windows", () => {
    setState({ settings: "appearance", settingsSub: "look" });
    render(<Settings />);
    const dialog = screen.getByRole("dialog", { name: "Настройки" });
    expect(dialog).toHaveTextContent("Ctrl + и Ctrl −, сброс: Ctrl 0");
    expect(dialog.textContent).not.toMatch(/[⌘⌥⌃]/);
  });
});

describe("сноски «См. также»", () => {
  it("у связанных параметров есть ссылки в другие разделы, переход открывает нужный раздел и подраздел", async () => {
    const { getState } = await import("../state/store");
    setState({ settings: "system", settingsSub: "power" });
    render(<Settings />);
    const note = await screen.findByLabelText("Связанные параметры");
    expect(note).toHaveTextContent("См. также");
    fireEvent.click(within(note).getByRole("button", { name: /Оформление — анимации/ }));
    expect(getState().settings).toBe("appearance");
    expect(getState().settingsSub).toBe("look");
  });

  it("сноски есть в «Автопоиске», «Уведомлениях», «Обновлениях» и «Оформлении»", async () => {
    const { api } = await import("../api");
    setState({ account: await api.accountPrefs(), overview: await api.searchOverview(), update: await api.updateInfo() });
    for (const section of ["search", "notifications", "updates", "appearance"] as const) {
      setState({ settings: section, settingsSub: null });
      const { unmount } = render(<Settings />);
      expect((await screen.findAllByLabelText("Связанные параметры")).length).toBeGreaterThan(0);
      unmount();
    }
  });
});
