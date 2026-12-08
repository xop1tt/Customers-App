// Карточка задачи (ADR-104): аватар исполнителя, комментарии и история, ход звонка и письма.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api";
import type { CrmRecord } from "../../api/types";
import { resetWsMock } from "../../api/wsMock";
import { flowState, journalOf, journalRecord, retryDue, taskKind } from "../../lib/taskFlow";
import { buildTimeline } from "../../lib/timeline";
import { openRecord, setState } from "../../state/store";
import { CrmCard } from "./CrmCard";

afterEach(() => { cleanup(); vi.restoreAllMocks(); openRecord("tasks", null); });
beforeEach(async () => {
  resetWsMock();
  setState({ ws: await api.wsState(), account: null });
});

const card = () => render(<aside aria-label="Карточка записи"><CrmCard /></aside>);
const changed = () => setState((s) => ({ wsVersion: s.wsVersion + 1 }));
const rec = (fields: Record<string, unknown>): CrmRecord => ({ id: "t1", created_at: "2026-12-01T10:00:00Z", updated_at: "", version: 1, ...fields } as CrmRecord);
const call = (outcome: "reached" | "no_answer", at: string) => ({ id: at, created_at: at, occurred_at: at, type: "call", summary: "", payload: { task_id: "t1", task_event: "call", outcome } } as unknown as CrmRecord);

describe("lib/taskFlow", () => {
  it("тип задачи по названию", () => {
    expect(taskKind("Позвонить Ольге по смете")).toBe("call");
    expect(taskKind("перезвонить после обеда")).toBe("call");
    expect(taskKind("Отправить коммерческое предложение")).toBe("email");
    expect(taskKind("Написать Ивану")).toBe("email");
    expect(taskKind("Подготовить договор")).toBe("other");
  });

  it("состояние: позвонить → недозвон ×N → дозвонились; закрытая задача без шага", () => {
    const t = rec({ title: "Позвонить", status: "todo" });
    expect(flowState(t, []).step).toBe("call");
    const misses = journalOf([call("no_answer", "2026-12-01T11:00:00Z"), call("no_answer", "2026-12-01T13:00:00Z")], "t1");
    expect(flowState(t, misses)).toMatchObject({ step: "recall", misses: 2, label: "Недозвон ×2" });
    const reached = journalOf([call("no_answer", "2026-12-01T11:00:00Z"), call("reached", "2026-12-01T13:00:00Z")], "t1");
    expect(flowState(t, reached)).toMatchObject({ step: "reached", misses: 0 });
    expect(flowState(rec({ title: "Отправить письмо", status: "todo" }), []).step).toBe("email");
    expect(flowState(rec({ title: "Позвонить", status: "done" }), misses).step).toBe("closed");
  });

  it("журнал берёт только события своей задачи", () => {
    const other = { ...call("reached", "2026-12-01T12:00:00Z"), payload: { task_id: "t2", task_event: "call", outcome: "reached" } } as unknown as CrmRecord;
    const plain = { id: "p", created_at: "2026-12-01T12:00:00Z", type: "call", payload: {} } as unknown as CrmRecord;
    expect(journalOf([other, plain, call("no_answer", "2026-12-01T11:00:00Z")], "t1")).toHaveLength(1);
  });

  it("перезвон: через 2 часа, вечером — на утро, дальше — на следующие дни в 10:00", () => {
    const morning = new Date(2026, 11, 8, 11, 0);
    expect(retryDue(1, morning).getHours()).toBe(13);
    const evening = retryDue(1, new Date(2026, 11, 8, 18, 0));
    expect([evening.getDate(), evening.getHours()]).toEqual([9, 10]);
    const second = retryDue(2, morning);
    expect([second.getDate(), second.getHours()]).toEqual([9, 10]);
    const third = retryDue(3, morning);
    expect([third.getDate(), third.getHours()]).toEqual([10, 10]);
  });

  it("событие журнала пишется в связанную запись; у задачи без связи — нет", () => {
    expect(journalRecord(rec({ title: "x" }), "comment", "текст")).toBeNull();
    expect(journalRecord(rec({ title: "x", entity_type: "deal", entity_id: "d1" }), "comment", "текст")).toMatchObject({
      entity_type: "deal", entity_id: "d1", type: "custom", summary: "текст", payload: { task_id: "t1", task_event: "comment" },
    });
  });

  it("в ленте клиента событие задачи открывает задачу", () => {
    const card = { record: rec({ id: "d1" }), tasks: [rec({ id: "t1", title: "Позвонить" })], activities: [{ ...call("no_answer", "2026-12-01T11:00:00Z"), summary: "Недозвон" }], conflicts: [] };
    const it = buildTimeline([{ card, source: null, table: "deals" }], () => "").find((x) => x.key.startsWith("activity:"))!;
    expect(it.open).toEqual({ table: "tasks", id: "t1" });
    expect(it.label).toBe("Задача: звонок");
  });

  it("журнал задачи, скрытой правами, в ленте клиента не показывается", () => {
    const card = { record: rec({ id: "d1" }), tasks: [], activities: [{ ...call("no_answer", "2026-12-01T11:00:00Z"), summary: "Недозвон" }], conflicts: [] };
    expect(buildTimeline([{ card, source: null, table: "deals" }], () => "").some((x) => x.key.startsWith("activity:"))).toBe(false);
  });
});

