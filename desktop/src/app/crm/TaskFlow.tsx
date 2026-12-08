// Карточка задачи (ADR-104): следующий шаг с контекстными действиями (позвонить, недозвон, дозвонились, письмо)
// и журнал — комментарии, смены статуса, итоги звонков и писем. Журнал — события связанной записи с
// `payload.task_id` (lib/taskFlow.ts); у задачи без клиента и сделки журнала нет.

import { type ReactNode, useState } from "react";
import { api } from "../../api";
import type { CrmRecord, WsCard } from "../../api/types";
import { byTable, can, ENUMS, type Lookup, memberName } from "../../lib/crm";
import { contactPoints, type ContactPoint } from "../../lib/comms";
import { fullRu, shortRelative } from "../../lib/format";
import { flowState, journalRecord, type FlowState, type JournalItem, MISSES_BEFORE_EMAIL, retryDue, taskKind } from "../../lib/taskFlow";
import { Avatar, Button, Notice, TextArea } from "../../ui/kit";
import { Icon } from "../../ui/icons";
import { showMenu } from "../../ui/overlay";
import { attempt, toast, useStore } from "../../state/store";
import { ComposeDialog, usePeople } from "./Comms";
import { useWsQuery } from "./useCrm";

const linked = (task: CrmRecord) => typeof task.entity_type === "string" && typeof task.entity_id === "string";
const statusRu = (s: string | undefined) => (s ? ENUMS["tasks.status"]?.[s] ?? s : "—");

// ---------------------------------------------------------------- следующий шаг

/** Блок «Следующий шаг» в обзоре задачи. */
export function TaskNextStep({ task, journal, lk, editable }: { task: CrmRecord; journal: JournalItem[]; lk: Lookup; editable: boolean }) {
  const state = flowState(task, journal);
  const parentTable = typeof task.entity_type === "string" ? TYPE_TABLE[task.entity_type] : undefined;
  const { data: parent } = useWsQuery(
    () => (parentTable && typeof task.entity_id === "string" ? api.wsCard(parentTable, task.entity_id).catch(() => null) : Promise.resolve(null)),
    [parentTable, task.entity_id],
  );
  if (state.step === "closed" || !editable) return null;
  if (parent && parentTable) return <FlowWithPeople task={task} state={state} parent={parent} parentTable={parentTable} lk={lk} />;
  return <FlowActions task={task} state={state} phones={[]} emails={[]} compose={null} />;
}

const TYPE_TABLE: Record<string, string> = { company: "companies", contact: "contacts", crm_lead: "crm_leads", deal: "deals" };

function FlowWithPeople({ task, state, parent, parentTable, lk }: { task: CrmRecord; state: FlowState; parent: WsCard; parentTable: string; lk: Lookup }) {
  const e = byTable(parentTable)!;
  const people = usePeople(e, parent, lk);
  const [composing, setComposing] = useState(false);
  const emails = contactPoints(people, "emails");
  return (
    <>
      <FlowActions task={task} state={state} phones={contactPoints(people, "phones")} emails={emails} compose={() => setComposing(true)} />
      {composing && (
        <ComposeDialog e={e} record={parent.record} lk={lk} emails={emails} people={people} onClose={() => setComposing(false)}
          extra={{ task_id: task.id, task_event: "email" }}
          onSent={async (how) => {
            // Открытое в почтовой программе письмо ещё не отправлено: задачу закрывает только отправка через сервер.
            if (how === "app") { toast("Письмо открыто в почте. Когда отправите его, отметьте задачу «Готово».", "info"); return; }
            if (await attempt(() => api.wsSave("tasks", task.id, { status: "done" }))) toast("Письмо записано, задача выполнена", "success");
          }} />
      )}
    </>
  );
}

