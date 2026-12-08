// Веб-слой (ADR-109) без сервера: перевод запросов в PostgREST, проверка конфигурации, ключи дубликатов,
// обновление сессии и форма операций crm_push. Проверка на настоящем стенде — stack.test.ts (CI cloud.yml).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkConfig, setConfig } from "./config";
import { listParams, phoneDigits, quote } from "./query";
import { entity, ENTITIES } from "./schema";
import { keys, name, phone, domain, email } from "./dedupe";
import { currentSession, refresh, resetHttpForTests, rest, signIn } from "./http";

const WS = "11111111-1111-4111-8111-111111111111";
const ME = "22222222-2222-4222-8222-222222222222";
const and = (p: URLSearchParams) => p.get("and") ?? "";

describe("запрос списка → PostgREST", () => {
  const companies = entity("companies");

  it("всегда ограничивает выбранным Workspace и неудалёнными записями", () => {
    const p = listParams(companies, {}, WS, ME);
    expect(and(p)).toBe(`(workspace_id.eq."${WS}",deleted_at.is.null,archived_at.is.null)`);
    expect(p.get("order")).toBe("updated_at.desc,id.asc");
    expect(p.get("limit")).toBe("500");
    expect(listParams(companies, { deleted: true, archived: true }, WS, ME).get("and")).toBe(`(workspace_id.eq."${WS}",deleted_at.not.is.null)`);
  });

  it("значения фильтров не могут изменить запрос: кавычки и спецсимволы экранируются", () => {
    const evil = `x",workspace_id.neq."0`;
    const p = listParams(companies, { filters: [{ field: "name", op: "eq", value: evil }] }, WS, ME);
    expect(and(p)).toContain(`name.eq."x\\",workspace_id.neq.\\"0"`);
    expect(quote('a\\b"c')).toBe('"a\\\\b\\"c"');
  });

  it("неизвестное поле или условие отклоняется, а не подставляется в запрос", () => {
    expect(() => listParams(companies, { filters: [{ field: "workspace_id),or(id", op: "eq", value: 1 }] }, WS, ME)).toThrow("Неизвестное поле фильтра");
    expect(() => listParams(companies, { filters: [{ field: "name", op: "like", value: 1 }] }, WS, ME)).toThrow("Неизвестное условие");
    expect(() => listParams(companies, { sort: [{ field: "nope", dir: "asc" }] }, WS, ME)).toThrow("Неизвестное поле сортировки");
  });

  it("условия как в ядре: $me, ne, in, пусто, содержит", () => {
    const p = listParams(companies, {
      filters: [
        { field: "owner_id", op: "eq", value: "$me" },
        { field: "industry", op: "ne", value: "IT" },
        { field: "size_range", op: "in", value: [] },
        { field: "phones", op: "empty" },
        { field: "website", op: "not_empty" },
        { field: "name", op: "contains", value: "50%_off*" },
      ],
    }, WS, ME);
    const s = and(p);
    expect(s).toContain(`owner_id.eq."${ME}"`);
    expect(s).toContain(`or(industry.is.null,industry.neq."IT")`);
    expect(s).toContain("id.is.null"); // пустой список ничего не находит
    expect(s).toContain("or(phones.is.null,phones.eq.{})");
    expect(s).toContain(`and(website.not.is.null,website.neq."")`);
    expect(s).toContain(`name.ilike."*50\\\\%\\\\_off*"`);
  });

  it("поиск на сервере с search_text (W2): подстрока по всем полям, телефон — ещё и цифрами", () => {
    expect(and(listParams(companies, { search: " Ромашка " }, WS, ME))).toContain(`search_text.ilike."*Ромашка*"`);
    const phoneSearch = and(listParams(entity("contacts"), { search: "916 12-3" }, WS, ME));
    expect(phoneSearch).toContain(`or(search_text.ilike."*916 12-3*",search_text.ilike."*916123*")`);
    expect(and(listParams(companies, { search: "50%_off" }, WS, ME))).toContain(`search_text.ilike."*50\\\\%\\\\_off*"`);
    expect(phoneDigits("+7 (916)")).toBe("7916");
    expect(phoneDigits("12")).toBeNull();
    expect(phoneDigits("916123")).toBeNull(); // уже только цифры — второе условие не нужно
    // У сущностей без search_text — поля поиска по отдельности.
    expect(and(listParams(entity("notes"), { search: "звонок" }, WS, ME))).toContain(`body.ilike."*звонок*"`);
  });

  it("поиск на старом сервере без search_text: текст — подстрокой, телефоны и почта — точным элементом", () => {
    const s = and(listParams(companies, { search: " Ромашка " }, WS, ME, new Date(), true, false));
    expect(s).toContain(`name.ilike."*Ромашка*"`);
    expect(s).toContain(`phones.cs.{"Ромашка"}`);
    expect(s).not.toContain("search_text");
  });

  it("сортировка: пустые в конце, затем порядок по умолчанию; лимит не больше 5000", () => {
    const p = listParams(entity("pipeline_stages"), { sort: [{ field: "name", dir: "desc" }], limit: 99999, offset: 40 }, WS, ME);
    expect(p.get("order")).toBe("name.desc.nullslast,position.asc,id.asc");
    expect(p.get("limit")).toBe("5000");
    expect(p.get("offset")).toBe("40");
  });

  it("сегодня и просроченные задачи считаются в часовом поясе браузера", () => {
    const now = new Date(2026, 11, 8, 15, 0);
    const s = and(listParams(entity("tasks"), { filters: [{ field: "due_at", op: "overdue" }] }, WS, ME, now));
    expect(s).toContain(`due_at.lt."${now.toISOString()}"`);
    expect(s).toContain(`status.not.in.("done","cancelled")`);
    const today = and(listParams(entity("tasks"), { filters: [{ field: "due_at", op: "today" }] }, WS, ME, now));
    expect(today).toContain(`due_at.gte."${new Date(2026, 11, 8).toISOString()}"`);
    expect(today).toContain(`due_at.lt."${new Date(2026, 11, 9).toISOString()}"`);
  });

  it("схема получена из ядра и содержит все таблицы CRM", () => {
    expect(ENTITIES.map((e) => e.table)).toEqual(expect.arrayContaining(["companies", "contacts", "deals", "tasks", "activities", "collections"]));
    expect(entity("contacts").fields.full_name?.writable).toBe(false);
  });
});