describe("карточка задачи", () => {
  const callTask = async () => {
    const deal = (await api.wsList("deals", {})).items[0]!;
    const olga = await api.wsSave("contacts", null, { first_name: "Ольга", phones: ["+79991112233"] });
    await api.wsSave("deal_contacts", null, { deal_id: deal.id, contact_id: olga.id });
    const t = await api.wsSave("tasks", null, { title: "Позвонить Ольге", status: "todo", priority: "normal", entity_type: "deal", entity_id: deal.id, assignee_id: (await api.wsState()).me });
    return { deal, t };
  };

  it("исполнитель показан с аватаром", async () => {
    const { t } = await callTask();
    openRecord("tasks", t.id);
    card();
    const field = (await screen.findByText("Исполнитель")).closest(".field") as HTMLElement;
    expect(field.querySelector(".select .select-lead .avatar")).not.toBeNull();
  });

  it("комментарий и смена статуса видны во вкладке «История»", async () => {
    const { t } = await callTask();
    openRecord("tasks", t.id);
    card();
    fireEvent.click(await screen.findByRole("tab", { name: /История/ }));
    fireEvent.change(screen.getByLabelText("Комментарий к задаче"), { target: { value: "Клиент просил после 15:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    await waitFor(async () => expect(journalOf((await api.wsCard("tasks", t.id)).activities, t.id)).toHaveLength(1));
    await api.wsSave("tasks", t.id, { status: "done" });
    changed();
    const list = await screen.findByRole("list", { name: "История задачи" });
    await waitFor(() => expect(within(list).getByText(/Статус: К выполнению → Готово/)).toBeInTheDocument());
    expect(within(list).getByText("Клиент просил после 15:00")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "История · 2" })).toBeInTheDocument();
  });

  it("«Недозвон» записывает попытку, переносит срок и меняет состояние; «Дозвонился» предлагает закрыть", async () => {
    const { t } = await callTask();
    openRecord("tasks", t.id);
    card();
    const step = () => screen.getByRole("region", { name: "Следующий шаг" });
    // Телефоны берутся из связанной сделки и её контактов: кнопка звонка включается после их загрузки.
    await waitFor(() => expect(within(step()).getByRole("button", { name: "Позвонить" })).not.toBeDisabled());
    fireEvent.click(within(step()).getByRole("button", { name: "Недозвон" }));
    await waitFor(async () => expect((await api.wsCard("tasks", t.id)).record.status).toBe("in_progress"));
    const after = (await api.wsCard("tasks", t.id));
    expect(new Date(String(after.record.due_at)).getTime()).toBeGreaterThan(Date.now());
    expect(journalOf(after.activities, t.id).some((j) => j.event === "call" && j.outcome === "no_answer")).toBe(true);
    changed();
    await waitFor(() => expect(screen.getAllByText("Недозвон").length).toBeGreaterThan(0));
    fireEvent.click(within(step()).getByRole("button", { name: "Дозвонился" }));
    await waitFor(async () => expect(journalOf((await api.wsCard("tasks", t.id)).activities, t.id).some((j) => j.outcome === "reached")).toBe(true));
    changed();
    await waitFor(() => expect(within(step()).getByText("Дозвонились")).toBeInTheDocument());
    fireEvent.click(within(step()).getByRole("button", { name: "Готово" }));
    await waitFor(async () => expect((await api.wsCard("tasks", t.id)).record.status).toBe("done"));
  });

  it("задача по заявке: звонить можно на телефон самой заявки", async () => {
    const lead = await api.wsSave("crm_leads", null, { title: "Заявка с сайта", status: "new", phones: ["+79990001122"] });
    const t = await api.wsSave("tasks", null, { title: "Позвонить по заявке", status: "todo", priority: "normal", entity_type: "crm_lead", entity_id: lead.id });
    openRecord("tasks", t.id);
    card();
    const step = () => screen.getByRole("region", { name: "Следующий шаг" });
    await waitFor(() => expect(within(step()).getByRole("button", { name: "Позвонить" })).not.toBeDisabled());
  });

  it("письмо, только открытое в почтовой программе, задачу не закрывает", async () => {
    vi.spyOn(api, "openInMailApp").mockResolvedValue(null as never);
    const deal = (await api.wsList("deals", {})).items[0]!;
    const t = await api.wsSave("tasks", null, { title: "Отправить письмо", status: "todo", priority: "normal", entity_type: "deal", entity_id: deal.id });
    openRecord("tasks", t.id);
    card();
    const step = () => screen.getByRole("region", { name: "Следующий шаг" });
    await waitFor(() => expect(within(step()).getByRole("button", { name: "Написать письмо" })).not.toBeDisabled());
    fireEvent.click(within(step()).getByRole("button", { name: "Написать письмо" }));
    const dlg = await screen.findByRole("dialog", { name: "Написать письмо" });
    fireEvent.change(within(dlg).getByLabelText("Кому"), { target: { value: "olga@example.ru" } });
    fireEvent.click(within(dlg).getByRole("button", { name: "Открыть в почте" }));
    await waitFor(async () => expect(journalOf((await api.wsCard("tasks", t.id)).activities, t.id).some((j) => j.event === "email")).toBe(true));
    expect((await api.wsCard("tasks", t.id)).record.status).toBe("todo");
  });

  it("задача без связи: история недоступна с пояснением", async () => {
    const t = await api.wsSave("tasks", null, { title: "Подумать", status: "todo", priority: "normal" });
    openRecord("tasks", t.id);
    card();
    fireEvent.click(await screen.findByRole("tab", { name: /История/ }));
    expect(await screen.findByText(/привязанных к клиенту, заявке или сделке/)).toBeInTheDocument();
  });
});
