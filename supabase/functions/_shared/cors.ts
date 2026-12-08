// CORS для веб-версии (ADR-109, пакет W5). Браузер вызывает email-gate и delete-account с адреса сайта CRM;
// приложение и Supabase Auth шлют запросы без заголовка Origin, для них ничего не меняется.
//
// WEB_ORIGINS — точные адреса сайтов через запятую (https://crm.example.ru). Пусто — браузерам отказ:
// разрешать «*» нельзя, иначе любая страница сможет дёргать функции от имени вошедшего пользователя.

const ALLOW_HEADERS = "authorization, apikey, content-type, x-client-info";

/** Разобрать WEB_ORIGINS: только https (http — лишь для localhost при разработке), без пути и «*». */
export function parseOrigins(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const v = part.trim();
    if (!v) continue;
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      continue;
    }
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) continue;
    if (u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) continue;
    out.add(u.origin);
  }
  return out;
}

function allowed(): Set<string> {
  return parseOrigins(Deno.env.get("WEB_ORIGINS"));
}

/** Обернуть обработчик: предварительный запрос OPTIONS, заголовки для разрешённых сайтов, отказ остальным. */
export function withCors(handler: (req: Request) => Promise<Response>, methods = "POST") {
  return async (req: Request): Promise<Response> => {
    const origin = req.headers.get("origin");
    if (origin === null) return handler(req);
    const vary = { vary: "Origin" };
    if (!allowed().has(origin)) {
      return new Response(JSON.stringify({ ok: false, reason: "origin_not_allowed" }), {
        status: 403,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...vary },
      });
    }
    const cors = { "access-control-allow-origin": origin, ...vary };
    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          "access-control-allow-methods": methods,
          "access-control-allow-headers": ALLOW_HEADERS,
          "access-control-max-age": "600",
        },
      });
    }
    const res = await handler(req);
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(cors)) headers.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
}
