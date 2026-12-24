// Заставка при запуске: этапы проверки обновления и кнопка «Запустить без обновления».
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import type { LaunchStage } from "../api/types";
import { Splash, splashText } from "./Splash";

// События ядра: тест сам присылает этапы заставки.
const events = vi.hoisted(() => new Map<string, (p: unknown) => void>());
vi.mock("../api/backend", async (original) => ({
  ...(await original<typeof import("../api/backend")>()),
  on: async (event: string, handler: (p: unknown) => void) => { events.set(event, handler); return () => {}; },
}));

afterEach(() => { cleanup(); vi.restoreAllMocks(); events.clear(); });

function mockLaunch(initial: LaunchStage) {
  vi.spyOn(api, "launchState").mockResolvedValue(initial);
  return (s: LaunchStage) => act(() => events.get("launch-update")?.(s));
}

describe("заставка при запуске", () => {
  it("тексты этапов", () => {
    expect(splashText({ stage: "checking" }).title).toBe("Проверяем обновления…");
    expect(splashText({ stage: "downloading", version: "2.6.0", size: 92_000_000 })).toEqual({ title: "Скачиваем версию 2.6.0…", hint: "Размер: 87,7 МБ" });
    expect(splashText({ stage: "downloading", version: "2.6.0", size: null }).hint).toBeNull();
    expect(splashText({ stage: "installing", version: "2.6.0" }).title).toBe("Устанавливаем версию 2.6.0…");
  });

  it("показывает этапы из ядра; во время установки отменить нельзя", async () => {
    const push = mockLaunch({ stage: "checking" });
    render(<Splash />);
    expect(await screen.findByText("Проверяем обновления…")).toBeInTheDocument();
    const skip = screen.getByRole("button", { name: "Запустить без обновления" });
    expect(skip).toBeEnabled();
    push({ stage: "downloading", version: "2.6.0", size: null });
    expect(screen.getByText("Скачиваем версию 2.6.0…")).toBeInTheDocument();
    expect(skip).toBeVisible();
    push({ stage: "installing", version: "2.6.0" });
    expect(screen.getByText("Устанавливаем версию 2.6.0…")).toBeInTheDocument();
    expect(skip).toBeDisabled();
    expect(skip).not.toBeVisible();
  });

  it("«Запустить без обновления» сообщает ядру один раз", async () => {
    mockLaunch({ stage: "downloading", version: "2.6.0", size: 1000 });
    const skipCall = vi.spyOn(api, "launchSkip").mockResolvedValue(undefined);
    render(<Splash />);
    const skip = await screen.findByRole("button", { name: "Запустить без обновления" });
    await screen.findByText("Скачиваем версию 2.6.0…");
    fireEvent.click(skip);
    expect(skipCall).toHaveBeenCalledTimes(1);
    expect(skip).toBeDisabled();
  });
});
