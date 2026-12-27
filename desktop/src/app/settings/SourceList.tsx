import { useState } from "react";
import type { SourceItem } from "../../api/types";
import { dateOnly, intervalTitle } from "../../lib/format";
import { addAll } from "../../lib/sourceInput";
import { ITEM_INTERVALS, setItemInterval } from "../../lib/sources";
import { Button, IconButton, Select, TextInput } from "../../ui/kit";

interface Props {
  values: string[];
  items: Record<string, SourceItem> | undefined;
  /** Новый список и сведения о записях. Дату добавления ставит ядро при сохранении. */
  onChange: (values: string[], items: Record<string, SourceItem>) => void;
  normalize: (raw: string) => string | null;
  placeholder: string;
  emptyText: string;
  /** Подпись списка для программ чтения с экрана. */
  label: string;
  prefix?: string;
  onRejected: (values: string[]) => void;
}

/** Ленты, каналы и сообщества: по одному на строку, с датой добавления и своей частотой проверки (ADR-116). */
export function SourceList({ values, items = {}, onChange, normalize, placeholder, emptyText, label, prefix = "", onRejected }: Props) {
  const [text, setText] = useState("");
  const add = () => {
    if (!text.trim()) return;
    const r = addAll(values, text, normalize);
    if (r.items.length !== values.length) onChange(r.items, items);
    setText("");
    if (r.rejected.length) onRejected(r.rejected);
  };
  return (
    <div className="valuelist">
      <div className="row">
        <TextInput value={text} onChange={setText} placeholder={placeholder} wrapClass="grow" onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} />
        <Button onClick={add} icon="plus" disabled={!text.trim()}>Добавить</Button>
      </div>
      {values.length === 0 ? <p className="faint valuelist-empty">{emptyText}</p> : (
        <ul className="srclist" aria-label={label}>
          {values.map((v) => {
            const own = items[v]?.intervalHours ?? 0;
            const added = items[v]?.addedAt;
            return (
              <li key={v}>
                <div className="srclist-text">
                  <div className="srclist-name ellipsis" data-tip={v.length > 40 ? v : undefined}>{prefix}{v}</div>
                  <div className="srclist-date">{added ? `Добавлено ${dateOnly(added)}` : "Дата добавления неизвестна"}</div>
                </div>
                <Select width={170} value={own} label={`Частота проверки: ${prefix}${v}`}
                  options={[{ value: 0, label: "По умолчанию" }, ...[...new Set([...ITEM_INTERVALS, ...(own ? [own] : [])])].sort((a, b) => a - b).map((h) => ({ value: h, label: intervalTitle(h) }))]}
                  onChange={(h) => onChange(values, setItemInterval(items, v, h))} />
                <IconButton icon="x" tip="Убрать" aria-label={`Убрать ${v}`} onClick={() => {
                  const { [v]: _gone, ...rest } = items;
                  onChange(values.filter((x) => x !== v), rest);
                }} />
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
