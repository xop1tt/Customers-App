import { describe, expect, it } from "vitest";
import type { WsRole } from "../api/types";
import { canSetScope, defaultScope, missingDefaults, scopeOf } from "./roleScope";

const role = (key: string, rank: number, scope: WsRole["scope"] = null): WsRole => ({ key, name: key, rank, system: true, permissions: [], scope });

describe("видимость записей роли: умолчания", () => {
  it("по роли и по рангу для своих ролей", () => {
    expect([role("admin", 80), role("manager", 60), role("employee", 40), role("viewer", 20)].map(defaultScope)).toEqual(["all", "department", "own", "department"]);
    expect([role("head", 85), role("lead", 65), role("intern", 30)].map(defaultScope)).toEqual(["all", "department", "own"]);
    expect(scopeOf(role("employee", 40, "all"))).toBe("all");
    expect(scopeOf(role("employee", 40))).toBe("own");
  });

  it("менять могут только владелец и администратор; сохраняются лишь невыбранные роли ниже своей и не своя", () => {
    expect(["owner", "admin", "manager", "employee", undefined].map(canSetScope)).toEqual([true, true, false, false, false]);
    const roles = [role("owner", 100), role("admin", 80), role("manager", 60, "all"), role("employee", 40)];
    expect(missingDefaults(roles, "owner", 100)).toEqual([{ key: "admin", scope: "all" }, { key: "employee", scope: "own" }]);
    expect(missingDefaults(roles, "admin", 80)).toEqual([{ key: "employee", scope: "own" }]);
    expect(missingDefaults(roles, "manager", 60)).toEqual([]);
  });
});
