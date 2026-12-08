// Модульные тесты общих частей функций: deno test supabase/functions
import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1";
import { parseSecrets, sign, verifyWebhook, WebhookError } from "./webhook.ts";
import { planMails, safeRedirect } from "./plan.ts";
import { clientIp } from "./ip.ts";
import { render, verifyLink } from "./templates.ts";
import { buildMessage, SmtpError } from "./smtp.ts";
import { limitMessage } from "./messages.ts";
import { parseOrigins, withCors } from "./cors.ts";

// Тестовый секрет собирается при запуске: готовый литерал "v1,whsec_…" secret scanning считает утечкой.
const SECRET = `v1,whsec_${btoa("test-hook-secret-1234567890abcdef")}`;

Deno.test("webhook: valid signature accepted, tampered body and old timestamp rejected", async () => {
  const [key] = parseSecrets(SECRET);
  const now = 1_800_000_000;
  const body = '{"a":1}';
  const sig = await sign(key, "msg_1", String(now), body);
  const h = new Headers({ "webhook-id": "msg_1", "webhook-timestamp": String(now), "webhook-signature": `v1,${sig}` });
  assertEquals((await verifyWebhook(h, body, [key], now)).id, "msg_1");
  await assertRejects(() => verifyWebhook(h, '{"a":2}', [key], now), WebhookError);
  await assertRejects(() => verifyWebhook(h, body, [key], now + 3600), WebhookError);
  await assertRejects(() => verifyWebhook(new Headers(), body, [key], now), WebhookError);
});

Deno.test("webhook: several secrets for rotation", async () => {
  const keys = parseSecrets(`v1,whsec_${btoa("old-secret")}|${SECRET}`);
  assertEquals(keys.length, 2);
  const sig = await sign(keys[1], "id", "100", "b");
  const h = new Headers({ "webhook-id": "id", "webhook-timestamp": "100", "webhook-signature": `v1,AAAA v1,${sig}` });
  await verifyWebhook(h, "b", keys, 100);
});

const data = (o: Record<string, string>) => ({
  token: "", token_hash: "", redirect_to: "", email_action_type: "signup", site_url: "", token_new: "", token_hash_new: "", ...o,
});

Deno.test("plan: secure email change sends two mails with swapped hash fields", () => {
  const p = planMails({
    user: { id: "u", email: "old@example.com", new_email: "new@example.com" },
    email_data: data({ email_action_type: "email_change", token: "111111", token_hash_new: "hcur", token_new: "222222", token_hash: "hnew" }),
  });
  assert(!p.skip);
  if (p.skip) return;
  assertEquals(p.owner, "old@example.com");
  assertEquals(p.mails.map((m) => [m.to, m.code, m.tokenHash]), [
    ["old@example.com", "111111", "hcur"],
    ["new@example.com", "222222", "hnew"],
  ]);
});

Deno.test("plan: non-secure email change sends one mail to new address", () => {
  const p = planMails({
    user: { id: "u", email: "old@example.com", new_email: "new@example.com" },
    email_data: data({ email_action_type: "email_change", token: "333333", token_hash: "h" }),
  });
  if (p.skip) throw new Error("skip");
  assertEquals(p.mails.length, 1);
  assertEquals(p.mails[0].to, "new@example.com");
});

Deno.test("plan: notifications skipped, header injection in address rejected", () => {
  assert(planMails({ user: { id: "u", email: "a@example.com" }, email_data: data({ email_action_type: "password_changed_notification" }) }).skip);
  assertThrows(() => planMails({ user: { id: "u", email: "a@example.com\r\nBcc: x@y.z" }, email_data: data({}) }));
});

Deno.test("redirect only into the app scheme", () => {
  assertEquals(safeRedirect("leadgenerator://auth/callback", "site", "leadgenerator://"), "leadgenerator://auth/callback");
  assertEquals(safeRedirect("https://evil.example", "site", "leadgenerator://"), "site");
  // Веб-версия (W5): только сайты из WEB_ORIGINS, целиком по origin.
  const web = parseOrigins("https://crm.example.ru");
  assertEquals(safeRedirect("https://crm.example.ru/", "site", "leadgenerator://", web), "https://crm.example.ru/");
  assertEquals(safeRedirect("https://crm.example.ru.evil.example/", "site", "leadgenerator://", web), "site");
  assertEquals(safeRedirect("https://x@crm.example.ru/", "site", "leadgenerator://", web), "site");
  assertEquals(safeRedirect("http://crm.example.ru/", "site", "leadgenerator://", web), "site");
  assertEquals(safeRedirect("not a url", "site", "leadgenerator://", web), "site");
});