describe("config.json", () => {
  const jwt = (role: string) => `x.${btoa(JSON.stringify({ role })).replace(/=+$/, "")}.y`;
  it("принимает https и localhost, отклоняет http и секретные ключи", () => {
    expect(checkConfig({ url: "https://abc.supabase.co/", anonKey: "sb_publishable_1" }).url).toBe("https://abc.supabase.co");
    expect(checkConfig({ url: "http://127.0.0.1:1420/backend", anonKey: jwt("anon") }).url).toBe("http://127.0.0.1:1420/backend");
    expect(() => checkConfig({ url: "http://crm.example.com", anonKey: "k" })).toThrow("https://");
    expect(() => checkConfig({ url: "https://crm.example.com", anonKey: jwt("service_role") })).toThrow("секретный ключ");
    expect(() => checkConfig({ url: "https://crm.example.com", anonKey: ["sb", "secret", "1"].join("_") })).toThrow("секретный ключ");
    expect(() => checkConfig({ url: "https://u:p@crm.example.com", anonKey: "k" })).toThrow("логин");
    expect(() => checkConfig({})).toThrow("адрес сервера");
  });
});

describe("ключи дубликатов — как workspace/dedupe.rs", () => {
  it("нормализует телефоны, почту, домены и названия", () => {
    expect(phone("8 (999) 123-45-67")).toBe("+79991234567");
    expect(phone("+7 999 123 45 67")).toBe("+79991234567");
    expect(phone("9991234567")).toBe("+79991234567");
    expect(phone("12")).toBeNull();
    expect(email(" Info@Romashka.RU ")).toBe("info@romashka.ru");
    expect(domain("https://www.Romashka.ru/contacts?x=1")).toBe("romashka.ru");
    expect(name("ООО «Ромашка»")).toBe("ромашка");
    expect(name('"Ромашка", ООО')).toBe("ромашка");
  });
  it("ключи компании без бесплатной почты и ключи контакта", () => {
    expect(keys("companies", { name: "ООО Ромашка", website: "romashka.ru", inn: "7701234567", emails: ["boss@gmail.com", "sale@romashka.ru"], phones: ["8 999 123 45 67"] }))
      .toEqual(["phone:+79991234567", "domain:romashka.ru", "inn:7701234567", "name:ромашка"]);
    expect(keys("contacts", { first_name: "Анна", last_name: "Ли", emails: ["A@x.ru"], company_id: "c1" })).toEqual(["email:a@x.ru", "name:анна ли:c1"]);
  });
});

