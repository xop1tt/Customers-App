import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

declare const process: { env: Record<string, string | undefined> };

// Каталог категорий OpenStreetMap общий с Rust-ядром: один файл, интерфейс его только читает.
// Режим `web` (ADR-109) — веб-версия: тот же интерфейс, данные с сервера по адресу из `config.json` рядом со страницей.
// В разработке `WEB_DEV_BACKEND=http://127.0.0.1:54321 npm run dev:web` проксирует `/backend` на локальный стенд.
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  clearScreen: false,
  base: mode === "web" ? "./" : "/",
  define: mode === "web" ? { "import.meta.env.VITE_TARGET": JSON.stringify("web") } : {},
  server: {
    port: 1420, strictPort: true, fs: { allow: [".."] },
    proxy: mode === "web" && process.env.WEB_DEV_BACKEND ? { "/backend": { target: process.env.WEB_DEV_BACKEND, changeOrigin: true, rewrite: (p) => p.replace(/^\/backend/, "") } } : undefined,
  },
  build: { target: "es2022", outDir: mode === "web" ? "dist-web" : "dist", emptyOutDir: true, sourcemap: false },
  test: { environment: "jsdom", globals: true, setupFiles: ["./src/test-setup.ts"], include: ["src/**/*.test.{ts,tsx}"] },
}));
