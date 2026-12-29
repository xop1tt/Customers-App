import { afterEach, describe, expect, it } from "vitest";
import { loadTiles, resetTiles, saveTiles, toggleTile } from "./tiles";

afterEach(resetTiles);

describe("плитки «Главной» и «Сегодня»", () => {
  it("по умолчанию средний размер и видно всё; экраны настраиваются отдельно", () => {
    expect(loadTiles()).toEqual({ home: { size: "medium", hidden: [] }, today: { size: "medium", hidden: [] } });
    saveTiles("home", { size: "small" });
    toggleTile("today", "leads", false);
    expect(loadTiles()).toEqual({ home: { size: "small", hidden: [] }, today: { size: "medium", hidden: ["leads"] } });
    toggleTile("today", "leads", true);
    expect(loadTiles().today.hidden).toEqual([]);
  });

  it("испорченные и неизвестные значения не ломают экран", () => {
    localStorage.setItem("customers.tiles", JSON.stringify({ home: { size: "huge", hidden: ["chart", "nope"] }, today: 5 }));
    expect(loadTiles()).toEqual({ home: { size: "medium", hidden: ["chart"] }, today: { size: "medium", hidden: [] } });
    localStorage.setItem("customers.tiles", "{не json");
    expect(loadTiles().home.size).toBe("medium");
  });
});
