// Учётная запись в веб-версии (пакет W3, ADR-110): регистрация, подтверждение почты, восстановление и смена пароля,
// смена адреса, удаление учётной записи и ссылки из писем. Повторяет `cloud/auth.rs` ядра: те же проверки пароля и
// кода, тот же `email-gate` перед каждым письмом (без талона сервер письмо не отправит), те же тексты ошибок.
// Адрес возврата из писем — страница веб-версии (`redirectUrl`), его нужно добавить в Auth → Redirect URLs (W5).

import { auth, authAs, currentSession, dropSession, edge, reloadUser, sessionFromTokens, signIn, take, validEmail, WebError, type WebSession } from "./http";

export const PASSWORD_RULES = "Пароль: не короче 8 символов, строчные и заглавные буквы и цифры.";

/** Как `validation::password_problem` ядра. */
export function passwordProblem(p: string): string | null {
  const len = [...p].length;
  if (len > 72) return "Пароль не длиннее 72 символов.";
  const missing: string[] = [];
  if (len < 8) missing.push("не короче 8 символов");
  if (!/\p{Ll}/u.test(p)) missing.push("строчная буква");
  if (!/\p{Lu}/u.test(p)) missing.push("заглавная буква");
  if (!/\p{N}/u.test(p)) missing.push("цифра");
  return missing.length ? `В пароле нужно: ${missing.join(", ")}.` : null;
}

/** Код из письма: 6–10 цифр (пробелы и дефисы при вставке убираются). */
export function otpCode(raw: string): string {
  const digits = [...raw].filter((c) => /\p{N}/u.test(c)).join("");
  if (digits.length < 6 || digits.length > 10) throw new WebError("Код неверный или устарел. Запросите новое письмо.", "invalid_code");
  return digits;
}

/** Имя пользователя: 1–40 символов без управляющих (как `checked_name`). */
export function checkedName(raw: string): string {
  const name = raw.trim();
  const len = [...name].length;
  if (len === 0) throw new WebError("Введите имя пользователя.", "bad_name");
  if (len > 40) throw new WebError("Имя не должно быть длиннее 40 символов.", "bad_name");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) throw new WebError("В имени есть недопустимые символы.", "bad_name");
  return name;
}

const weak = (p: string) => {
  const problem = passwordProblem(p);
  if (problem) throw new WebError(problem, "weak_password");
};
const same = (a: string, b: string) => {
  if (a !== b) throw new WebError("Пароли не совпадают.", "passwords_differ");
};

/** Адрес возврата из писем: эта страница без параметров и фрагмента. */
export function redirectUrl(): string {
  if (typeof location === "undefined") return "";
  return `${location.origin}${location.pathname}`;
}
const redirectParam = () => encodeURIComponent(redirectUrl());

/** Разрешение на письмо от `email-gate` (лимиты устройства, IP и адреса). Отказ — понятный текст с ожиданием. */
async function gate(action: "signup" | "recovery" | "email_change", email: string, device: string) {
  const { status, data } = await edge("email-gate", { action, email, device_id: device });
  if (status >= 200 && status < 300) return;
  if (data.reason === "invalid_email") throw new WebError("Проверьте адрес электронной почты.", "invalid_email");
  if (typeof data.message === "string" && data.message) throw new WebError(data.message, "rate_limited", status);
  throw new WebError(`Ошибка сервера: HTTP ${status}`, "server", status);
}

/** Регистрация. `null` — вход выполнен сразу (подтверждение почты выключено), иначе адрес, на который ушёл код. */
export async function signUp(rawEmail: string, password: string, confirm: string, username: string, device: string): Promise<string | null> {
  same(password, confirm);
  const name = checkedName(username);
  const email = validEmail(rawEmail);
  weak(password);
  await gate("signup", email, device);
  const data = await auth<Record<string, unknown>>("POST", `/signup?redirect_to=${redirectParam()}`, {
    email, password, data: { display_name: name }, options: { email_redirect_to: redirectUrl() },
  });
  if (data && typeof data.access_token === "string") {
    take(data);
    return null;
  }
  return email;
}

export async function resendConfirmation(rawEmail: string, device: string) {
  const email = validEmail(rawEmail);
  await gate("signup", email, device);
  await auth("POST", "/resend", { type: "signup", email, options: { email_redirect_to: redirectUrl() } });
}

/** Подтверждение кодом из письма; `signup` и `recovery` открывают сессию. */
export async function verify(rawEmail: string, rawCode: string, kind: "signup" | "recovery" | "email_change"): Promise<WebSession | null> {
  const email = validEmail(rawEmail);
  const token = otpCode(rawCode);
  const data = await auth<Record<string, unknown>>("POST", "/verify", { type: kind, email, token });
  return data && typeof data.access_token === "string" ? take(data) : null;
}

