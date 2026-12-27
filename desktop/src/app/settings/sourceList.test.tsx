// Источники списком: по одному на строку, дата добавления и своя частота проверки; экономия энергии (ADR-116).
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api";
import { checkPower, getState, patchDevice, refreshOverview, setState, updateSettings } from "../../state/store";
import { Settings } from "./Settings";

beforeEach(async () => {
  await refreshOverview();
  await updateSettings((s) => { s.telegram.channels = ["alpha", "beta"]; s.telegram.items = {}; });
  await refreshOverview();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); setState({ settings: null, settingsSub: null, energySaving: false }); });

const open = async (section: "sources" | "system" | "search", sub: string | null) => {
  setState({ settings: section, settingsSub: sub, account: await api.accountPrefs() });
  render(<Settings />);
};
const channels = () => screen.getByRole("list", { name: "Каналы" });
const pick = async (name: string, option: string) => {
  fireEvent.click(within(channels()).getByRole("button", { name }));
  fireEvent.click(await screen.findByRole("option", { name: option }));
};

describe("список источников", () => {
  it("каждый канал в своей строке, у нового — дата добавления", async () => {
    // alpha добавлен давно, сведений о нём нет
    await updateSettings((s) => { s.telegram.channels = ["alpha"]; s.telegram.items = {}; });
    await refreshOverview();
    await open("sources", "telegram_channels");
    fireEvent.change(screen.getByPlaceholderText(/@канал/), { target: { value: "t.me/gamma_ch" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Добавить" })[0]!);
    await waitFor(() => expect(getState().overview!.settings.telegram.channels).toHaveLength(2));
    await refreshOverview(); // в приложении — по событию ядра «search-settings»
    await waitFor(() => expect(within(channels()).getAllByText(/^Добавлено .+ \d{4}$/)).toHaveLength(1));
    const rows = within(channels()).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[1]).toHaveTextContent("@gamma_ch");
    expect(rows[0]).toHaveTextContent("Дата добавления неизвестна");
  });

  it("частота выбирается у каждого отдельно и возвращается к «По умолчанию»", async () => {
    await open("sources", "telegram_channels");
    await pick("Частота проверки: @beta", "Раз в сутки");
    const items = () => getState().overview!.settings.telegram.items ?? {};
    await waitFor(() => expect(items().beta?.intervalHours).toBe(24));
    expect(items().alpha?.intervalHours).toBeUndefined();
    await pick("Частота проверки: @beta", "По умолчанию");
    await waitFor(() => expect(items().beta?.intervalHours).toBeUndefined());
  });

  it("чаще раза в 2 часа выбрать нельзя", async () => {
    await open("sources", "telegram_channels");
    fireEvent.click(within(channels()).getByRole("button", { name: "Частота проверки: @alpha" }));
    const options = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(options[0]).toBe("По умолчанию");
    expect(options[1]).toBe("Каждые 2 ч");
    expect(options).not.toContain("Каждый час");
  });

  it("убранный канал пропадает вместе со своей частотой", async () => {
    await updateSettings((s) => { s.telegram.items = { beta: { intervalHours: 6 } }; });
    await open("sources", "telegram_channels");
    fireEvent.click(within(channels()).getByRole("button", { name: "Убрать beta" }));
    await waitFor(() => expect(getState().overview!.settings.telegram.channels).toEqual(["alpha"]));
    expect(getState().overview!.settings.telegram.items).not.toHaveProperty("beta");
  });
});

describe("экономия энергии", () => {
  it("автопоиск при ней по умолчанию выключен, обновления проверяются реже; оба параметра меняются", async () => {
    await open("system", "power");
    const search = screen.getByRole("switch", { name: "Искать лиды при экономии энергии" });
    expect(search).toHaveAttribute("aria-checked", "false");
    const updates = screen.getByRole("button", { name: "Проверять обновления при экономии энергии" });
    expect(updates).toHaveTextContent("Раз в 3 дн.");
    fireEvent.click(search);
    await waitFor(() => expect(getState().device.energySearch).toBe(true));
    fireEvent.click(updates);
    fireEvent.click(await screen.findByRole("option", { name: "Как обычно" }));
    await waitFor(() => expect(getState().device.energyUpdateHours).toBe(0));
    await patchDevice({ energySearch: false, energyUpdateHours: 72 });
  });

  it("«Автопоиск» объясняет паузу, даже если анимации при экономии не отключаются", async () => {
    vi.spyOn(api, "powerState").mockResolvedValue({ systemSaver: true, batteryPercent: 90, charging: true });
    await patchDevice({ lightModeAuto: false });
    await checkPower();
    expect(getState().lightMode).toBeNull();
    expect(getState().energySaving).toBe(true);
    await open("search", null);
    expect(await screen.findByText(/автопоиск приостановлен/)).toBeInTheDocument();
    await patchDevice({ lightModeAuto: true });
  });
});
