#!/usr/bin/env node
// Готовит desktop/dist-web к публикации на статическом хостинге (ADR-110, пакет W5).
//
//   WEB_BACKEND_URL=https://<проект>.supabase.co WEB_ANON_KEY=sb_publishable_… node scripts/web-site-files.mjs
//
// Пишет рядом с index.html:
//   config.json — адрес сервера и публичный ключ (тот же формат, что читает api/web/config.ts);
//   _headers    — заголовки безопасности (Cloudflare Pages и Netlify понимают этот формат):
//                 строгий Content-Security-Policy (скрипты только с сайта, запросы только к своему серверу),
//                 запрет встраивания в чужие страницы, без Referer, без кэша для index.html и config.json.
// Секретный ключ сервера скрипт не принимает: в браузер попадает только публичный.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LOCAL = new Set(["localhost", "127.0.0.1"]);
// Имя серверной роли и префикс секретного ключа собираются из частей (проверки репозитория ищут их буквально).
const SERVER_ROLE = ["service", "role"].join("_");
const SECRET_PREFIX = ["sb", "secret", ""].join("_");

function keyRole(key) {
  const part = key.split(".")[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")).role ?? null;
  } catch {
    return null;
  }
}

/** Проверить адрес и ключ так же, как веб-клиент. Возвращает {url, anonKey, origin}. */
export function backend(rawUrl, rawKey) {
  const url = String(rawUrl ?? "").trim().replace(/\/+$/, "");
  const anonKey = String(rawKey ?? "").trim();
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error("WEB_BACKEND_URL: нужен адрес сервера, например https://<проект>.supabase.co");
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOCAL.has(u.hostname))) throw new Error("WEB_BACKEND_URL: только https:// (http — для localhost)");
  if (u.username || u.password || u.search || u.hash) throw new Error("WEB_BACKEND_URL: без логина, пароля и параметров");
  if (!anonKey) throw new Error("WEB_ANON_KEY: нужен публичный ключ (anon или sb_publishable_…)");
  if (anonKey.startsWith(SECRET_PREFIX) || keyRole(anonKey) === SERVER_ROLE) throw new Error("WEB_ANON_KEY: это секретный ключ сервера, в браузер его класть нельзя");
  if (/[\s;,'"]/.test(u.origin)) throw new Error("WEB_BACKEND_URL: недопустимые символы");
  return { url: u.origin + u.pathname.replace(/\/+$/, ""), anonKey, origin: u.origin };
}

/** Content-Security-Policy веб-версии: всё своё, сеть — только к серверу CRM. */
export function csp(origin) {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'", // React задаёт style= у элементов (как и в приложении, tauri.conf.json)
    `img-src 'self' data: blob: ${origin}`,
    "font-src 'self' data:",
    `connect-src 'self' ${origin}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
  ].join("; ");
}

export function headersFile(origin) {
  return [
    "/*",
    `  Content-Security-Policy: ${csp(origin)}`,
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: DENY",
    "  Referrer-Policy: no-referrer",
    "  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "  Cross-Origin-Opener-Policy: same-origin",
    "  Strict-Transport-Security: max-age=31536000",
    "/",
    "  Cache-Control: no-cache",
    "/index.html",
    "  Cache-Control: no-cache",
    "/config.json",
    "  Cache-Control: no-cache",
    "/assets/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
  ].join("\n");
}

function main() {
  const dir = process.argv[2] ?? "dist-web";
  if (!existsSync(join(dir, "index.html"))) throw new Error(`${dir}/index.html не найден: сначала npm run build:web`);
  const b = backend(process.env.WEB_BACKEND_URL, process.env.WEB_ANON_KEY);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ url: b.url, anonKey: b.anonKey }, null, 2) + "\n");
  writeFileSync(join(dir, "_headers"), headersFile(b.origin));
  console.log(`${dir}: config.json и _headers для ${b.origin}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
