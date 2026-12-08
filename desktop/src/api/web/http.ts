// HTTP веб-версии: вход через Supabase Auth (GoTrue) и запросы к PostgREST от имени пользователя.
// Сессия хранится в localStorage этого браузера; access-токен живёт час и обновляется заранее, параллельные
// запросы ждут одно обновление (refresh-токен одноразовый). Тексты ошибок — те же, что у ядра (cloud/error.rs).

import { config } from "./config";

export interface WebUser {
  id: string;
  email: string;
  newEmail: string | null;
  confirmed: boolean;
  name: string;
}

export interface WebSession {
  access: string;
  refresh: string;
  /** Время истечения access-токена, мс с эпохи. */
  expiresAt: number;
  user: WebUser;
}

export class WebError extends Error {
  code: string;
  status: number;
  constructor(message: string, code = "", status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const KEY = "customers.web.session";
export const SESSION_EXPIRED = "Сессия завершена. Войдите снова.";
const NETWORK = "Нет соединения с сервером. Проверьте интернет и повторите.";

let session: WebSession | null = null;
let loaded = false;
let refreshing: Promise<WebSession> | null = null;
let onExpired: ((reason: string) => void) | null = null;

/** Что делать, когда сессию не удалось продлить (интерфейс возвращается ко входу). */
export function onSessionExpired(f: ((reason: string) => void) | null) {
  onExpired = f;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function currentSession(): WebSession | null {
  if (!loaded) {
    loaded = true;
    try {
      const raw = storage()?.getItem(KEY);
      const s = raw ? (JSON.parse(raw) as WebSession) : null;
      session = s && s.access && s.refresh && s.user?.id ? s : null;
    } catch {
      session = null;
    }
  }
  return session;
}

function saveSession(s: WebSession | null) {
  session = s;
  loaded = true;
  if (s) storage()?.setItem(KEY, JSON.stringify(s));
  else storage()?.removeItem(KEY);
}

/** Сброс состояния модуля (тесты). */
export function resetHttpForTests() {
  session = null;
  loaded = false;
  refreshing = null;
  onExpired = null;
}

/** Ответ Auth → текст для человека (как `CloudError::from_auth` в ядре). */
export function authError(status: number, body: unknown): WebError {
  const o = (body ?? {}) as Record<string, unknown>;
  const s = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : "");
  const code = s("error_code") || s("error");
  const msg = s("msg") || s("error_description") || s("message");
  const BAD_LOGIN = "Неверный адрес почты или пароль.";
  const known: Record<string, string> = {
    invalid_credentials: "Неверный адрес почты или пароль.",
    email_not_confirmed: "Адрес почты ещё не подтверждён. Введите код из письма.",
    email_address_invalid: "Проверьте адрес электронной почты.",
    validation_failed: "Проверьте адрес электронной почты.",
    over_email_send_rate_limit: "Слишком много попыток. Подождите немного и повторите.",
    over_request_rate_limit: "Слишком много попыток. Подождите немного и повторите.",
    weak_password: "Пароль: не короче 8 символов, строчные и заглавные буквы и цифры.",
    email_exists: "Этот адрес уже используется другой учётной записью.",
    user_already_exists: "Этот адрес уже используется другой учётной записью.",
    conflict: "Этот адрес уже используется другой учётной записью.",
    otp_expired: "Код неверный или устарел. Запросите новое письмо.",
    otp_disabled: "Код неверный или устарел. Запросите новое письмо.",
    same_password: "Новый пароль совпадает с текущим.",
    reauthentication_needed: "Введите пароль ещё раз.",
  };
  if (code === "invalid_grant" && msg.toLowerCase().includes("credentials")) return new WebError(BAD_LOGIN, code, status);
  const text = known[code];
  if (text) return new WebError(text, code, status);
  if (["refresh_token_not_found", "refresh_token_already_used", "session_not_found", "session_expired", "user_not_found", "bad_jwt", "no_authorization"].includes(code)) {
    return new WebError(SESSION_EXPIRED, "session_expired", status);
  }
  if (status === 429) return new WebError("Слишком много попыток. Подождите немного и повторите.", "rate_limited", status);
  if (msg.includes("hook")) return new WebError("Не удалось отправить письмо: почтовый сервис недоступен или исчерпан лимит. Попробуйте позже.", "mail_unavailable", status);
  if (status === 401) return new WebError(SESSION_EXPIRED, "session_expired", status);
  return new WebError(msg ? `Ошибка сервера: ${msg.slice(0, 200)}` : `Ошибка сервера: HTTP ${status}`, code, status);
}

async function send(path: string, init: RequestInit & { token?: string }): Promise<Response> {
  const { url, anonKey } = config();
  const headers = new Headers(init.headers);
  headers.set("apikey", anonKey);
  if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
  if (init.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  try {
    return await fetch(url + path, { ...init, headers });
  } catch {
    throw new WebError(NETWORK, "network");
  }
}

async function json(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function userFrom(u: Record<string, unknown>): WebUser {
  const meta = (u.user_metadata ?? {}) as Record<string, unknown>;
  const email = typeof u.email === "string" ? u.email : "";
  const name = [meta.display_name, meta.username, meta.name].find((v) => typeof v === "string" && v.trim()) as string | undefined;
  return {
    id: String(u.id ?? ""),
    email,
    newEmail: typeof u.new_email === "string" && u.new_email ? u.new_email : null,
    confirmed: Boolean(u.email_confirmed_at ?? u.confirmed_at),
    name: name?.trim() || email.split("@")[0] || "Пользователь",
  };
}

export function take(data: unknown): WebSession {
  const o = (data ?? {}) as Record<string, unknown>;
  if (typeof o.access_token !== "string" || typeof o.refresh_token !== "string" || !o.user) {
    throw new WebError("Ошибка сервера: ответ входа без токена.", "server");
  }
  const expiresIn = typeof o.expires_in === "number" ? o.expires_in : 3600;
  const s: WebSession = { access: o.access_token, refresh: o.refresh_token, expiresAt: Date.now() + expiresIn * 1000, user: userFrom(o.user as Record<string, unknown>) };
  saveSession(s);
  return s;
}

export function validEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new WebError("Проверьте адрес электронной почты.", "invalid_email");
  return email;
}

/** Запрос к Supabase Auth (`path` — после `/auth/v1`); ошибка — текстом для человека. */
export async function auth<T = unknown>(method: string, path: string, body?: unknown, bearer?: string): Promise<T> {
  const res = await send(`/auth/v1${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), token: bearer });
  const data = await json(res);
  if (!res.ok) throw authError(res.status, data);
  return data as T;
}

/** Запрос к Auth от имени пользователя (`/user`, `/logout`): токен обновляется заранее, 401 — один повтор. */
export async function authAs<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  try {
    return await auth<T>(method, path, body, await token());
  } catch (e) {
    if (e instanceof WebError && e.status === 401) return auth<T>(method, path, body, (await refresh()).access);
    throw e;
  }
}

/** Вызов Edge Function (`/functions/v1/<name>`). Ответ — JSON как есть, вместе с кодом ответа. */
export async function edge(name: string, body: unknown, withUser = false): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await send(`/functions/v1/${name}`, { method: "POST", body: JSON.stringify(body), token: withUser ? await token() : undefined });
  const data = await json(res);
  return { status: res.status, data: (data && typeof data === "object" ? data : {}) as Record<string, unknown> };
}

/** Сессия по токенам из ссылки письма (фрагмент адреса после перехода): пользователь берётся с сервера. */
export async function sessionFromTokens(access: string, refreshToken: string, expiresIn: number): Promise<WebSession> {
  const user = await auth<Record<string, unknown>>("GET", "/user", undefined, access);
  return take({ access_token: access, refresh_token: refreshToken, expires_in: expiresIn, user });
}

/** Свежие данные пользователя (подтверждение почты, новый адрес). */
export async function reloadUser(): Promise<WebSession | null> {
  const u = await authAs<Record<string, unknown>>("GET", "/user");
  const s = currentSession();
  if (!s) return null;
  const next = { ...s, user: { ...userFrom(u), name: s.user.name } };
  saveSession(next);
  return next;
}

/** Имя профиля, показанное в интерфейсе (после правки в настройках). */
export function setSessionName(name: string) {
  const s = currentSession();
  if (s) saveSession({ ...s, user: { ...s.user, name } });
}

/** Забыть сессию в браузере без запроса к серверу (удаление учётной записи, ссылка восстановления). */
export function dropSession() {
  saveSession(null);
}

export async function signIn(rawEmail: string, password: string): Promise<WebSession> {
  const email = validEmail(rawEmail);
  if (!password) throw new WebError("Неверный адрес почты или пароль.", "invalid_credentials");
  const res = await send("/auth/v1/token?grant_type=password", { method: "POST", body: JSON.stringify({ email, password }) });
  const data = await json(res);
  if (!res.ok) throw authError(res.status, data);
  return take(data);
}

/** Выход: сессия отзывается на сервере (если есть сеть) и всегда удаляется из браузера. */
export async function signOut(): Promise<void> {
  const s = currentSession();
  saveSession(null);
  if (s) await send("/auth/v1/logout?scope=local", { method: "POST", token: s.access }).catch(() => undefined);
}

function expire(reason = SESSION_EXPIRED): never {
  saveSession(null);
  onExpired?.(reason);
  throw new WebError(reason, "session_expired", 401);
}

export async function refresh(): Promise<WebSession> {
  const before = currentSession();
  if (!before) expire();
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const res = await send("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: JSON.stringify({ refresh_token: before.refresh }) });
      const data = await json(res);
      if (!res.ok) {
        const e = authError(res.status, data);
        if (e.code === "session_expired" || res.status === 400 || res.status === 401) expire();
        throw e;
      }
      return take(data);
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/** Действующий access-токен: обновляется за минуту до истечения. */
export async function token(): Promise<string> {
  const s = currentSession();
  if (!s) expire();
  if (s.expiresAt - Date.now() > 60_000) return s.access;
  return (await refresh()).access;
}

/** Ошибка PostgREST → текст для человека. */
export function restError(status: number, body: unknown): WebError {
  const o = (body ?? {}) as Record<string, unknown>;
  const code = typeof o.code === "string" ? o.code : "";
  const msg = typeof o.message === "string" ? o.message : "";
  if (code === "42501" || status === 403) {
    if (msg.includes("not a member")) return new WebError("Вы больше не участник этого рабочего пространства.", "not_member", status);
    return new WebError("Недостаточно прав.", "forbidden", status);
  }
  if (code === "PGRST301" || code === "PGRST303" || status === 401) return new WebError(SESSION_EXPIRED, "session_expired", status);
  if (code === "57014") return new WebError("Сервер не успел ответить. Уточните поиск или фильтр.", "timeout", status);
  return new WebError(msg ? `Ошибка сервера: ${msg.slice(0, 200)}` : `Ошибка сервера: HTTP ${status}`, code, status);
}

export interface RestResult<T> {
  data: T;
  /** Всего строк по `Content-Range` (при `Prefer: count=…`). */
  total: number | null;
}

/** Запрос к PostgREST (`path` — после `/rest/v1/`). 401 один раз повторяется с обновлённым токеном. */
export async function rest<T = unknown>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<RestResult<T>> {
  const init = { method, headers, body: body === undefined ? undefined : JSON.stringify(body) };
  let res = await send(`/rest/v1/${path}`, { ...init, token: await token() });
  if (res.status === 401) res = await send(`/rest/v1/${path}`, { ...init, token: (await refresh()).access });
  const data = await json(res);
  if (!res.ok) {
    const e = restError(res.status, data);
    if (e.code === "session_expired") expire();
    throw e;
  }
  const range = res.headers.get("Content-Range");
  const total = range && range.includes("/") ? Number(range.split("/")[1]) : NaN;
  return { data: data as T, total: Number.isFinite(total) ? total : null };
}

export const rpc = async <T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> => (await rest<T>("POST", `rpc/${name}`, args)).data;
