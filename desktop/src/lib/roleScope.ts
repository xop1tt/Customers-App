// Видимость записей роли (ADR-096): умолчания по роли и кто может их менять.

import type { RecordScope, WsRole } from "../api/types";

/**
 * Умолчание, пока владелец или администратор не выбрал видимость сам: администратор видит всё, менеджер и
 * наблюдатель — свой отдел с подотделами, сотрудник — только свои записи. Свои роли — по рангу между системными.
 */
export function defaultScope(role: Pick<WsRole, "key" | "rank">): RecordScope {
  if (role.key === "owner" || role.key === "admin" || role.rank >= 80) return "all";
  if (role.key === "employee") return "own";
  if (role.key === "manager" || role.key === "viewer" || role.rank >= 60) return "department";
  return "own";
}

/** Видимость, которая действует для роли: выбранная или умолчание. */
export const scopeOf = (role: Pick<WsRole, "key" | "rank" | "scope">): RecordScope => role.scope ?? defaultScope(role);

/** Менять видимость ролей могут только владелец и администратор (ядро проверяет то же). */
export const canSetScope = (myRole: string | null | undefined): boolean => myRole === "owner" || myRole === "admin";

/** Роли, которым нужно сохранить умолчание: видимость ещё не выбрана, роль ниже вашей и не ваша (иначе сервер откажет). */
export function missingDefaults(roles: WsRole[], myRole: string | null | undefined, myRank: number): { key: string; scope: RecordScope }[] {
  if (!canSetScope(myRole)) return [];
  return roles
    .filter((r) => !r.scope && r.rank < 100 && r.rank < myRank && !(myRank < 100 && r.key === myRole))
    .map((r) => ({ key: r.key, scope: defaultScope(r) }));
}
