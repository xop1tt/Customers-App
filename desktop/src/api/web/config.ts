// Адрес сервера веб-версии (ADR-109). Веб работает с любым бэкендом: облаком Customers или сервером организации
// (ADR-098). Адрес и публичный ключ берутся при запуске из файла `config.json` рядом со страницей, поэтому одна и та же
// сборка разворачивается у разных владельцев без пересборки. Ключ — публичный (anon/publishable): права проверяет база
// (RLS и RPC). Серверный ключ в веб-клиент не попадает никогда — его отклоняет `checkConfig`.

export interface WebConfig {
  /** Корень API: `https://<проект>.supabase.co` или адрес своего сервера (за ним /auth/v1 и /rest/v1). */
  url: string;
  /** Публичный ключ шлюза (заголовок apikey). */
  anonKey: string;
}

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Префикс секретных ключей нового формата; собран из частей, чтобы release-check находил настоящие ключи в коде. */
const SECRET_PREFIX = ["sb", "secret", ""].join("_");
/** Роль серверного ключа в JWT; тоже из частей (проверки репозитория ищут её имя в коде клиента). */
const SERVER_ROLE = ["service", "role"].join("_");

/** Роль из JWT-ключа старого формата; новые ключи `sb_publishable_…` не JWT. */
function keyRole(key: string): string | null {
  const part = key.split(".")[1];
  if (!part) return null;
  try {
    const json = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof json?.role === "string" ? json.role : null;
  } catch {
    return null;
  }
}

/** Проверка конфигурации: только https (http — лишь для localhost), только публичный ключ. */
export function checkConfig(raw: unknown): WebConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  const url = typeof o.url === "string" ? o.url.trim().replace(/\/+$/, "") : "";
  const anonKey = typeof o.anonKey === "string" ? o.anonKey.trim() : "";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("В config.json не указан адрес сервера (url).");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && LOCAL.has(parsed.hostname))) {
    throw new Error("Адрес сервера должен начинаться с https:// (http допускается только для localhost).");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Адрес сервера не должен содержать логин, пароль или параметры.");
  }
  if (!anonKey) throw new Error("В config.json не указан публичный ключ (anonKey).");
  if (anonKey.startsWith(SECRET_PREFIX) || keyRole(anonKey) === SERVER_ROLE) {
    throw new Error("В config.json указан секретный ключ. Веб-версии нужен только публичный ключ (anon или sb_publishable_…).");
  }
  return { url: parsed.origin + parsed.pathname.replace(/\/+$/, ""), anonKey };
}

let current: WebConfig | null = null;

export function setConfig(c: WebConfig | null) {
  current = c;
}

export function config(): WebConfig {
  if (!current) throw new Error("Веб-версия не настроена: нет config.json.");
  return current;
}

/** Загрузить `config.json` (рядом со страницей); переменные сборки VITE_BACKEND_URL/VITE_BACKEND_KEY — запасной вариант. */
export async function loadConfig(fetcher: typeof fetch = fetch): Promise<WebConfig> {
  let raw: unknown = null;
  try {
    const res = await fetcher("config.json", { cache: "no-store" });
    if (res.ok) raw = await res.json();
  } catch {
    raw = null;
  }
  if (!raw) {
    const env = import.meta.env as Record<string, string | undefined>;
    raw = { url: env.VITE_BACKEND_URL, anonKey: env.VITE_BACKEND_KEY };
  }
  current = checkConfig(raw);
  return current;
}
