// Облачные модели: подключение провайдера в настройках, вкладки «Облако» и «Локально», что уходит провайдеру.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hubDemo } from "../api/mock";
import { resetWsMock } from "../api/wsMock";
import { normalizeHub } from "../lib/hub";
import { askAi, clearChat, stopChat, tidyHistory } from "../state/ai";
import { connectCloud } from "../state/cloudAi";
import { getHub, loadHub, saveAi, saveCloud, setChatKind } from "../state/hub";
import { getState, setState } from "../state/store";
import { App } from "./App";

type Body = { model: string; temperature?: number; tool_choice?: string; tools?: { function: { name: string } }[]; messages: { role: string; content?: unknown; native?: unknown; tool_calls?: unknown }[] };
const say = (content: string) => ({ choices: [{ message: { role: "assistant", content } }] });

afterEach(cleanup);
beforeEach(async () => { resetWsMock(); hubDemo.reset(); clearChat(); setState({ aiOpen: false, settings: null }); await loadHub(); });

async function open(aiOpen = true) {
  render(<App />);
  await screen.findByLabelText("Навигация");
  await waitFor(() => expect(getState().ws).not.toBeNull());
  await act(async () => { await loadHub(); });
  if (aiOpen) act(() => setState({ aiOpen: true }));
}
async function connected(model = "demo-cloud-large") {
  await act(async () => {
    await connectCloud("openai", "good-key-1234", "", "");
    await saveCloud({ provider: "openai", models: { openai: model } });
    await setChatKind("cloud");
  });
}
const drawer = () => screen.findByRole("complementary", { name: "Чат Ai" });

describe("настройки облачных моделей", () => {
  it("неверный ключ — понятная ошибка; верный подключает, в сохранённых настройках ключа нет", async () => {
    await open(false);
    act(() => setState({ settings: "aicloud", settingsSub: "providers" }));
    const dlg = await screen.findByRole("dialog", { name: "Настройки" });
    expect(within(within(dlg).getByRole("heading", { name: "Провайдер и модель" }).parentElement!).getByText("Новое")).toBeInTheDocument();
    const key = await within(dlg).findByLabelText("Ключ API");
    fireEvent.change(key, { target: { value: "bad-key" } });
    fireEvent.click(within(dlg).getByRole("button", { name: "Подключить" }));
    expect(await within(dlg).findByText(/не принял ключ API/)).toBeInTheDocument();
    fireEvent.change(key, { target: { value: "good-key-1234" } });
    fireEvent.click(within(dlg).getByRole("button", { name: "Подключить" }));
    expect(await within(dlg).findByText(/Подключено. Моделей: 2/)).toBeInTheDocument();
    expect(within(dlg).queryByLabelText("Ключ API")).toBeNull();
    expect(within(dlg).getByText(/…1234/)).toBeInTheDocument();
    // Модель сама не выбирается: от неё зависит цена.
    expect(getHub().cloud).toMatchObject({ provider: "openai", models: {} });
    fireEvent.click(within(dlg).getByRole("button", { name: "Модель провайдера" }));
    fireEvent.click(await screen.findByRole("option", { name: "demo-cloud-mini" }));
    await waitFor(() => expect(getHub().cloud.models.openai).toBe("demo-cloud-mini"));
    expect(JSON.stringify(hubDemo.blob)).not.toContain("good-key");
    fireEvent.click(within(dlg).getByRole("button", { name: "Отключить и удалить ключ" }));
    expect(await within(dlg).findByLabelText("Ключ API")).toHaveValue("");
    expect(hubDemo.cloud).toEqual([]);
    expect(getHub().cloud.provider).toBeNull();
  });

  it("чтение и изменение данных CRM облаку по умолчанию закрыты и не зависят от локальной модели", () => {
    expect(normalizeHub({ ai: { allow: ["read", "data"] } }).cloud).toEqual({ provider: null, models: {}, allow: ["navigate", "settings"] });
    expect(normalizeHub({ cloud: { provider: "evil", models: { openai: 5, evil: "x", groq: "m" }, allow: ["read", "bad"] }, chat: "x" })).toMatchObject({ cloud: { provider: null, models: { groq: "m" }, allow: ["read"] }, chat: "local" });
  });
});

