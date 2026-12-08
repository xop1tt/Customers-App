// Ключи дедупликации компаний и контактов — те же, что `workspace/dedupe.rs` в ядре (поле `dedupe_keys`):
// запись из браузера и с компьютера находит одни и те же дубликаты.

const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "mail.ru", "bk.ru", "list.ru", "inbox.ru", "internet.ru", "yandex.ru", "ya.ru",
  "rambler.ru", "outlook.com", "hotmail.com", "yahoo.com", "icloud.com", "proton.me", "protonmail.com",
]);
const LEGAL_FORMS = new Set(["ооо", "оао", "зао", "пао", "ао", "ип", "нко", "llc", "ltd", "inc", "gmbh", "corp"]);

export function phone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  let d: string;
  if (digits.length === 11 && digits.startsWith("8")) d = `7${digits.slice(1)}`;
  else if (digits.length === 10 && digits.startsWith("9")) d = `7${digits}`;
  else if (digits.length >= 7 && digits.length <= 15) d = digits;
  else return null;
  return `+${d}`;
}

export function email(raw: string): string | null {
  const e = raw.trim().replace(/^(mailto:)+/, "").toLowerCase();
  const at = e.indexOf("@");
  if (at < 0) return null;
  const user = e.slice(0, at);
  const host = e.slice(at + 1);
  return user && host.includes(".") && !/\s/.test(host) ? e : null;
}

export function domain(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  const parts = s.split("://");
  const rest = parts[parts.length - 1] ?? s;
  const host = (rest.split(/[/?#]/)[0] ?? "").split(":")[0]!.replace(/^(www\.)+/, "");
  return host.includes(".") && host.length <= 253 && !/\s/.test(host) ? host : null;
}

export function name(raw: string): string | null {
  const lower = raw.toLowerCase().replace(/ё/g, "е");
  const words = lower.split(/[^\p{L}\p{N}]+/u).filter((w) => w && !LEGAL_FORMS.has(w));
  const n = words.join(" ");
  return [...n].length >= 2 ? n : null;
}

const strings = (row: Record<string, unknown>, key: string): string[] =>
  Array.isArray(row[key]) ? (row[key] as unknown[]).filter((v): v is string => typeof v === "string") : [];
const text = (row: Record<string, unknown>, key: string): string => (typeof row[key] === "string" ? (row[key] as string) : "");

export function keys(table: string, row: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (k: string) => {
    if (!out.includes(k) && out.length < 50) out.push(k);
  };
  for (const p of strings(row, "phones").map(phone)) if (p) add(`phone:${p}`);
  if (table === "companies") {
    for (const d of [text(row, "domain"), text(row, "website")].map(domain)) if (d) add(`domain:${d}`);
    for (const e of strings(row, "emails").map(email)) {
      if (!e) continue;
      const host = e.split("@")[1] ?? "";
      if (!FREE_MAIL.has(host)) add(`domain:${host}`);
    }
    const inn = text(row, "inn").trim();
    if (inn) add(`inn:${inn}`);
    const n = name(text(row, "name"));
    if (n) add(`name:${n}`);
  } else if (table === "contacts") {
    for (const e of strings(row, "emails").map(email)) if (e) add(`email:${e}`);
    const n = name(`${text(row, "first_name")} ${text(row, "last_name")}`);
    if (n) add(`name:${n}:${text(row, "company_id")}`);
  }
  return out;
}