Deno.test("client ip: trusted header first, last hop of x-forwarded-for", () => {
  assertEquals(clientIp(new Headers({ "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "6.6.6.6" })), "1.2.3.4");
  assertEquals(clientIp(new Headers({ "x-forwarded-for": "6.6.6.6, 5.5.5.5" })), "5.5.5.5");
  assertEquals(clientIp(new Headers({ "x-forwarded-for": "<script>" })), null);
  assertEquals(clientIp(new Headers()), null);
});

Deno.test("templates: escape html, contain code and link", () => {
  const r = render({ kind: "signup", code: "123456", link: verifyLink("https://x.supabase.co", "tok", "signup", "leadgenerator://auth/callback"),
    email: "<b>@example.com", minutesValid: 60 });
  assert(r.text.includes("123456") && r.html.includes("123456"));
  assert(r.html.includes("&lt;b&gt;") && !r.html.includes("<b>@"));
  assert(r.text.includes("https://x.supabase.co/auth/v1/verify?token=tok&type=signup"));
  for (const kind of ["recovery", "email_change_current", "email_change_new"] as const) {
    assert(render({ kind, code: "1", link: "l", email: "a@b.cc", minutesValid: 5 }).subject.startsWith("Customers"));
  }
});

Deno.test("smtp message: utf-8 subject, base64 body, no header injection", () => {
  const m = buildMessage({ from: "Customers <no-reply@x.ru>" }, { to: "a@b.ru", subject: "Привет", text: "текст", html: "<p>x</p>" });
  assert(m.includes("Subject: =?UTF-8?B?"));
  assert(m.includes("Content-Transfer-Encoding: base64"));
  const withImage = buildMessage({ from: "Customers <no-reply@x.ru>" }, { to: "a@b.ru", subject: "s", text: "t", html: "<img src=\"cid:b\">", inline: [{ cid: "b", type: "image/png", base64: "AAAA" }] });
  assert(withImage.includes("multipart/related") && withImage.includes("Content-ID: <b>"));
  assertThrows(() => buildMessage({ from: "x@y.z" }, { to: "a@b.ru", subject: "s", text: "", html: "", inline: [{ cid: "b>\r\nX", type: "image/png", base64: "" }] }), SmtpError);
  assertThrows(() => buildMessage({ from: "x@y.z" }, { to: "a@b.ru\r\nBcc: c@d.ru", subject: "s", text: "", html: "" }), SmtpError);
});

Deno.test("limit messages are human readable", () => {
  assert(limitMessage({ allowed: false, reason: "cooldown", retry_after: 600 }).includes("10 мин"));
  assert(limitMessage({ allowed: false, reason: "global_daily", retry_after: 7200 }).includes("2 ч"));
});

Deno.test("templates: inactive warning has keep link, dates, no code", () => {
  const r = render({
    kind: "inactive_warning", code: "", link: "https://x.test/keep?token=abc", email: "a@b.c", minutesValid: 0,
    lastActive: "1 января 2025 г.", deleteOn: "1 января 2027 г.",
  });
  assert(r.subject.includes("неактивности"));
  assert(r.text.includes("https://x.test/keep?token=abc"));
  assert(r.text.includes("1 января 2027"));
  assert(!r.text.includes("Код:"));
  assert(r.html.includes("Сохранить аккаунт"));
});

Deno.test("cors: WEB_ORIGINS accepts exact https sites and localhost only", () => {
  const o = parseOrigins(" https://crm.example.ru , http://localhost:1420,https://a.example/path,*,http://evil.example,https://u:p@x.example,");
  assertEquals([...o], ["https://crm.example.ru", "http://localhost:1420"]);
  assertEquals(parseOrigins(undefined).size, 0);
});

Deno.test("cors: preflight and response headers for allowed site, refusal for others, app requests unchanged", async () => {
  Deno.env.set("WEB_ORIGINS", "https://crm.example.ru");
  let calls = 0;
  const h = withCors(() => {
    calls++;
    return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }));
  });
  const pre = await h(new Request("https://f/x", { method: "OPTIONS", headers: { origin: "https://crm.example.ru" } }));
  assertEquals(pre.status, 204);
  assertEquals(pre.headers.get("access-control-allow-origin"), "https://crm.example.ru");
  assertEquals(pre.headers.get("access-control-allow-headers"), "authorization, apikey, content-type, x-client-info");
  assertEquals(calls, 0);
  const ok = await h(new Request("https://f/x", { method: "POST", headers: { origin: "https://crm.example.ru" } }));
  assertEquals([ok.status, ok.headers.get("access-control-allow-origin"), ok.headers.get("vary")], [200, "https://crm.example.ru", "Origin"]);
  assertEquals(await ok.json(), { ok: true });
  const evil = await h(new Request("https://f/x", { method: "POST", headers: { origin: "https://evil.example" } }));
  assertEquals([evil.status, evil.headers.get("access-control-allow-origin")], [403, null]);
  assertEquals(calls, 1); // чужой сайт до обработчика не доходит
  const app = await h(new Request("https://f/x", { method: "POST" }));
  assertEquals([app.status, app.headers.get("access-control-allow-origin")], [200, null]);
  Deno.env.delete("WEB_ORIGINS");
  const off = await h(new Request("https://f/x", { method: "OPTIONS", headers: { origin: "https://crm.example.ru" } }));
  assertEquals(off.status, 403);
});
