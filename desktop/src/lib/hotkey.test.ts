import { describe, expect, it } from "vitest";
import { isHotkey } from "./hotkey";

const press = (key: string, code: string, mods: { shiftKey?: boolean; altKey?: boolean } = {}) => ({ key, code, shiftKey: false, altKey: false, ...mods });

describe("сочетания клавиш в любой раскладке", () => {
  it("английская и русская раскладки: одна и та же клавиша", () => {
    expect(isHotkey(press("/", "Slash"), "/", "Slash")).toBe(true);
    expect(isHotkey(press(".", "Slash"), "/", "Slash")).toBe(true);
    expect(isHotkey(press("k", "KeyK"), "k", "KeyK")).toBe(true);
    expect(isHotkey(press("л", "KeyK"), "k", "KeyK")).toBe(true);
    expect(isHotkey(press("K", "KeyK"), "k", "KeyK")).toBe(true);
    expect(isHotkey(press("б", "Comma"), ",", "Comma")).toBe(true);
    expect(isHotkey(press("д", "KeyL"), "k", "KeyK")).toBe(false);
  });

  it("в латинских раскладках буква решает сама: AZERTY, Dvorak", () => {
    expect(isHotkey(press("a", "KeyQ"), "a", "KeyA")).toBe(true);
    expect(isHotkey(press("q", "KeyA"), "a", "KeyA")).toBe(false);
  });

  it("немецкая раскладка: Ctrl+− остаётся масштабом, «/» с Shift работает", () => {
    expect(isHotkey(press("-", "Slash"), "/", "Slash")).toBe(false);
    expect(isHotkey(press("/", "Digit7", { shiftKey: true }), "/", "Slash")).toBe(true);
  });

  it("место клавиши с Shift или Alt не считается", () => {
    expect(isHotkey(press(",", "Slash", { shiftKey: true }), "/", "Slash")).toBe(false);
    expect(isHotkey(press("л", "KeyK", { altKey: true }), "k", "KeyK")).toBe(false);
  });
});
