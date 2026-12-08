// Связь с Rust-ядром: команды и события. Веб-сборка (`npm run build:web`, ADR-109) ходит на сервер напрямую через
// `api/web`; вне Tauri в остальных случаях (браузер разработчика, тесты, скриншоты) подставляется демо-реализация.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { CmdError } from "./types";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
/** Веб-версия: сборка с `VITE_TARGET=web`. */
export const isWeb = !isTauri && import.meta.env.VITE_TARGET === "web";

interface Backend {
  call(cmd: string, args: Record<string, unknown>): Promise<unknown>;
  listen(event: string, handler: (p: unknown) => void): () => void;
}
let mock: Backend | null = null;

export async function initBackend(): Promise<void> {
  if (isTauri || mock) return;
  // Условие известно при сборке: в веб-сборку демо-данные не попадают, в остальные — веб-слой.
  if (import.meta.env.VITE_TARGET === "web") {
    const web = await import("./web/backend");
    await web.init();
    mock = web;
  } else {
    mock = await import("./mock");
  }
}

export function toCmdError(e: unknown): CmdError {
  if (e && typeof e === "object" && "message" in e) {
    const o = e as { code?: unknown; message: unknown };
    return { code: typeof o.code === "string" ? o.code : "", message: String(o.message) };
  }
  return { code: "", message: typeof e === "string" ? e : "Что-то пошло не так." };
}

export async function call<T = void>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  try {
    if (isTauri) return await invoke<T>(cmd, args);
    if (!mock) await initBackend();
    return (await mock!.call(cmd, args)) as T;
  } catch (e) {
    throw toCmdError(e);
  }
}

export async function on<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  if (isTauri) {
    return listen<T>(event, (e) => handler(e.payload));
  }
  if (!mock) await initBackend();
  return mock!.listen(event, handler as (p: unknown) => void);
}