export async function requestReset(rawEmail: string, device: string): Promise<string> {
  const email = validEmail(rawEmail);
  await gate("recovery", email, device);
  await auth("POST", `/recover?redirect_to=${redirectParam()}`, { email });
  return email;
}

/** Новый пароль для вошедшего пользователя; остальные сессии завершаются, токен этой обновляется. */
export async function setNewPassword(password: string) {
  weak(password);
  await authAs("PUT", "/user", { password });
  await authAs("POST", "/logout?scope=others").catch(() => undefined);
}

export async function finishReset(email: string, code: string, password: string, confirm: string) {
  same(password, confirm);
  weak(password);
  const s = await verify(email, code, "recovery");
  if (!s) throw new WebError("Код неверный или устарел. Запросите новое письмо.", "invalid_code");
  await setNewPassword(password);
}

/** Текущий пароль проверяется входом на сервере (как в приложении): ошибка — не «сессия завершена». */
async function recheck(password: string, wrong: string) {
  const s = currentSession();
  if (!s) throw new WebError("Сессия завершена. Войдите снова.", "session_expired", 401);
  try {
    await signIn(s.user.email, password);
  } catch (e) {
    if (e instanceof WebError && e.code === "invalid_credentials") throw new WebError(`Ошибка сервера: ${wrong}`, "invalid_credentials");
    throw e;
  }
  return s;
}

export async function changePassword(current: string, next: string, confirm: string) {
  same(next, confirm);
  weak(next);
  await recheck(current, "текущий пароль неверный");
  await setNewPassword(next);
}

/** Смена адреса: письма уходят на оба адреса, адрес меняется после подтверждения обоих (Secure email change). */
export async function changeEmail(rawNew: string, password: string, device: string) {
  const s = currentSession();
  if (!s) throw new WebError("Сессия завершена. Войдите снова.", "session_expired", 401);
  const next = validEmail(rawNew);
  if (next === s.user.email.toLowerCase()) throw new WebError("Ошибка сервера: это текущий адрес", "same_email");
  await recheck(password, "пароль неверный");
  await gate("email_change", s.user.email, device);
  await authAs("PUT", `/user?redirect_to=${redirectParam()}`, { email: next });
  await reloadUser().catch(() => null);
}

export async function resendEmailChange(device: string) {
  const s = currentSession();
  const next = s?.user.newEmail;
  if (!s || !next) throw new WebError("Сессия завершена. Войдите снова.", "session_expired", 401);
  await gate("email_change", s.user.email, device);
  await auth("POST", "/resend", { type: "email_change", email: next });
}

export async function confirmEmailChange(email: string, code: string) {
  await verify(email, code, "email_change");
  await reloadUser().catch(() => null);
}

/** Удаление учётной записи и всех данных в облаке: пароль заново, затем функция `delete-account`. */
export async function deleteAccount(password: string): Promise<string> {
  await recheck(password, "пароль неверный");
  const { status, data } = await edge("delete-account", {}, true);
  if (status < 200 || status >= 300) {
    throw new WebError(`Ошибка сервера: ${typeof data.message === "string" ? data.message : `HTTP ${status}`}`, "server", status);
  }
  dropSession();
  return "Учётная запись удалена вместе с данными в облаке.";
}

// ---------------------------------------------------------------- ссылки из писем

export type LinkOutcome =
  | { kind: "none" }
  | { kind: "signedIn"; type: string }
  | { kind: "newPassword" }
  | { kind: "message" | "error"; message: string };

/**
 * Ссылка из письма открывает страницу с `#access_token=…&refresh_token=…&type=…` (или `#error=…`). Сессия
 * берётся из фрагмента, фрагмент сразу убирается из адресной строки и истории.
 */
export async function handleLinkFragment(hash: string): Promise<LinkOutcome> {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const error = p.get("error_description") ?? p.get("error");
  if (error) {
    if (p.get("error_code") === "otp_expired") return { kind: "error", message: "Ссылка неверная или устарела. Запросите новое письмо." };
    return { kind: "error", message: `Ошибка сервера: ${error.slice(0, 200)}` };
  }
  const access = p.get("access_token");
  const refreshToken = p.get("refresh_token");
  if (!access || !refreshToken) {
    // Первая из двух ссылок смены адреса: сервер подтверждает её сообщением без токенов.
    if (p.get("message")) return { kind: "message", message: "Первая ссылка принята. Подтвердите смену адреса и по ссылке из второго письма." };
    return { kind: "none" };
  }
  const type = p.get("type") ?? "signup";
  await sessionFromTokens(access, refreshToken, Number(p.get("expires_in") ?? 3600) || 3600);
  if (type === "recovery") return { kind: "newPassword" };
  return { kind: "signedIn", type };
}