// ---------------------------------------------------------------- HTTP: сессия и обновление токена

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
function server(replies: Reply[]) {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const r = replies.shift() ?? { status: 500, body: { message: "нет ответа" } };
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  });
  vi.stubGlobal("fetch", fetchMock);
  return seen;
}
const token = (access: string, refreshToken: string, expires = 3600) => ({
  access_token: access, refresh_token: refreshToken, expires_in: expires, user: { id: ME, email: "me@example.com", email_confirmed_at: "2026-01-01", user_metadata: { username: "Макс" } },
});
const header = (init: RequestInit, k: string) => new Headers(init.headers).get(k);

describe("HTTP веб-версии", () => {
  beforeEach(() => {
    localStorage.clear();
    resetHttpForTests();
    setConfig({ url: "https://api.example.com", anonKey: "sb_publishable_test" });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("вход сохраняет сессию; запросы идут с публичным ключом и токеном пользователя", async () => {
    const seen = server([{ status: 200, body: token("a1", "r1") }, { status: 200, body: [], headers: { "Content-Range": "0-0/42" } }]);
    const s = await signIn(" ME@example.com ", "Passw0rd");
    expect(s.user.name).toBe("Макс");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ email: "me@example.com", password: "Passw0rd" });
    const r = await rest("GET", "companies?select=*", undefined, { Prefer: "count=exact" });
    expect(r.total).toBe(42);
    expect(seen[1]!.url).toBe("https://api.example.com/rest/v1/companies?select=*");
    expect(header(seen[1]!.init, "apikey")).toBe("sb_publishable_test");
    expect(header(seen[1]!.init, "Authorization")).toBe("Bearer a1");
    expect(JSON.parse(localStorage.getItem("customers.web.session")!).access).toBe("a1");
  });

  it("неверный пароль — понятный текст, сессии нет", async () => {
    server([{ status: 400, body: { error_code: "invalid_credentials", msg: "Invalid login credentials" } }]);
    await expect(signIn("me@example.com", "x")).rejects.toThrow("Неверный адрес почты или пароль.");
    expect(currentSession()).toBeNull();
  });

  it("истекающий токен обновляется один раз для параллельных запросов", async () => {
    const seen = server([{ status: 200, body: token("a1", "r1", 30) }, { status: 200, body: token("a2", "r2") }, { status: 200, body: [] }, { status: 200, body: [] }]);
    await signIn("me@example.com", "Passw0rd");
    await Promise.all([rest("GET", "a"), rest("GET", "b")]);
    const refreshes = seen.filter((s) => s.url.includes("grant_type=refresh_token"));
    expect(refreshes).toHaveLength(1);
    expect(seen.slice(2).map((s) => header(s.init, "Authorization"))).toEqual(["Bearer a2", "Bearer a2"]);
  });

  it("отозванная сессия: выход и сообщение «Сессия завершена»", async () => {
    server([{ status: 200, body: token("a1", "r1") }, { status: 401, body: {} }, { status: 400, body: { error_code: "refresh_token_not_found" } }]);
    await signIn("me@example.com", "Passw0rd");
    await expect(rest("GET", "companies")).rejects.toThrow("Сессия завершена");
    expect(currentSession()).toBeNull();
    await expect(refresh()).rejects.toThrow("Сессия завершена");
  });

  it("отказ RLS — «Недостаточно прав.»", async () => {
    server([{ status: 200, body: token("a1", "r1") }, { status: 403, body: { code: "42501", message: "permission denied for table companies" } }]);
    await signIn("me@example.com", "Passw0rd");
    await expect(rest("GET", "companies")).rejects.toThrow("Недостаточно прав.");
  });
});
