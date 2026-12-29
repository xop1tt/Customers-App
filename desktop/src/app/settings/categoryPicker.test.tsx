// Категории организаций: поле с подбором, меню со всеми категориями, выбранные ниже.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import catalog from "../../../src-tauri/data/osm_catalog.json";
import { EN } from "../../lib/i18n.en";
import { GROUP_TITLES, matchCategories } from "../../lib/osmCategories";
import type { OsmCategory } from "../../api/types";
import { getState, refreshOverview, setState, updateSettings } from "../../state/store";
import { SourcesSection } from "./SourcesSection";
import { SubContext } from "../../ui/kit";

const all = catalog.categories as OsmCategory[];
const enabled = () => getState().overview!.settings.osm.categories.filter((c) => c.enabled).map((c) => c.key);
const show = () => render(<SubContext.Provider value="osm_organizations"><SourcesSection /></SubContext.Provider>);
const field = () => screen.getByRole("combobox", { name: "Добавить категорию" });

beforeEach(async () => {
  setState({ phase: "ready" });
  await refreshOverview();
  await updateSettings((s) => { s.osm.categories.forEach((c) => { c.enabled = c.key === "restaurant"; }); });
});
afterEach(cleanup);

describe("категории организаций", () => {
  it("прежний выбор виден, списков с галочками нет", () => {
    show();
    const chosen = screen.getByRole("list", { name: "Отслеживаемые категории" });
    expect(within(chosen).getAllByRole("listitem").map((x) => x.textContent)).toEqual(["Рестораны"]);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("ввод начала названия и Enter добавляют категорию, крестик убирает", async () => {
    show();
    fireEvent.change(field(), { target: { value: "каф" } });
    expect(await screen.findByRole("option", { name: /Кафе/ })).toBeInTheDocument();
    fireEvent.keyDown(field(), { key: "Enter" });
    await waitFor(() => expect(enabled()).toEqual(["restaurant", "cafe"]));
    expect(field()).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Убрать: Рестораны" }));
    await waitFor(() => expect(enabled()).toEqual(["cafe"]));
  });

  it("чего нет в справочнике, не добавляется, и об этом сказано", async () => {
    show();
    fireEvent.change(field(), { target: { value: "космодром" } });
    expect(await screen.findByText(/Такой категории на карте нет/)).toBeInTheDocument();
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(enabled()).toEqual(["restaurant"]);
    fireEvent.change(field(), { target: { value: "ресторан" } });
    expect(await screen.findByText("Эта категория уже добавлена.")).toBeInTheDocument();
  });

  it("меню «Все категории»: плюсик у категории и у группы", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: /Все категории/ }));
    const menu = await screen.findByRole("dialog", { name: "Все категории" });
    expect(within(menu).getAllByRole("button", { pressed: false })).toHaveLength(all.length - 1);
    fireEvent.click(within(menu).getByRole("button", { name: "Автомойки" }));
    await waitFor(() => expect(enabled()).toContain("carwash"));
    fireEvent.click(within(menu).getByRole("button", { name: "Добавить всю группу: Авто" }));
    await waitFor(() => expect(enabled()).toEqual(expect.arrayContaining(all.filter((c) => c.group === "auto").map((c) => c.key))));
    expect(screen.getByRole("dialog", { name: "Все категории" })).toBeInTheDocument();
  });
});

describe("справочник категорий", () => {
  it("названия групп те же, что в ядре; у групп и категорий есть перевод", () => {
    expect(GROUP_TITLES).toEqual(catalog.groupTitles);
    expect([...all.map((c) => c.label), ...Object.values(GROUP_TITLES)].filter((x) => !(x in EN))).toEqual([]);
  });

  it("подбор: сначала начало названия, потом слово внутри, группа и признаки карты", () => {
    const keys = (q: string) => matchCategories(all, q).map((c) => c.key);
    expect(keys("авто").slice(0, 5)).toEqual(expect.arrayContaining(["carrepair", "driving", "carwash"]));
    expect(keys("ПАБ")).toEqual(["bar"]);
    expect(keys("dentist")).toEqual(["medical"]);
    expect(keys("досуг")).toEqual(["events", "entertainment", "nightclub"]);
    expect(keys("  ")).toEqual([]);
  });
});
