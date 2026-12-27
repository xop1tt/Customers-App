// Чат Ai: выдвижная панель, прикреплённая к кнопке «Ai» в нижней части рейки. Остаётся открытой при смене раздела и вкладки,
// растягивается за верхний и правый край. Вкладки «Облако» и «Локально» — два независимых разговора. Здесь же — вложения (файлы), карточки подтверждения действий и кнопка настроек Ai.

import { useEffect, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { Button, EmptyState, IconButton, Notice, Segmented, Select, Tag } from "../ui/kit";
import { Icon } from "../ui/icons";
import { type ViewItem, answerAction, askAi, clearChat, stopChat, useAi } from "../state/ai";
import { saveCloud, setChatKind, useChatCaps, useHub } from "../state/hub";
import { isConnected, loadCloudModels, useCloudAi } from "../state/cloudAi";
import { CLOUD_PROVIDERS, type CloudProvider, cloudTitle } from "../lib/cloudAi";
import { openSettings, toast, toggleAi, useStore } from "../state/store";
import { AI_PROVIDERS, type AiChatKind } from "../lib/hub";
import type { AiRisk } from "../lib/aiTools";
import { type AiAttachment, MAX_FILES, acceptList, readAttachment, refusal } from "../lib/aiFiles";
import { RAIL_W } from "./ModuleRail";

const RISK_TEXT: Record<AiRisk, { text: string; tone: "gray" | "orange" | "red" | "blue" }> = {
  read: { text: "Чтение", tone: "gray" }, nav: { text: "Переход", tone: "gray" }, setting: { text: "Настройка", tone: "blue" },
  soft: { text: "Правка", tone: "blue" }, write: { text: "Изменение данных", tone: "orange" }, external: { text: "Уходит наружу", tone: "orange" }, danger: { text: "Удаление", tone: "red" },
};
const STATUS_TEXT = { pending: "Ждёт вашего решения", running: "Выполняется…", done: "Выполнено", rejected: "Отклонено", error: "Ошибка" } as const;

const SIZE_KEY = "customers.aiDrawer";
const MIN_W = 340;
const MIN_H = 320;
const loadSize = (): { w: number; h: number } => {
  try {
    const v = JSON.parse(localStorage.getItem(SIZE_KEY) ?? "null") as { w?: number; h?: number } | null;
    if (v && typeof v.w === "number" && typeof v.h === "number") return { w: v.w, h: v.h };
  } catch { /* размер не сохранился — берём обычный */ }
  return { w: 420, h: 560 };
};
const saveSize = (s: { w: number; h: number }) => { try { localStorage.setItem(SIZE_KEY, JSON.stringify(s)); } catch { /* не критично */ } };

/** Строка заголовка окна (`--titlebar-h`) и отступы: выше панель подниматься не должна, иначе её шапка скрыта. */
const TOP_GAP = 44 + 16;

/** Размер не больше окна: панель не должна выходить за экран, даже если окно стало меньше. */
const fit = (s: { w: number; h: number }) => ({
  w: Math.max(Math.min(MIN_W, window.innerWidth - RAIL_W - 16), Math.min(s.w, window.innerWidth - RAIL_W - 16)),
  h: Math.max(Math.min(MIN_H, window.innerHeight - TOP_GAP), Math.min(s.h, window.innerHeight - TOP_GAP)),
});

export function AiDrawer() {
  const aiOn = useHub().ai.enabled;
  const open = useStore((s) => s.aiOpen) && aiOn;
  const [size, setSize] = useState(() => fit(loadSize()));
  const sizeRef = useRef(size);
  sizeRef.current = size;
  useEffect(() => {
    const on = () => setSize((s) => fit(s));
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);

  if (!open) return null;

  const drag = (axis: "w" | "h" | "both") => (e: RPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture?.(e.pointerId);
    const start = { x: e.clientX, y: e.clientY, ...sizeRef.current };
    const move = (m: PointerEvent) => setSize(fit({ w: axis === "h" ? start.w : start.w + (m.clientX - start.x), h: axis === "w" ? start.h : start.h - (m.clientY - start.y) }));
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up); saveSize(sizeRef.current); };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const key = (axis: "w" | "h") => (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 60 : 20;
    const d = e.key === "ArrowRight" || e.key === "ArrowUp" ? step : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -step : 0;
    if (!d) return;
    e.preventDefault();
    const next = fit({ w: size.w + (axis === "w" ? d : 0), h: size.h + (axis === "h" ? d : 0) });
    setSize(next);
    saveSize(next);
  };

  return (
    <section id="ai-drawer" className="ai-drawer" role="complementary" aria-label="Чат Ai" style={{ left: RAIL_W + 8, width: size.w, height: size.h }}
      onKeyDown={(e) => { if (e.key === "Escape" && !e.defaultPrevented) { e.stopPropagation(); toggleAi(false); document.getElementById("ai-toggle")?.focus(); } }}>
      <div className="ai-grip ai-grip-top" role="separator" aria-orientation="horizontal" aria-label="Высота чата" tabIndex={0} onPointerDown={drag("h")} onKeyDown={key("h")} />
      <div className="ai-grip ai-grip-right" role="separator" aria-orientation="vertical" aria-label="Ширина чата" tabIndex={0} onPointerDown={drag("w")} onKeyDown={key("w")} />
      <div className="ai-grip ai-grip-corner" aria-hidden="true" onPointerDown={drag("both")} />
      <AiChat />
    </section>
  );
}

const LOCAL_HINTS = ["Сколько новых лидов и когда был последний поиск?", "Перенеси завтрашнюю встречу на пятницу, 15:00", "Назначь Анну ответственной за сделку «Поставка»", "Создай задачу «Позвонить клиенту» на завтра"];
const CLOUD_HINTS = ["Напиши вежливое письмо клиенту, который не отвечает неделю", "Придумай пять вопросов для первого звонка", "Сократи этот текст до трёх предложений:"];

interface Draft { text: string; files: AiAttachment[] }
const EMPTY: Draft = { text: "", files: [] };

function AiChat() {
  const { ai, cloud, chat: kind } = useHub();
  const state = useCloudAi();
  const caps = useChatCaps(kind);
  const { view, busy } = useAi(kind);
  // Черновик у каждой вкладки свой: файл, приложенный для локальной модели, не должен уйти в облако.
  const [drafts, setDrafts] = useState<Record<AiChatKind, Draft>>({ local: EMPTY, cloud: EMPTY });
  const { text, files } = drafts[kind];
  const edit = (k: AiChatKind, f: (d: Draft) => Partial<Draft>) => setDrafts((all) => ({ ...all, [k]: { ...all[k], ...f(all[k]) } }));
  const setText = (v: string) => edit(kind, () => ({ text: v }));
  const [over, setOver] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const pick = useRef<HTMLInputElement>(null);
  useEffect(() => { end.current?.scrollIntoView?.({ block: "end" }); }, [view.length, busy, kind]);
  const isCloud = kind === "cloud";
  const connected = isConnected(cloud.provider, state);
  const cloudModel = cloud.provider ? cloud.models[cloud.provider] ?? "" : "";
  const ready = ai.enabled && (isCloud ? connected && !!cloudModel : !!ai.baseUrl && !!ai.model);
  const provider = AI_PROVIDERS.find((p) => p.id === ai.provider)?.title ?? "Модель";
  const settings = () => openSettings(isCloud ? "aicloud" : "ai");
  const reads = cloud.allow.includes("read");
  const hints = isCloud && !reads ? CLOUD_HINTS : LOCAL_HINTS;
  const send = () => {
    const t = text.trim();
    if ((!t && !files.length) || busy || !ready) return;
    edit(kind, () => EMPTY);
    void askAi(t || "Посмотри вложенные файлы.", files, kind);
  };

  const add = async (list: FileList | File[]) => {
    const incoming = [...list];
    const k = kind;
    let room = MAX_FILES - files.length;
    const got: AiAttachment[] = [];
    for (const f of incoming) {
      const why = refusal(f.name, f.type, f.size, caps);
      if (why) { toast(why, "error"); continue; }
      if (room <= 0) { toast(`Не больше ${MAX_FILES} файлов в одном сообщении.`, "error"); break; }
      try { got.push(await readAttachment(f)); room--; } catch (e) { toast((e as Error).message, "error"); }
    }
    if (got.length) edit(k, (d) => ({ files: [...d.files, ...got].slice(0, MAX_FILES) }));
  };

  return (
    <div className={`ai-chat${over ? " over" : ""}`}
      onDragOver={(e) => { if (e.dataTransfer?.types?.includes("Files")) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { if (e.dataTransfer?.files?.length) { e.preventDefault(); setOver(false); void add(e.dataTransfer.files); } }}>
      <header className="ai-head">
        <Icon name="bot" size={16} />
        <strong>Ai</strong>
        {ready && !isCloud && <Tag tone="green">{provider}: {ai.model}</Tag>}
        <span className="grow" />
        <IconButton icon="trash" tip="Очистить разговор" disabled={!view.length} onClick={() => clearChat(kind)} />
        <IconButton icon="settings" tip="Настройки Ai" onClick={settings} />
        <IconButton icon="x" tip="Закрыть чат" onClick={() => { toggleAi(false); document.getElementById("ai-toggle")?.focus(); }} />
      </header>
      <div className="ai-tabs">
        <Segmented small value={kind} onChange={(k) => void setChatKind(k)} options={[{ value: "cloud", label: "Облако" }, { value: "local", label: "Локально" }]} />
        {isCloud && connected && <CloudPicker />}
      </div>
      {isCloud && ready && (
        <p className="ai-where faint">
          Сообщения и файлы уходят провайдеру: {cloudTitle(cloud.provider)}. {reads ? "Данные CRM модель читает сама." : "Данные CRM модели закрыты."}{" "}
          <button type="button" className="link" onClick={() => openSettings("aicloud", "access")}>Изменить</button>
        </p>
      )}
      {!ready && isCloud ? (
        <div className="ai-empty">
          <EmptyState icon="cloud" title={connected ? "Выберите облачную модель" : "Подключите облачную модель"}
            action={<Button variant="primary" icon="settings" onClick={settings}>Открыть облачные модели</Button>}>
            OpenAI, Claude, Gemini, DeepSeek, YandexGPT и другие — по вашему ключу API. Разговор уходит провайдеру, которого вы выберете, и оплачивается по его тарифу.
          </EmptyState>
        </div>
      ) : !ready ? (
        <div className="ai-empty">
          <EmptyState icon="bot" title="Подключите локальную модель"
            action={<Button variant="primary" icon="settings" onClick={settings}>Открыть настройки Ai</Button>}>
            Работает с LM Studio, Ollama и другими серверами с OpenAI-совместимым API. Модель запускается на вашем компьютере, разговор никуда не уходит.
          </EmptyState>
        </div>
      ) : (
        <>
          <div className="ai-log" role="log" aria-label="Разговор с помощником" aria-live="polite">
            {view.length === 0 && (
              <div className="ai-hint faint">
                <p>{hints === CLOUD_HINTS ? "Спросите о чём угодно" : "Попросите что-нибудь сделать в приложении"}{caps.vision ? ", можно приложить картинку или файл" : " или приложите файл"}:</p>
                <ul>
                  {hints.map((x) => (
                    <li key={x}><button type="button" className="link" onClick={() => setText(x)}>{x}</button></li>
                  ))}
                </ul>
              </div>
            )}
            {view.map((v) => <Item key={v.id} v={v} />)}
            {busy && <div className="ai-msg assistant faint" role="status">Модель думает…</div>}
            <div ref={end} />
          </div>
          {files.length > 0 && (
            <ul className="ai-files" aria-label="Вложения">
              {files.map((f) => (
                <li key={f.id} className="ai-file">
                  <Icon name={f.kind === "image" ? "image" : f.kind === "audio" ? "mic" : "file"} size={13} />
                  <span className="ellipsis" title={f.name}>{f.name}</span>
                  {f.truncated && <span className="faint">начало</span>}
                  <IconButton icon="x" size={12} tip={`Убрать «${f.name}»`} onClick={() => edit(kind, (d) => ({ files: d.files.filter((x) => x.id !== f.id) }))} />
                </li>
              ))}
            </ul>
          )}
          <form className="ai-input" onSubmit={(e) => { e.preventDefault(); send(); }}>
            <input ref={pick} type="file" multiple hidden aria-label="Выбрать файлы" accept={acceptList(caps)}
              onChange={(e) => { if (e.target.files) void add(e.target.files); e.target.value = ""; }} />
            <IconButton icon="paperclip" tip="Приложить файл" disabled={busy || files.length >= MAX_FILES} onClick={() => pick.current?.click()} />
            <textarea aria-label="Сообщение помощнику" value={text} rows={2} placeholder="Что сделать? Enter — отправить, Shift+Enter — новая строка"
              onChange={(e) => setText(e.target.value)}
              onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); void add(e.clipboardData.files); } }}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} />
            {busy ? <Button icon="x" onClick={() => stopChat(kind)}>Стоп</Button> : <Button variant="primary" icon="send" type="submit" disabled={!text.trim() && !files.length}>Отправить</Button>}
          </form>
        </>
      )}
    </div>
  );
}

