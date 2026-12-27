// Проверка доступности (пакет G8, ADR-060): axe-core на главных экранах в jsdom. Правила, которым нужна настоящая
// отрисовка (контраст цветов, видимость), здесь не работают и проверяются глазами по макетам; остальное — строго.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "./App";
import { toggleQuick } from "./QuickSearch";
import { KeyEntryDialog, RecoveryKeyDialog } from "./settings/PortableCopy";
import { Welcome } from "./Welcome";

afterEach(cleanup);

/** Нарушения axe на странице: «правило: элемент — подсказка». */
async function violations(tags?: string[]): Promise<string[]> {
  const res = await axe.run(document.body, {
    ...(tags && { runOnly: tags }),
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
    resultTypes: ["violations"],
  });
  const out = res.violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target.join(" ")} — ${n.failureSummary?.split("\n").slice(1).join(" ").trim()}`));
  return out;
}

/** Только критерии WCAG 2.2 уровней A и AA, без советов axe по вёрстке. */
const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const go = async (name: string) => {
  fireEvent.click(within(await screen.findByLabelText("Навигация")).getByText(name));
};

describe("доступность главных экранов", () => {
  it("модуль CRM: «Сегодня», календарь, сделки, отчёты, клиенты и карточка", async () => {
    render(<App />);
    fireEvent.click(await within(await screen.findByRole("navigation", { name: "Модули" })).findByRole("button", { name: /^CRM/ }));
    await go("Сегодня");
    await screen.findByRole("heading", { name: "Сегодня" });
    expect(await violations()).toEqual([]);

    await go("Календарь");
    await screen.findByRole("grid");
    expect(await violations()).toEqual([]);

    await go("Сделки");
    await screen.findByRole("list", { name: /Воронка/ });
    expect(await violations()).toEqual([]);

    await go("Отчёты");
    await screen.findAllByText(/Прогноз/);
    expect(await violations()).toEqual([]);

    await go("Все клиенты");
    fireEvent.click(await screen.findByText("ООО «Северный ветер»"));
    await screen.findByRole("group", { name: "Связаться" });
    expect(await violations()).toEqual([]);

    fireEvent.click(within(screen.getByRole("group", { name: "Связаться" })).getByRole("button", { name: "Написать" }));
    await screen.findByRole("dialog", { name: "Написать письмо" });
    expect(await violations()).toEqual([]);
  });

  it("поиск клиентов и быстрый поиск", async () => {
    render(<App />);
    fireEvent.click(await within(await screen.findByRole("navigation", { name: "Модули" })).findByRole("button", { name: /^Поиск/ }));
    await go("Главная");
    await screen.findByText("Лучшие новые лиды");
    expect(await violations()).toEqual([]);
    act(() => toggleQuick());
    await screen.findByRole("dialog");
    expect(await violations()).toEqual([]);
  });

  it("ключ восстановления переносимой копии: показ и ввод", async () => {
    const shown = render(<RecoveryKeyDialog value="7KQ2M-XW9RT-4HBNC-P3VZE-6GJ8S-YD5FA" onDone={() => {}} />);
    await screen.findByRole("dialog");
    expect(await violations()).toEqual([]);
    shown.unmount();
    render(<KeyEntryDialog onClose={() => {}} onSubmit={() => {}} />);
    await screen.findByRole("dialog");
    expect(await violations()).toEqual([]);
  });

  it("мастер первого запуска: все шаги", async () => {
    render(<Welcome />);
    for (const title of ["Ваша компания", "Как вы продаёте", "Добавьте клиентов", "Звонки и письма"]) {
      expect(await violations()).toEqual([]);
      const go = screen.queryByRole("button", { name: "Начать" }) ?? screen.getByRole("button", { name: "Позже" });
      fireEvent.click(go);
      await screen.findByRole("heading", { name: title });
    }
    expect(await violations()).toEqual([]);
  });

  it("список лидов: таблица, сортировка, открытый фильтр и пустой раздел", async () => {
    render(<App />);
    if (document.querySelector(".quick-list")) act(() => toggleQuick());
    fireEvent.click(await within(await screen.findByRole("navigation", { name: "Модули" })).findByRole("button", { name: /^Поиск/ }));
    await go("Все лиды");
    const grid = await screen.findByRole("grid", { name: "Список лидов" });
    expect(within(grid).getByRole("columnheader", { name: "Оценка" })).toHaveAttribute("aria-sort", "descending");
    expect(within(grid).getAllByRole("gridcell").length).toBeGreaterThan(5);
    expect(await violations(WCAG)).toEqual([]);

    const source = screen.getAllByRole("button", { name: "Источник" }).find((b) => b.className.includes("select")) as HTMLElement;
    expect(source).toHaveAttribute("aria-description", "Все источники");
    fireEvent.click(source);
    await screen.findByRole("listbox");
    expect(await violations(WCAG)).toEqual([]);
    fireEvent.click(source);

    await go("Архив");
    await screen.findByRole("region", { name: "Список лидов" });
    expect(await violations(WCAG)).toEqual([]);
  });

  it("настройки: у каждого элемента управления есть название", async () => {
    render(<App />);
    if (document.querySelector(".quick-list")) act(() => toggleQuick());
    fireEvent.click(await screen.findByLabelText("Учётная запись"));
    fireEvent.click(await screen.findByText("Настройки", { selector: ".menu-item" }));
    const dialog = await screen.findByRole("dialog", { name: "Настройки" });
    for (const name of ["Уведомления", "Система", "Автопоиск"]) {
      const page = within(dialog).queryAllByText(name, { selector: ".settings-nav *" })[0];
      if (!page) throw new Error(`нет страницы «${name}»`);
      fireEvent.click(page);
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      expect(await violations(WCAG), name).toEqual([]);
    }
  });
});
