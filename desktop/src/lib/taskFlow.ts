// Ход задачи (ADR-104): тип задачи по названию, журнал (комментарии, смены статуса, итоги звонков и писем) и
// следующий шаг с контекстными действиями. Журнал хранится событиями (activities) связанной записи с
// `payload.task_id`: отдельной таблицы нет, этап 3 не меняет схему базы.

import type { CrmRecord } from "../api/types";

export type TaskKind = "call" | "email" | "other";

/** Тип задачи по первому слову названия: «Позвонить…», «Перезвонить…» — звонок; «Написать…», «Отправить письмо/КП…» — письмо. */
export function taskKind(title: unknown): TaskKind {
  const s = String(title ?? "").trim().toLowerCase();
  // `\b` в JavaScript не видит границ русских слов, поэтому конец слова проверяется явно.
  if (/^(позвонить|перезвонить|созвониться|звонок|набрать|call)(?![а-яёa-z])/.test(s)) return "call";
  if (/^(написать|письмо|отправить (письмо|кп|коммерческое|предложение|счёт|счет|договор)|email|e-mail)/.test(s)) return "email";
  return "other";
}

export type JournalEvent = "comment" | "status" | "call" | "email";
export type CallOutcome = "reached" | "no_answer";

export interface JournalItem {
  id: string;
  at: string;
  event: JournalEvent;
  who: string | null;
  text: string;
  from?: string;
  to?: string;
  outcome?: CallOutcome;
}

const payloadOf = (a: CrmRecord) => (a.payload && typeof a.payload === "object" ? (a.payload as Record<string, unknown>) : {});

/** Событие связанной записи относится к задаче `taskId`. */
export const isTaskEvent = (a: CrmRecord, taskId?: string) => {
  const t = payloadOf(a).task_id;
  return typeof t === "string" && (taskId === undefined || t === taskId);
};

/** Журнал задачи из событий карточки, новые сверху. */
export function journalOf(activities: CrmRecord[] | undefined, taskId: string): JournalItem[] {
  const out: JournalItem[] = [];
  for (const a of activities ?? []) {
    if (a.deleted_at || !isTaskEvent(a, taskId)) continue;
    const p = payloadOf(a);
    const kind = String(p.task_event ?? "");
    const event: JournalEvent = kind === "status" ? "status" : kind === "call" ? "call" : kind === "email" ? "email" : "comment";
    out.push({
      id: a.id,
      at: String(a.occurred_at ?? a.created_at),
      event,
      who: a.created_by ?? null,
      text: String(a.summary ?? ""),
      ...(event === "status" ? { from: String(p.from ?? ""), to: String(p.to ?? "") } : {}),
      ...(event === "call" ? { outcome: p.outcome === "reached" ? "reached" : "no_answer" } : {}),
    } as JournalItem);
  }
  return out.sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
}

export type FlowStep = "call" | "recall" | "reached" | "email" | "other" | "closed";

export interface FlowState {
  step: FlowStep;
  /** Недозвонов подряд после последнего разговора. */
  misses: number;
  /** Короткое название состояния для метки в шапке. */
  label: string;
}

/** После скольких недозвонов подряд предлагать письмо вместо очередного звонка. */
export const MISSES_BEFORE_EMAIL = 3;

/** Текущее состояние задачи: что сделать дальше. */
export function flowState(task: CrmRecord, journal: JournalItem[]): FlowState {
  if (task.status === "done" || task.status === "cancelled") return { step: "closed", misses: 0, label: "" };
  const kind = taskKind(task.title);
  const calls = journal.filter((j) => j.event === "call");
  let misses = 0;
  for (const c of calls) { if (c.outcome === "reached") break; misses++; }
  const last = calls[0];
  if (last?.outcome === "reached") return { step: "reached", misses: 0, label: "Дозвонились" };
  if (misses > 0) return { step: "recall", misses, label: misses > 1 ? `Недозвон ×${misses}` : "Недозвон" };
  if (kind === "call") return { step: "call", misses: 0, label: "Позвонить" };
  if (kind === "email") return { step: "email", misses: 0, label: "Отправить письмо" };
  return { step: "other", misses: 0, label: "" };
}

/** Когда перезвонить после недозвона: первый раз — через 2 часа, второй — завтра в 10:00, дальше — через 2 дня в 10:00.
 *  Если «через 2 часа» выпадает позже 19:00, звонок переносится на утро. */
export function retryDue(attempt: number, now: Date = new Date()): Date {
  const d = new Date(now);
  if (attempt <= 1) {
    d.setTime(now.getTime() + 2 * 3600_000);
    if (d.getHours() < 19 && d.getDate() === now.getDate()) return d;
    d.setTime(now.getTime());
    d.setDate(d.getDate() + 1);
  } else d.setDate(d.getDate() + (attempt === 2 ? 1 : 2));
  d.setHours(10, 0, 0, 0);
  return d;
}

/** Поля события журнала задачи для `wsSave("activities", …)`. */
export function journalRecord(task: CrmRecord, event: Exclude<JournalEvent, "status">, summary: string, extra: Record<string, unknown> = {}): Record<string, unknown> | null {
  if (typeof task.entity_type !== "string" || typeof task.entity_id !== "string") return null;
  const type = event === "comment" ? "custom" : event;
  return {
    entity_type: task.entity_type, entity_id: task.entity_id, type, summary: summary.slice(0, 2000),
    occurred_at: new Date().toISOString(), payload: { ...extra, task_id: task.id, task_event: event },
  };
}