/** Провайдер и модель прямо в чате. Смена провайдера начинает новый разговор: сказанное одному не пересылается другому. */
function CloudPicker() {
  const { cloud } = useHub();
  const state = useCloudAi();
  const { view, busy } = useAi("cloud");
  const id = cloud.provider;
  useEffect(() => { if (id) void loadCloudModels(id); }, [id]);
  if (!id) return null;
  const current = cloud.models[id] ?? "";
  const names = (state.models[id]?.items ?? []).map((m) => m.id);
  const models = current && !names.includes(current) ? [current, ...names] : names;
  const list = CLOUD_PROVIDERS.filter((p) => isConnected(p.id, state));
  const change = (next: CloudProvider) => {
    if (next === id) return;
    if (view.length) { clearChat("cloud"); toast("Провайдер изменён, начат новый разговор."); }
    void saveCloud({ provider: next });
  };
  return (
    <>
      {list.length > 1 && <Select small width={130} label="Провайдер" value={id} disabled={busy} options={list.map((p) => ({ value: p.id, label: p.title }))} onChange={change} />}
      <Select small width={170} label="Облачная модель" placeholder="Выберите модель" value={current} disabled={busy || !models.length} options={models.map((m) => ({ value: m, label: m }))} onChange={(m) => void saveCloud({ models: { ...cloud.models, [id]: m } })} />
    </>
  );
}

