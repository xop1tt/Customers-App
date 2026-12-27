// Занятость интерфейса для установки обновления в простое: окно поверх приложения или ввод в поле.
import { afterEach, describe, expect, it, vi } from "vitest";
import { isUiBusy, watchUiBusy } from "./uiBusy";

afterEach(() => { document.body.innerHTML = ""; vi.useRealTimers(); });

describe("занятость интерфейса", () => {
  it("модальное окно или фокус в поле — занят; иначе свободен", () => {
    expect(isUiBusy()).toBe(false);
    document.body.innerHTML = `<div role="dialog" aria-modal="true">Настройки</div>`;
    expect(isUiBusy()).toBe(true);
    document.body.innerHTML = `<section role="dialog" aria-label="Чат"><button>ок</button></section>`;
    expect(isUiBusy()).toBe(true);
    document.body.innerHTML = `<input id="f"><button id="b">ok</button>`;
    (document.getElementById("b") as HTMLElement).focus();
    expect(isUiBusy()).toBe(false);
    (document.getElementById("f") as HTMLElement).focus();
    expect(isUiBusy()).toBe(true);
  });

  it("сообщает только об изменениях", async () => {
    vi.useFakeTimers();
    const report = vi.fn();
    const stop = watchUiBusy(report);
    expect(report).toHaveBeenLastCalledWith(false);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);
    await vi.advanceTimersByTimeAsync(600);
    expect(report).toHaveBeenLastCalledWith(true);
    document.body.appendChild(document.createElement("span"));
    await vi.advanceTimersByTimeAsync(600);
    expect(report).toHaveBeenCalledTimes(2);
    dialog.remove();
    await vi.advanceTimersByTimeAsync(600);
    expect(report).toHaveBeenLastCalledWith(false);
    stop();
  });
});
