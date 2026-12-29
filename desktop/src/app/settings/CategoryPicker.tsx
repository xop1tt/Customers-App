import { useRef, useState } from "react";
import type { OsmCategory } from "../../api/types";
import { t } from "../../lib/i18n";
import { categoryGroups, GROUP_TITLES, matchCategories } from "../../lib/osmCategories";
import { Button, TextInput } from "../../ui/kit";
import { Icon } from "../../ui/icons";
import { Popover } from "../../ui/overlay";

interface Props {
  categories: OsmCategory[];
  /** Включить или выключить категории с этими ключами. */
  onToggle: (keys: string[], on: boolean) => void;
}

/** Отслеживаемые категории: поле с подбором по мере ввода, справа меню со всеми категориями, ниже выбранные. */
export function CategoryPicker({ categories, onToggle }: Props) {
  const [text, setText] = useState("");
  const [hot, setHot] = useState(0);
  const [typing, setTyping] = useState<DOMRect | null>(null);
  const [menu, setMenu] = useState<DOMRect | null>(null);
  const field = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLSpanElement>(null);
  const chosen = categories.filter((c) => c.enabled);
  const found = matchCategories(categories.filter((c) => !c.enabled), text);
  const already = !found.length && matchCategories(chosen, text).length > 0;

  const add = (c: OsmCategory | undefined) => {
    if (!c) return;
    onToggle([c.key], true);
    setText("");
    setHot(0);
    setTyping(null);
  };
  const type = (v: string) => {
    setText(v);
    setHot(0);
    setTyping(v.trim() ? field.current?.getBoundingClientRect() ?? null : null);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); add(found[hot]); }
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && found.length) {
      e.preventDefault();
      setHot((i) => (i + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length);
    }
  };

  return (
    <div className="valuelist">
      <div className="row">
        <div ref={field} className="grow">
          <TextInput value={text} onChange={type} onClear={() => type("")} icon="search" placeholder="Начните писать категорию, например «кафе»" aria-label="Добавить категорию"
            role="combobox" aria-expanded={!!typing} aria-controls="cat-found" aria-autocomplete="list" aria-activedescendant={typing && found[hot] ? `cat-found-${found[hot].key}` : undefined} onKeyDown={onKey} />
        </div>
        <span ref={opener}>
          <Button aria-haspopup="dialog" aria-expanded={!!menu} onClick={() => setMenu(menu ? null : opener.current?.getBoundingClientRect() ?? null)}>
            <span className="btn-inline">Все категории<Icon name="chevronDown" size={14} /></span>
          </Button>
        </span>
      </div>
      {typing && (
        <Popover anchor={typing} onClose={() => setTyping(null)} ignore={field.current} minWidth="anchor" className="popover-menu cat-pop">
          {found.length ? (
            <ul className="menu" id="cat-found" role="listbox" aria-label="Подходящие категории">
              {found.map((c, i) => (
                <li key={c.key} id={`cat-found-${c.key}`} role="option" aria-selected={i === hot}>
                  <button type="button" tabIndex={-1} className={`menu-item${i === hot ? " active" : ""}`} onPointerEnter={() => setHot(i)} onClick={() => add(c)}>
                    <span className="menu-icon"><Icon name="plus" size={14} /></span>
                    <span className="ellipsis grow">{c.label}</span>
                    <span className="menu-hint">{GROUP_TITLES[c.group]}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="faint cat-none">{already ? "Эта категория уже добавлена." : "Такой категории на карте нет. Посмотрите список «Все категории»."}</p>}
        </Popover>
      )}
      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} ignore={opener.current} placement="bottom-end" minWidth={320} className="popover-menu cat-pop" role="dialog" label="Все категории">
          {categoryGroups(categories).map((g) => {
            const rest = g.items.filter((c) => !c.enabled);
            return (
              <section key={g.key} aria-label={t(g.title)}>
                <div className="cat-group">
                  <span className="ellipsis grow">{g.title}</span>
                  {g.items.length > 1 && (
                    <button type="button" className="icon-btn" disabled={!rest.length} aria-label={`${t("Добавить всю группу")}: ${t(g.title)}`} data-tip={rest.length ? "Добавить всю группу" : undefined}
                      onClick={() => onToggle(rest.map((c) => c.key), true)}><Icon name={rest.length ? "plus" : "check"} size={14} /></button>
                  )}
                </div>
                <ul className="menu">
                  {g.items.map((c) => (
                    <li key={c.key}>
                      <button type="button" className="menu-item cat-item" aria-pressed={c.enabled} onClick={() => onToggle([c.key], !c.enabled)}>
                        <span className="ellipsis grow">{c.label}</span>
                        <Icon name={c.enabled ? "check" : "plus"} size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </Popover>
      )}
      {chosen.length === 0 ? <p className="faint valuelist-empty">Категорий пока нет: поиск по организациям не запустится.</p> : (
        <ul className="chips" aria-label="Отслеживаемые категории">
          {chosen.map((c) => (
            <li key={c.key} className="chip">
              <span className="ellipsis">{c.label}</span>
              <button type="button" onClick={() => onToggle([c.key], false)} aria-label={`${t("Убрать")}: ${t(c.label)}`} data-tip="Убрать"><Icon name="x" size={11} /></button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
