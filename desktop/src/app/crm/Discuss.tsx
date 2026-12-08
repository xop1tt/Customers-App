// «Отправить»: карточка CRM уходит в чат — в личные сообщения коллегам, в существующие групповые обсуждения или в
// новое обсуждение (A6, ADR-077; переименовано из «Обсудить», ADR-104). Карточка прикрепляется к сообщению.

import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import type { ChatCardType, ChatConversation } from "../../api/types";
import { Avatar, Button, Checkbox, Field, Segmented, TextInput } from "../../ui/kit";
import { Icon } from "../../ui/icons";
import { Dialog } from "../../ui/overlay";
import { attempt, toast, useStore } from "../../state/store";
import { openChat } from "../../state/team";

export const DISCUSSABLE = ["company", "contact", "crm_lead", "deal"];

/** Получатель: личный чат с коллегой (`user`) или существующее групповое обсуждение (`chat`). */
export type ShareTarget = { kind: "user"; id: string } | { kind: "chat"; id: string };
const key = (x: ShareTarget) => `${x.kind}:${x.id}`;

/** Отправить карточку каждому получателю; возвращает обсуждения, куда она ушла (пусто — ошибка на первом шаге). */
export async function shareCard(targets: ShareTarget[], card: { type: ChatCardType; id: string }, body: string): Promise<string[]> {
  const sent: string[] = [];
  for (const x of targets) {
    let conv = x.id;
    if (x.kind === "user") {
      const c = await attempt(() => api.wsChat<ChatConversation>("chat_open_direct", { user: x.id }));
      if (!c) break;
      conv = c.id;
    }
    const ok = await attempt(() => api.wsChat("chat_post", { conversation: conv, body, mentions: x.kind === "user" ? [x.id] : [], attachments: [card] }));
    if (ok === undefined) break;
    sent.push(conv);
  }
  return sent;
}

