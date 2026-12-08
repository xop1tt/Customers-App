// Веб-версия, пакеты W3–W4 без сервера: проверки учётной записи, ссылки из писем и приглашений, сообщения чата,
// чтение и запись CSV/XLSX, импорт (сопоставление колонок, суммы), идентификатор связи сделки и контакта.
// На настоящем стенде те же команды проверяет stack.test.ts.

import { afterEach, describe, expect, it, vi } from "vitest";
import { handleLinkFragment, otpCode, passwordProblem, checkedName } from "./account";
import { setConfig } from "./config";
import { currentSession, resetHttpForTests } from "./http";
import { checkChatPost, inviteLink, inviteToken } from "./team";
import { amount, dealContactId, fromBase64, suggest, toBase64 } from "./files";
import { columnName, csvEscape, parseCsv, parseTable, toCsv, toXlsx, decode, type Sheet } from "./tabular";
import { crc32, unzip, zip } from "./zip";
import { settingsAvailable, moduleAvailable, aiAvailable } from "../../lib/webScope";

describe("учётная запись (W3)", () => {
  it("правила пароля и кода — как в ядре", () => {
    expect(passwordProblem("Abcdefg1")).toBeNull();
    expect(passwordProblem("abc")).toBe("В пароле нужно: не короче 8 символов, заглавная буква, цифра.");
    expect(passwordProblem("Aa1".repeat(30))).toContain("72");
    expect(otpCode(" 123-456 ")).toBe("123456");
    expect(() => otpCode("12345")).toThrow("Код неверный");
    expect(checkedName("  Анна ")).toBe("Анна");
    expect(() => checkedName(" ")).toThrow("Введите имя");
    expect(() => checkedName("x".repeat(41))).toThrow("40");
  });

  afterEach(() => {
    resetHttpForTests();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("ссылка из письма открывает сессию; восстановление ведёт к новому паролю; ошибка — понятным текстом", async () => {
    setConfig({ url: "https://x.supabase.co", anonKey: "anon" });
    const fetch = vi.fn(async () => new Response(JSON.stringify({ id: "u1", email: "a@b.ru", email_confirmed_at: "2026-12-08", user_metadata: { display_name: "Аня" } }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    expect(await handleLinkFragment("#access_token=AT&refresh_token=RT&expires_in=3600&type=signup")).toEqual({ kind: "signedIn", type: "signup" });
    expect(currentSession()?.user.name).toBe("Аня");
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://x.supabase.co/auth/v1/user");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer AT");
    expect(await handleLinkFragment("#access_token=AT&refresh_token=RT&type=recovery")).toEqual({ kind: "newPassword" });
    expect(await handleLinkFragment("#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid")).toEqual({ kind: "error", message: "Ссылка неверная или устарела. Запросите новое письмо." });
    expect(await handleLinkFragment("#message=Confirmation+link+accepted")).toMatchObject({ kind: "message" });
    expect(await handleLinkFragment("#section-2")).toEqual({ kind: "none" });
  });
});

describe("приглашения и чат (W3–W4)", () => {
  it("код приглашения из ссылки приложения, веб-ссылки или как есть", () => {
    expect(inviteToken("leadgenerator://invite?token=abc123")).toBe("abc123");
    expect(inviteToken("https://crm.example.ru/?invite=abc%2B1")).toBe("abc+1");
    expect(inviteToken("  abc123 ")).toBe("abc123");
    expect(inviteLink("https://crm.example.ru/", "t+1")).toBe("https://crm.example.ru/?invite=t%2B1");
  });

  it("сообщение с карточками проверяется до отправки, как в ядре", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    expect(() => checkChatPost({ p_body: "", p_attachments: [] })).toThrow("от 1 до 4000");
    expect(() => checkChatPost({ p_body: "", p_attachments: [{ type: "deal", id }] })).not.toThrow();
    expect(() => checkChatPost({ p_body: "x", p_attachments: [{ type: "lead", id }] })).toThrow("Неверная карточка");
    expect(() => checkChatPost({ p_body: "x", p_attachments: Array(11).fill({ type: "deal", id }) })).toThrow("до 10");
  });
});

describe("разделы веб-версии (W3)", () => {
  it("в вебе только CRM, команда и настройки учётной записи и оформления", () => {
    expect(moduleAvailable("search", true)).toBe(false);
    expect(moduleAvailable("crm", true) && moduleAvailable("team", true)).toBe(true);
    expect(["account", "appearance"].every((s) => settingsAvailable(s as never, true))).toBe(true);
    for (const s of ["system", "updates", "search", "sources", "data", "ai", "outreach", "reports", "exclusions", "notifications"]) expect(settingsAvailable(s as never, true)).toBe(false);
    expect(aiAvailable(true)).toBe(false);
    // В приложении ничего не скрывается.
    expect(moduleAvailable("search", false) && settingsAvailable("data", false) && aiAvailable(false)).toBe(true);
  });
});

describe("таблицы и ZIP (W4)", () => {
  it("CSV: кавычки, переводы строк, разделитель по первой строке, кодировки", () => {
    expect(parseCsv('a;b\r\n"x;1";"с ""кавычкой""\nи строкой"\n')).toEqual([["a", "b"], ["x;1", 'с "кавычкой"\nи строкой']]);
    expect(parseCsv("a,b\n1,2")).toEqual([["a", "b"], ["1", "2"]]);
    expect(decode(new Uint8Array([0xc8, 0xcd, 0xcd]))).toBe("ИНН"); // Windows-1251
    expect(decode(new Uint8Array([0xff, 0xfe, 0x41, 0x00]))).toBe("A");
  });

  it("ячейки-формулы обезврежены, телефоны — нет", () => {
    expect(csvEscape("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvEscape("+7 (843) 212-48-90")).toBe("+7 (843) 212-48-90");
    expect(csvEscape("a;b")).toBe('"a;b"');
    const sheet: Sheet = { name: "Компании", headers: ["Компания", "Телефон", "Сумма"], rows: [[{ t: "text", v: "Ромашка" }, { t: "text", v: "+7 1, 8 2" }, { t: "num", v: 10.5 }]], lang: "ru" };
    expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(toCsv(sheet))).toBe("﻿Компания;Телефон;Сумма\r\nРомашка;\"+7 1, 8 2\";10,5\r\n");
  });

  it("ZIP: запись и чтение, CRC, предел распакованного объёма", async () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    const body = new TextEncoder().encode("привет ".repeat(1000));
    const z = await zip([["a.txt", body], ["b.txt", new Uint8Array([1, 2, 3])]]);
    const files = await unzip(z, () => true, 1 << 20);
    expect(new TextDecoder().decode(files.get("a.txt"))).toBe("привет ".repeat(1000));
    expect([...files.get("b.txt")!]).toEqual([1, 2, 3]);
    await expect(unzip(z, () => true, 100)).rejects.toMatchObject({ problem: "too_big" });
    await expect(unzip(new Uint8Array([1, 2, 3]), () => true, 100)).rejects.toMatchObject({ problem: "corrupt" });
    // Архив занижает размеры распакованного: предел считается по настоящему объёму, а не по заявленному.
    const big = new Uint8Array(3000).fill(65);
    const lying = await zip([["a.txt", big], ["b.txt", big]]);
    const view = new DataView(lying.buffer, lying.byteOffset, lying.byteLength);
    for (let i = 0; i + 4 <= lying.length; i++) if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, 10, true);
    await expect(unzip(lying, () => true, 5000)).rejects.toMatchObject({ problem: "too_big" });
    expect((await unzip(lying, () => true, 6000)).size).toBe(2);
  });

  it("книга Excel, записанная экспортом, читается импортом: заголовки, текст, числа, даты", async () => {
    const sheet: Sheet = {
      name: "Сделки", lang: "ru", headers: ["Сделка", "Сумма", "Ожидаемое закрытие"],
      rows: [[{ t: "text", v: "Сайт <&>" }, { t: "num", v: 120000 }, { t: "date", y: 2026, m: 12, d: 15 }], [{ t: "empty" }, { t: "num", v: 7701234567 }, { t: "empty" }]],
    };
    const t = await parseTable("deals.xlsx", await toXlsx(sheet));
    expect(t.headers).toEqual(["Сделка", "Сумма", "Ожидаемое закрытие"]);
    expect(t.rows[0]!.slice(0, 2)).toEqual(["Сайт <&>", "120000"]);
    expect(Number(t.rows[0]![2])).toBe(46371); // 15.12.2026 как число Excel
    expect(t.rows[1]).toEqual(["", "7701234567", ""]);
    expect(columnName(0) + columnName(25) + columnName(26) + columnName(701)).toBe("AZAAZZ");
  });

  it("пределы файла: размер, старый .xls, пустой файл", async () => {
    await expect(parseTable("a.xls", new Uint8Array([1]))).rejects.toThrow(".xls");
    await expect(parseTable("a.csv", new TextEncoder().encode(" ; \n"))).rejects.toThrow("нет данных");
    await expect(parseTable("a.csv", new Uint8Array(10 * 1024 * 1024 + 1))).rejects.toThrow("10 МБ");
  });
});

describe("импорт (W4)", () => {
  it("автосопоставление колонок — как в ядре: каждое поле одной колонке, длинное совпадение побеждает", () => {
    expect(suggest(["Название компании", "ИНН", "Телефон компании", "Контакт", "Телефон", "Почта", "Сумма сделки", "Комментарий", "???"]))
      .toEqual(["company.name", "company.inn", "company.phone", "contact.full_name", "contact.phone", "contact.email", "deal.amount", "note", null]);
  });

  it("суммы: пробелы, запятая, валюта; не число — null", () => {
    expect(amount("1 250 000,50 ₽")).toBe(1250000.5);
    expect(amount("1,250,000.5")).toBe(1250000.5);
    expect(amount("1.250,50")).toBe(1250.5); // десятичная запятая с точками-разделителями
    expect(amount("1.250.000")).toBeNull(); // неоднозначно — не число, строка получит предупреждение, а не искажённую сумму
    expect(amount("12,5")).toBe(12.5);
    expect(amount("договорная")).toBeNull();
  });

  it("base64 туда и обратно для больших файлов", () => {
    const b = new Uint8Array(200_000).map((_, i) => i % 251);
    expect(fromBase64(toBase64(b))).toEqual(b);
  });

  it("связь сделки и контакта получает тот же идентификатор, что в приложении", async () => {
    expect(await dealContactId("11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222")).toBe("cecbd645-eda2-51bc-b846-894e66ee7c85");
  });
});