describe("вкладки чата", () => {
  it("без подключения «Облако» предлагает подключить провайдера, «Локально» работает как прежде", async () => {
    await open();
    const d = await drawer();
    expect(within(d).getByRole("tab", { name: "Локально" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(within(d).getByRole("tab", { name: "Облако" }));
    expect(await within(d).findByText("Подключите облачную модель")).toBeInTheDocument();
    fireEvent.click(within(d).getByRole("button", { name: "Открыть облачные модели" }));
    await waitFor(() => expect(getState().settings).toBe("aicloud"));
  });

  it("разговоры и черновики вкладок не смешиваются", async () => {
    await open();
    await act(async () => { await saveAi({ model: "demo-model-7b" }); });
    await connected();
    const d = await drawer();
    const seen: Body[] = [];
    hubDemo.cloudReply = (_p, b) => { seen.push(b as Body); return say("Ответ облака"); };
    await act(async () => { await askAi("секрет для локальной", [], "local"); });
    fireEvent.change(within(d).getByLabelText("Сообщение помощнику"), { target: { value: "вопрос облаку" } });
    fireEvent.click(within(d).getByRole("tab", { name: "Локально" }));
    await waitFor(() => expect(within(d).getByLabelText("Сообщение помощнику")).toHaveValue(""));
    expect(within(d).getByText("секрет для локальной")).toBeInTheDocument();
    fireEvent.click(within(d).getByRole("tab", { name: "Облако" }));
    await waitFor(() => expect(within(d).getByLabelText("Сообщение помощнику")).toHaveValue("вопрос облаку"));
    fireEvent.click(within(d).getByRole("button", { name: "Отправить" }));
    expect(await within(d).findByText("Ответ облака")).toBeInTheDocument();
    expect(JSON.stringify(seen)).not.toContain("секрет для локальной");
    expect(within(d).queryByText("секрет для локальной")).toBeNull();
    expect(within(d).getByText(/уходят провайдеру/)).toHaveTextContent("OpenAI");
  });

  it("смена провайдера начинает новый разговор", async () => {
    await open();
    await connected();
    await act(async () => { await connectCloud("groq", "good-key-5678", "", ""); await saveCloud({ models: { openai: "demo-cloud-large", groq: "demo-cloud-mini" } }); });
    await act(async () => { await askAi("для OpenAI", [], "cloud"); });
    const d = await drawer();
    expect(within(d).getByText("для OpenAI")).toBeInTheDocument();
    fireEvent.click(within(d).getByRole("button", { name: "Провайдер" }));
    fireEvent.click(await screen.findByRole("option", { name: "Groq" }));
    await waitFor(() => expect(within(d).queryByText("для OpenAI")).toBeNull());
    const seen: [string, Body][] = [];
    hubDemo.cloudReply = (p, b) => { seen.push([p, b as Body]); return say("ок"); };
    await act(async () => { await askAi("для Groq", [], "cloud"); });
    expect(seen[0]![0]).toBe("groq");
    expect(JSON.stringify(seen)).not.toContain("для OpenAI");
  });
});

describe("что уходит облачной модели", () => {
  it("без разрешения — ни инструментов чтения, ни имён сотрудников; с разрешением — есть", async () => {
    await open(false);
    await connected();
    const seen: Body[] = [];
    hubDemo.cloudReply = (_p, b) => { seen.push(b as Body); return say("ок"); };
    await act(async () => { await askAi("привет", [], "cloud"); });
    const names = (b: Body) => (b.tools ?? []).map((t) => t.function.name);
    expect(names(seen[0]!)).toContain("open_section");
    expect(names(seen[0]!)).not.toContain("search_crm");
    expect(names(seen[0]!)).not.toContain("delete_leads");
    expect(String(seen[0]!.messages[0]!.content)).not.toMatch(/Сотрудники:|Лидов в базе/);
    expect(seen[0]).not.toHaveProperty("temperature");
    await act(async () => { await saveCloud({ allow: ["read"] }); await askAi("ещё", [], "cloud"); });
    expect(names(seen[1]!)).toContain("search_crm");
    expect(String(seen[1]!.messages[0]!.content)).toContain("Лидов в базе");
  });

  it("чтение CRM включается только после согласия с названием провайдера, а смена провайдера его снимает", async () => {
    await open(false);
    await connected();
    act(() => setState({ settings: "aicloud", settingsSub: "access" }));
    const dlg = await screen.findByRole("dialog", { name: "Настройки" });
    const sw = await within(dlg).findByRole("switch", { name: "Разрешить облаку: Читать данные" });
    fireEvent.click(sw);
    const ask = await screen.findByRole("dialog", { name: "Разрешить облаку читать данные CRM?" });
    expect(ask).toHaveTextContent("Провайдер: OpenAI (GPT)");
    fireEvent.click(within(ask).getByRole("button", { name: "Отмена" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Разрешить облаку читать данные CRM?" })).toBeNull());
    expect(getHub().cloud.allow).not.toContain("read");
    fireEvent.click(sw);
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Разрешить облаку читать данные CRM?" })).getByRole("button", { name: "Разрешить" }));
    await waitFor(() => expect(getHub().cloud.allow).toContain("read"));
    await act(async () => { await connectCloud("groq", "good-key-5678", "", ""); await saveCloud({ provider: "groq" }); });
    expect(getHub().cloud.allow).not.toContain("read");
  });

  it("лиды из Telegram и VK облаку не показываются, но их число названо", async () => {
    await open(false);
    await connected();
    const st = getState();
    const [a, b, c] = st.snap.leads.filter((l) => !l.archived);
    const mark = (l: typeof a, source: string, title: string) => ({ ...l!, data: { ...l!.data, source, title } });
    setState({ snap: { ...st.snap, leads: [mark(a, "telegram_channels", "маяк телеграм"), mark(b, "vk_communities", "маяк вк"), mark(c, "fl_ru", "маяк биржа")] } });
    await act(async () => { await saveCloud({ allow: ["read"] }); });
    const seen: Body[] = [];
    hubDemo.cloudReply = (_p, b) => { seen.push(structuredClone(b) as Body); return seen.length === 1 ? { choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "r", function: { name: "search_leads", arguments: '{"query":"маяк"}' } }] } }] } : say("ок"); };
    await act(async () => { await askAi("найди маяк", [], "cloud"); });
    const out = String(seen[1]!.messages.at(-1)!.content);
    expect(out).toContain("маяк биржа");
    expect(out).not.toMatch(/маяк телеграм|маяк вк/);
    expect(out).toContain("Не показано лидов из Telegram и VK: 2");
  });

  it("чтение, выключенное во время ответа, действует сразу", async () => {
    await open(false);
    await connected();
    await act(async () => { await saveCloud({ allow: ["read"] }); });
    const seen: Body[] = [];
    hubDemo.cloudReply = async (_p, b) => {
      seen.push(structuredClone(b) as Body);
      if (seen.length > 1) return say("ок");
      await saveCloud({ allow: [] });
      return { choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "r", function: { name: "search_leads", arguments: "{}" } }] } }] };
    };
    await act(async () => { await askAi("найди", [], "cloud"); });
    expect(seen[1]!.messages.at(-1)!.content).toBe("Инструмент «search_leads» недоступен.");
  });

  it("в режиме «без вопросов» после чтения лидов облачная модель спрашивает даже перед настройкой", async () => {
    await open();
    await connected();
    await act(async () => { await saveAi({ mode: "safe" }); await saveCloud({ allow: ["read", "settings"] }); });
    const call = (name: string, args: string) => ({ choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: name, function: { name, arguments: args } }] } }] });
    const script = [call("set_setting", '{"key":"theme","value":"dark"}'), call("search_leads", "{}"), call("set_setting", '{"key":"theme","value":"light"}'), say("готово")];
    hubDemo.cloudReply = () => script.shift()!;
    let p: Promise<void> = Promise.resolve();
    act(() => { p = askAi("сделай", [], "cloud"); });
    const d = await drawer();
    fireEvent.click(await within(d).findByRole("button", { name: "Отклонить" }));
    await act(async () => { await p; });
    expect(getState().device.theme).toBe("dark");
    expect(within(d).getByText("готово")).toBeInTheDocument();
  });

  it("исходные части ответа возвращаются внутри одного ответа и убираются перед следующим вопросом", async () => {
    await open(false);
    await connected();
    const seen: Body[] = [];
    hubDemo.cloudReply = (_p, b) => {
      seen.push(structuredClone(b) as Body);
      return b.messages.at(-1)!.role === "tool" ? say("Открыл.") : { choices: [{ message: { role: "assistant", content: "", native: [{ type: "thinking", signature: "s" }], tool_calls: [{ id: "t1", function: { name: "open_section", arguments: '{"section":"today"}' } }] } }] };
    };
    await act(async () => { await askAi("открой сегодня", [], "cloud"); });
    expect(getState().section).toBe("today");
    expect(seen[1]!.messages.find((m) => m.tool_calls)!.native).toEqual([{ type: "thinking", signature: "s" }]);
    expect(seen[1]!.messages[0]).toEqual(seen[0]!.messages[0]);
    await act(async () => { await askAi("спасибо", [], "cloud"); });
    expect(seen[2]!.messages.some((m) => m.native)).toBe(false);
  });

  it("на последнем шаге инструменты остаются, но вызывать их нельзя", async () => {
    await open(false);
    await connected();
    await act(async () => { await saveAi({ maxSteps: 1 }); });
    const seen: Body[] = [];
    hubDemo.cloudReply = (_p, b) => { seen.push(b as Body); return seen.length === 1 ? { choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "a", function: { name: "open_section", arguments: '{"section":"home"}' } }] } }] } : say("всё"); };
    await act(async () => { await askAi("открой", [], "cloud"); });
    expect(seen.map((b) => b.tool_choice)).toEqual(["auto", "none"]);
    expect(seen[1]!.tools).toEqual(seen[0]!.tools);
  });

  it("«Стоп» в облаке не трогает локальный разговор, поздний ответ не появляется", async () => {
    await open();
    await connected();
    let finish: (v: ReturnType<typeof say>) => void = () => {};
    hubDemo.cloudReply = () => new Promise((r) => { finish = r; });
    const p = askAi("долгий вопрос", [], "cloud");
    const d = await drawer();
    expect(await within(d).findByRole("button", { name: "Стоп" })).toBeInTheDocument();
    act(() => stopChat("cloud"));
    await act(async () => { finish(say("поздний ответ")); await p; });
    expect(within(d).queryByText("поздний ответ")).toBeNull();
    expect(within(d).getByRole("button", { name: "Отправить" })).toBeInTheDocument();
  });

  it("обрезанный ответ помечается", async () => {
    await open();
    await connected();
    hubDemo.cloudReply = () => ({ choices: [{ message: { role: "assistant", content: "Начало" }, finish_reason: "length" }] });
    await act(async () => { await askAi("длинно", [], "cloud"); });
    expect(await screen.findByText(/Ответ обрезан/)).toBeInTheDocument();
  });
});

describe("история перед новым вопросом", () => {
  it("начинается с пользователя, у прерванных вызовов появляется результат", () => {
    const call = { id: "x", function: { name: "open_section", arguments: "{}" } };
    const h = tidyHistory([
      { role: "tool", tool_call_id: "old", content: "1" }, { role: "user", content: "а" },
      { role: "assistant", content: "", tool_calls: [call], native: [1] }, { role: "assistant", content: "" }, { role: "user", content: "б" },
    ]);
    expect(h.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(h[1]).not.toHaveProperty("native");
    expect(h[2]).toMatchObject({ tool_call_id: "x" });
    expect(tidyHistory(Array.from({ length: 50 }, (_, i) => ({ role: i % 2 ? "assistant" as const : "user" as const, content: `${i}` })), 5).map((m) => m.content)).toEqual(["46", "47", "48", "49"]);
  });
});