export function DiscussDialog({ type, id, title, onClose }: { type: ChatCardType; id: string; title: string; onClose: () => void }) {
  const team = useStore((s) => s.team);
  const me = useStore((s) => s.ws?.me);
  const others = team.filter((m) => m.user_id !== me && !m.offline);
  const [mode, setMode] = useState<"chats" | "new">("chats");
  const [groups, setGroups] = useState<ChatConversation[] | null>(null);
  const [filter, setFilter] = useState("");
  const [targets, setTargets] = useState<ShareTarget[]>([]);
  const [name, setName] = useState(title.slice(0, 120));
  const [text, setText] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void api.wsChat<ChatConversation[]>("chat_list").then((l) => setGroups(l.filter((c) => c.kind === "group")), () => setGroups([]));
  }, []);

  const q = filter.trim().toLowerCase();
  const shownGroups = useMemo(() => (groups ?? []).filter((c) => !q || (c.title ?? "").toLowerCase().includes(q)), [groups, q]);
  const shownPeople = useMemo(() => others.filter((m) => !q || m.display_name.toLowerCase().includes(q) || (m.title ?? "").toLowerCase().includes(q)), [others, q]);
  const picked = (x: ShareTarget) => targets.some((y) => key(y) === key(x));
  const toggle = (x: ShareTarget, on: boolean) => setTargets((cur) => (on ? [...cur, x] : cur.filter((y) => key(y) !== key(x))));

  const send = async () => {
    setBusy(true);
    const sent = await shareCard(targets, { type, id }, text.trim());
    setBusy(false);
    if (sent.length === targets.length) {
      onClose();
      if (sent.length === 1) openChat(sent[0]!);
      else toast(`Карточка отправлена в чаты: ${sent.length}`, "success");
      return;
    }
    // Часть чатов уже получила карточку: убираем их из выбора, чтобы повтор не отправил её дважды.
    if (sent.length) {
      setTargets((cur) => cur.slice(sent.length));
      toast(`Отправлено в ${sent.length} из ${targets.length}. Остальные остались выбранными — повторите.`, "error");
    }
  };
  const create = async () => {
    setBusy(true);
    const c = await attempt(() => api.wsChat<ChatConversation>("chat_create_group", { title: name.trim(), members: chosen }));
    if (c) {
      const sent = await attempt(() => api.wsChat("chat_post", { conversation: c.id, body: text.trim(), mentions: chosen, attachments: [{ type, id }] }));
      setBusy(false);
      if (sent !== undefined) { onClose(); openChat(c.id); }
      return;
    }
    setBusy(false);
  };

  const count = mode === "chats" ? targets.length : chosen.length;
  return (
    <Dialog title="Отправить в чат" onClose={onClose} width={480} footer={
      <>
        <span className="grow faint">Выбрано: {count}</span>
        <Button variant="ghost" onClick={onClose}>Отмена</Button>
        {mode === "chats"
          ? <Button variant="primary" icon="send" busy={busy} disabled={!targets.length} onClick={() => void send()}>Отправить</Button>
          : <Button variant="primary" busy={busy} disabled={!name.trim() || !chosen.length} onClick={() => void create()}>Создать и отправить</Button>}
      </>
    }>
      <div className="col" style={{ gap: 12, alignItems: "stretch" }}>
        <Segmented value={mode} onChange={setMode} options={[{ value: "chats", label: "Личные и групповые" }, { value: "new", label: "Новое обсуждение" }]} />
        <Field label="Сообщение" hint="Карточка будет прикреплена к сообщению; коллеги увидят её, если у них есть доступ к записям.">
          <TextInput value={text} onChange={setText} maxLength={4000} placeholder="Комментарий к карточке" aria-label="Сообщение" />
        </Field>
        {mode === "chats" ? (
          <>
            <TextInput value={filter} onChange={setFilter} placeholder="Найти чат или коллегу" aria-label="Найти чат или коллегу" />
            <ul className="pick-list" aria-label="Кому отправить">
              {shownGroups.length > 0 && <li className="pick-head faint">Групповые обсуждения</li>}
              {shownGroups.map((c) => (
                <li key={c.id} className="pick-row">
                  <span className="pick-ico" aria-hidden><Icon name="users" size={12} /></span>
                  <Checkbox checked={picked({ kind: "chat", id: c.id })} onChange={(v) => toggle({ kind: "chat", id: c.id }, v)} label={c.title ?? "Обсуждение"} />
                  <span className="faint ellipsis grow" style={{ textAlign: "right" }}>{`Участников: ${c.participants.filter((p) => p.active).length}`}</span>
                </li>
              ))}
              {shownPeople.length > 0 && <li className="pick-head faint">Личные сообщения</li>}
              {shownPeople.map((m) => (
                <li key={m.user_id} className="pick-row">
                  <Avatar name={m.display_name} src={m.avatar} size={20} />
                  <Checkbox checked={picked({ kind: "user", id: m.user_id })} onChange={(v) => toggle({ kind: "user", id: m.user_id }, v)} label={m.display_name} />
                  <span className="faint ellipsis grow" style={{ textAlign: "right" }}>{m.title || m.role_name}</span>
                </li>
              ))}
              {!shownGroups.length && !shownPeople.length && <li className="pick-row faint">{q ? "Ничего не найдено." : "Коллег и обсуждений в рабочем пространстве пока нет."}</li>}
            </ul>
          </>
        ) : (
          <>
            <Field label="Название обсуждения"><TextInput value={name} onChange={setName} maxLength={120} aria-label="Название обсуждения" /></Field>
            <Field label="Участники">
              <ul className="pick-list">
                {others.map((m) => (
                  <li key={m.user_id} className="pick-row">
                    <Avatar name={m.display_name} src={m.avatar} size={20} />
                    <Checkbox checked={chosen.includes(m.user_id)} onChange={(v) => setChosen((c) => (v ? [...c, m.user_id] : c.filter((x) => x !== m.user_id)))} label={m.display_name} />
                    <span className="faint ellipsis grow" style={{ textAlign: "right" }}>{m.title || m.role_name}</span>
                  </li>
                ))}
                {!others.length && <li className="faint">Коллег в рабочем пространстве пока нет.</li>}
              </ul>
            </Field>
          </>
        )}
      </div>
    </Dialog>
  );
}