function Item({ v }: { v: ViewItem }) {
  if (v.kind === "action") {
    const r = RISK_TEXT[v.risk];
    return (
      <div className={`ai-action ${v.status}`} role="group" aria-label={`Действие: ${v.summary}`}>
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <Icon name={v.risk === "danger" ? "alert" : "sparkles"} size={15} />
          <span className="grow selectable">{v.summary}</span>
          <Tag tone={r.tone}>{r.text}</Tag>
        </div>
        {v.status === "pending" ? (
          <div className="row" style={{ gap: 8, marginTop: 8 }}>
            <Button small variant={v.risk === "danger" ? "danger" : "primary"} onClick={() => answerAction(v.id, true)}>Выполнить</Button>
            <Button small onClick={() => answerAction(v.id, false)}>Отклонить</Button>
          </div>
        ) : (
          <div className="faint ai-status">{STATUS_TEXT[v.status]}{v.result ? ` · ${v.result}` : ""}</div>
        )}
      </div>
    );
  }
  if (v.kind === "error") return <Notice tone="error">{v.text}</Notice>;
  return (
    <div className={`ai-msg ${v.kind} selectable`}>
      {v.text}
      {v.kind === "user" && v.files && <div className="ai-msg-files faint"><Icon name="paperclip" size={12} /> {v.files.join(", ")}</div>}
    </div>
  );
}
