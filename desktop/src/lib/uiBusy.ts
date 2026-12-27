// Занят ли интерфейс для установки обновления «в простое»: открыто окно (настройки, диалог, мастер)
// или курсор стоит в поле ввода. Тогда приложение не перезапускается само, даже если за компьютером никого нет:
// несохранённый ввод не должен пропасть.

// Любое окно: и модальное (настройки, мастер), и немодальное (чат, панель рабочего пространства) — в нём может быть ввод.
const OPEN_LAYER = "[role='dialog'], .scrim, .settings-scrim";
const EDITABLE = "input, textarea, select, [contenteditable='true']";

export function isUiBusy(doc: Document = document): boolean {
  if (doc.querySelector(OPEN_LAYER)) return true;
  const active = doc.activeElement as HTMLElement | null;
  return !!active && active !== doc.body && !!active.closest(EDITABLE);
}

/** Следит за окнами и фокусом и сообщает только об изменениях. Возвращает функцию отписки. */
export function watchUiBusy(report: (busy: boolean) => void, doc: Document = document): () => void {
  let last: boolean | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const check = () => {
    timer = null;
    const busy = isUiBusy(doc);
    if (busy !== last) {
      last = busy;
      report(busy);
    }
  };
  // Изменения DOM идут пачками: проверяем не чаще раза в полсекунды.
  const schedule = () => { if (timer === null) timer = setTimeout(check, 500); };
  const observer = new MutationObserver(schedule);
  observer.observe(doc.body, { childList: true, subtree: true });
  doc.addEventListener("focusin", schedule);
  doc.addEventListener("focusout", schedule);
  check();
  return () => {
    observer.disconnect();
    doc.removeEventListener("focusin", schedule);
    doc.removeEventListener("focusout", schedule);
    if (timer !== null) clearTimeout(timer);
  };
}