function FlowActions({ task, state, phones, emails, compose }: { task: CrmRecord; state: FlowState; phones: ContactPoint[]; emails: ContactPoint[]; compose: (() => void) | null }) {
  const [busy, setBusy] = useState<string | null>(null);
  const save = (fields: Record<string, unknown>) => attempt(() => api.wsSave("tasks", task.id, fields));
  const log = async (event: "call", summary: string, extra: Record<string, unknown>) => {
    const rec = journalRecord(task, event, summary, extra);
    return rec ? attempt(() => api.wsSave("activities", null, rec)) : true;
  };
  const run = async (key: string, f: () => Promise<unknown>) => { setBusy(key); try { await f(); } finally { setBusy(null); } };

  const dial = (anchor: DOMRect) => {
    const go = (p: ContactPoint) => void attempt(() => api.callPhone(p.value));
    if (phones.length === 1) go(phones[0]!);
    else showMenu(phones.map((p) => ({ label: p.value, hint: p.owner, icon: "phone", onSelect: () => go(p) })), anchor);
  };
  const missed = () => run("miss", async () => {
    const n = state.misses + 1;
    if (!(await log("call", n > 1 ? `Недозвон (попытка ${n})` : "Недозвон", { outcome: "no_answer", attempt: n }))) return;
    const due = retryDue(n);
    if (await save({ due_at: due.toISOString(), ...(task.status === "todo" ? { status: "in_progress" } : {}) })) toast(`Недозвон записан. Перезвонить: ${fullRu(due.toISOString())}`, "success");
  });
  const reached = () => run("reach", async () => {
    if (!(await log("call", "Разговор состоялся", { outcome: "reached" }))) return;
    if (task.status === "todo") await save({ status: "in_progress" });
  });
  const done = () => run("done", async () => { if (await save({ status: "done" })) toast("Задача выполнена", "success"); });

  const callBtn = <Button small icon="phone" disabled={!phones.length} title={phones.length ? undefined : "Нет телефона"} onClick={(ev) => dial(ev.currentTarget.getBoundingClientRect())}>Позвонить</Button>;
  const mailBtn = (label: string, primary = false) => (
    <Button small icon="mail" variant={primary ? "primary" : "default"} disabled={!compose} title={compose ? undefined : "Задача не связана с клиентом"} onClick={() => compose?.()}>{label}</Button>
  );
  const doneBtn = (primary = false) => <Button small icon="check" variant={primary ? "primary" : "default"} busy={busy === "done"} onClick={() => void done()}>Готово</Button>;
  const outcome = (
    <>
      <Button small icon="check" busy={busy === "reach"} onClick={() => void reached()}>Дозвонился</Button>
      <Button small icon="x" busy={busy === "miss"} onClick={() => void missed()}>Недозвон</Button>
    </>
  );

  let title = "Следующий шаг";
  let hint = "";
  let body: ReactNode;
  switch (state.step) {
    case "call":
      title = "Позвонить";
      hint = phones.length ? "Позвоните и отметьте итог: при недозвоне задача сама перенесётся на следующую попытку." : "В связанной карточке нет телефона.";
      body = <>{callBtn}{outcome}</>;
      break;
    case "recall":
      title = state.misses > 1 ? `Недозвон ×${state.misses}` : "Недозвон";
      hint = typeof task.due_at === "string" ? `Перезвонить ${shortRelative(task.due_at)}.` : "Перезвоните позже.";
      body = <>{callBtn}{outcome}{state.misses >= MISSES_BEFORE_EMAIL && mailBtn("Написать письмо")}</>;
      break;
    case "reached":
      title = "Дозвонились";
      hint = "Закройте задачу или отправьте письмо по итогам разговора: при отправке через почтовый сервер задача закроется сама.";
      body = <>{doneBtn(true)}{mailBtn("Письмо по итогам")}</>;
      break;
    case "email":
      title = "Отправить письмо";
      hint = emails.length ? "Письмо по шаблону; при отправке через почтовый сервер задача выполнится сама." : "В связанной карточке нет почты: адрес можно ввести вручную.";
      body = <>{mailBtn("Написать письмо", true)}{doneBtn()}</>;
      break;
    default:
      body = <>{task.status === "todo" && <Button small icon="play" onClick={() => void save({ status: "in_progress" })}>В работу</Button>}{doneBtn(true)}</>;
  }
  return (
    <section className="insp-sec task-flow" aria-label="Следующий шаг">
      <h4 className="row"><span className="grow">{title}</span>{taskKind(task.title) !== "other" && <span className="faint task-flow-kind">{taskKind(task.title) === "call" ? "Звонок" : "Письмо"}</span>}</h4>
      {state.misses >= MISSES_BEFORE_EMAIL && <Notice tone="warn">{state.misses} недозвона подряд: попробуйте написать письмо.</Notice>}
      {hint && <p className="faint task-flow-hint">{hint}</p>}
      <div className="row task-flow-actions">{body}</div>
    </section>
  );
}

// ---------------------------------------------------------------- журнал

const EVENT_ICON: Record<JournalItem["event"], string> = { comment: "chat", status: "refresh", call: "phone", email: "mail" };

function eventLine(j: JournalItem): string {
  switch (j.event) {
    case "status": return `Статус: ${statusRu(j.from)} → ${statusRu(j.to)}`;
    case "call": return j.outcome === "reached" ? "Звонок: разговор состоялся" : j.text || "Недозвон";
    case "email": return j.text || "Письмо";
    default: return "Комментарий";
  }
}

/** Вкладка «История»: новый комментарий и журнал задачи. */
export function TaskJournal({ task, journal, lk }: { task: CrmRecord; journal: JournalItem[]; lk: Lookup }) {
  const ws = useStore((s) => s.ws);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const creatable = can(ws?.permissions ?? [], "create") && !task.deleted_at;
  if (!linked(task)) {
    return <Notice tone="info">Комментарии и история ведутся у задач, привязанных к клиенту, заявке или сделке. Эта задача ни к чему не привязана.</Notice>;
  }
  const add = async () => {
    const rec = journalRecord(task, "comment", text.trim());
    if (!rec || !text.trim()) return;
    setBusy(true);
    const ok = await attempt(() => api.wsSave("activities", null, rec));
    setBusy(false);
    if (ok) setText("");
  };
  const member = (id: string | null) => lk.members.find((m) => m.userId === id);
  return (
    <>
      {creatable && (
        <section className="insp-sec">
          <TextArea value={text} onChange={setText} rows={3} maxLength={2000} placeholder="Комментарий к задаче" aria-label="Комментарий к задаче" />
          <div className="row"><span className="grow" /><Button small variant="primary" busy={busy} disabled={!text.trim()} onClick={() => void add()}>Добавить</Button></div>
        </section>
      )}
      {journal.length === 0 ? <p className="faint">Здесь будут комментарии, смены статуса и итоги звонков.</p> : (
        <ul className="timeline task-journal" aria-label="История задачи">
          {journal.map((j) => {
            const who = member(j.who);
            return (
              <li key={j.id} className={`tl-${j.event === "comment" ? "comment" : "activity"}`}>
                <span className="tl-icon">{j.event === "comment" ? <Avatar name={who?.displayName ?? memberName(lk.members, j.who) ?? "?"} src={who?.avatarPath} size={22} /> : <Icon name={EVENT_ICON[j.event]} size={13} />}</span>
                <div className="col grow" style={{ gap: 2, minWidth: 0 }}>
                  <span className="faint" style={{ fontSize: "var(--fs-sm)" }}>
                    {eventLine(j)} · {shortRelative(j.at)}{j.who ? ` · ${memberName(lk.members, j.who)}` : ""}
                  </span>
                  {j.event === "comment" && <span className="selectable crm-body">{j.text}</span>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
