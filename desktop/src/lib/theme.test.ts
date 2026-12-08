// Акцентные цвета по элементам и размер шрифтов (ADR-104).
import { describe, expect, it } from "vitest";
import { ACCENT_PARTS, DEFAULT_ACCENT, accentVars, fontVars, partColor } from "./theme";

describe("акцентные цвета", () => {
  it("по умолчанию все элементы стандартного синего цвета", () => {
    const v = accentVars(null, "dark", {});
    expect(v["--accent"]).toBe(DEFAULT_ACCENT);
    for (const p of ["icon", "btn", "ctl", "sel", "link"]) expect(v[`--accent-${p}`]).toBe(DEFAULT_ACCENT);
  });

  it("цвет иконок (старое поле accent) меняет только иконки, остальные элементы — свои цвета", () => {
    const v = accentVars("#e5645c", "dark", { buttons: "#4cae6e" });
    expect(v["--accent-icon"]).toBe("#e5645c");
    expect(v["--accent-btn"]).toBe("#4cae6e");
    expect(v["--accent-ctl"]).toBe(DEFAULT_ACCENT);
    expect(v["--accent-link"]).toBe(DEFAULT_ACCENT);
    expect(v["--accent"]).toBe(DEFAULT_ACCENT);
  });

  it("неверный цвет элемента — стандартный; в светлой теме цвет темнеет ради контраста", () => {
    expect(partColor("links", null, { links: "красный" })).toBeNull();
    expect(partColor("icons", "#123456", {})).toBe("#123456");
    const light = accentVars(null, "light", { selection: "#e08a3c" });
    expect(light["--accent-sel"]).not.toBe("#e08a3c");
  });

  it("у каждого элемента есть название и подсказка", () => {
    expect(ACCENT_PARTS.map((p) => p.key)).toEqual(["icons", "buttons", "controls", "selection", "links"]);
    for (const p of ACCENT_PARTS) expect(p.title && p.hint).toBeTruthy();
  });
});

describe("размер шрифтов", () => {
  it("стандарт — прежние размеры, крупнее — пропорционально, вне границ — до ближайшей", () => {
    expect(fontVars(1)["--fs-md"]).toBe("13px");
    expect(fontVars(1.2)["--fs-md"]).toBe("15.5px");
    expect(fontVars(1.2)["--fs-xxl"]).toBe("31px");
    expect(fontVars(9)["--fs-md"]).toBe(fontVars(1.3)["--fs-md"]);
    expect(fontVars(undefined)["--fs-sm"]).toBe("12px");
  });
});
