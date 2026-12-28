// Источники с ограничивающими правилами включаются только после предупреждения (ADR-119).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ConfirmHost } from "../../ui/overlay";
import { SubContext } from "../../ui/kit";
import { getState, refreshOverview, updateSettings } from "../../state/store";
import { SourcesSection } from "./SourcesSection";

afterEach(cleanup);

it("Telegram включается только после согласия, выключается сразу", async () => {
  await refreshOverview();
  await waitFor(() => expect(getState().overview).toBeTruthy());
  await act(() => updateSettings((s) => { s.telegram.enabled = false; }));
  const enabled = () => getState().overview!.settings.telegram.enabled;
  render(<><SubContext.Provider value="telegram_channels"><SourcesSection /></SubContext.Provider><ConfirmHost /></>);
  const toggle = () => fireEvent.click(screen.getByRole("switch", { name: "Включить Telegram-каналы" }));

  toggle();
  const dialog = await screen.findByRole("dialog", { name: "Включить Telegram-каналы?" });
  expect(dialog).toHaveTextContent("Правила Telegram ограничивают");
  fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(enabled()).toBe(false);

  toggle();
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Включить" }));
  await waitFor(() => expect(enabled()).toBe(true));

  toggle();
  await waitFor(() => expect(enabled()).toBe(false));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("RSS включается без предупреждения", async () => {
  await refreshOverview();
  await waitFor(() => expect(getState().overview).toBeTruthy());
  await act(() => updateSettings((s) => { s.rss.enabled = false; }));
  render(<><SubContext.Provider value="fl_ru"><SourcesSection /></SubContext.Provider><ConfirmHost /></>);
  fireEvent.click(screen.getByRole("switch", { name: "Включить RSS-ленты" }));
  await waitFor(() => expect(getState().overview!.settings.rss.enabled).toBe(true));
});
