import { useEffect, useState } from "react";
import { api } from "../../api";
import { SeeAlso } from "./SeeAlso";
import { followsWindows, loadPrefs, savePrefs, type NotifyPrefs } from "../../lib/notifyPrefs";
import { intervalTitle } from "../../lib/format";
import { Button, Group, Notice, Select, SettingRow, Switch } from "../../ui/kit";
import { openSettings, patchAccount, useStore } from "../../state/store";

// Не чаще раза в 2 часа (решение Maksim): чаще источники не опрашиваются.
const AUTO = [0, 120, 240, 480, 720, 1440];
const autoTitle = (m: number) => (m === 0 ? "Выключен" : m < 60 ? `Каждые ${m} мин` : intervalTitle(m / 60));

export function SearchSection() {
  const a = useStore((s) => s.account);
  const overview = useStore((s) => s.overview);
  const paused = useStore((s) => s.energySaving && !s.device.energySearch);
  if (!a) return null;
  const enabled = overview ? [overview.settings.rss.enabled, overview.settings.telegram.enabled, overview.settings.vk.enabled, overview.settings.osm.enabled].filter(Boolean).length : 0;
  return (
    <>
      <Group title="Автоматический поиск" note="Автопоиск работает, пока приложение запущено, в том числе в фоне. Каждый источник проверяется по собственному расписанию.">
        <SettingRow title="Запускать поиск автоматически">
          <Select width={170} value={a.autoSearchMinutes} options={[...new Set([...AUTO, a.autoSearchMinutes])].sort((x, y) => x - y).map((m) => ({ value: m, label: autoTitle(m) }))} onChange={(v) => void patchAccount({ autoSearchMinutes: v })} label="Автопоиск" />
        </SettingRow>
        <SettingRow title="Новыми считать лиды из последних поисков" hint="Столько последних поисков попадают в раздел «Новые». Синий кружок рядом с лидом пропадает, когда вы его открыли, а сам лид остаётся в списке.">
          <Select width={170} value={a.newLeadsSearches} options={[1, 2, 3, 5, 10, 20].concat([a.newLeadsSearches]).filter((v, i, all) => all.indexOf(v) === i).sort((x, y) => x - y).map((n) => ({ value: n, label: String(n) }))} onChange={(v) => void patchAccount({ newLeadsSearches: v })} label="Новые лиды" />
        </SettingRow>
        <SettingRow title="Источники" hint={`Включено источников: ${enabled} из 4`}>
          <Button onClick={() => openSettings("sources")}>Настроить источники</Button>
        </SettingRow>
      <SeeAlso items={[{ section: "sources", label: "Источники" }, { section: "exclusions", label: "Исключения из поиска" }, { section: "notifications", label: "Уведомления о новых лидах" }, { section: "system", sub: "startup", label: "Работа в фоне" }, { section: "system", sub: "power", label: "Система — экономия энергии" }]} />
      </Group>
      {paused && a.autoSearchMinutes > 0 && <Notice tone="info" action={<Button small onClick={() => openSettings("system", "power")}>Настроить</Button>}>Идёт экономия энергии: автопоиск приостановлен.</Notice>}
      {enabled === 0 && <Notice tone="warn">Все источники выключены, поиск ничего не найдёт.</Notice>}
    </>
  );
}

export function NotificationsSection() {
  const a = useStore((s) => s.account);
  if (!a) return null;
  return (
    <>
      <Group title="Системные уведомления" note="Уведомления показываются, когда окно приложения не в фокусе.">
        <SettingRow title="О новых лидах"><Switch checked={a.notifyNewLeads} onChange={(v) => void patchAccount({ notifyNewLeads: v })} /></SettingRow>
        <SettingRow title="Об ошибках поиска"><Switch checked={a.notifyErrors} onChange={(v) => void patchAccount({ notifyErrors: v })} /></SettingRow>
        <SettingRow title="О синхронизации"><Switch checked={a.notifySync} onChange={(v) => void patchAccount({ notifySync: v })} /></SettingRow>
        <SettingRow title="О сообщениях и упоминаниях" hint="Личные сообщения, @упоминания в обсуждениях, заметках и комментариях, добавление в обсуждение."><Switch checked={a.notifyMessages} onChange={(v) => void patchAccount({ notifyMessages: v })} /></SettingRow>
      <SeeAlso items={[{ section: "system", sub: "startup", label: "Система — запуск и фон" }, { section: "search", label: "Автопоиск" }]} />
      </Group>
      <InAppNotifications />
    </>
  );
}

const QUIET_MODES: { value: NotifyPrefs["quietMode"]; label: string }[] = [
  { value: "own", label: "Своё время" },
  { value: "windows", label: "Как в Windows" },
];

/** Подсказки внутри приложения (настройка хранится на этом устройстве). */
function InAppNotifications() {
  const [p, setP] = useState<NotifyPrefs>(loadPrefs);
  const windows = followsWindows(p);
  // undefined — ещё не узнали; null — эта версия Windows не сообщает о режиме.
  const [dnd, setDnd] = useState<boolean | null | undefined>(undefined);
  useEffect(() => {
    if (!windows) return;
    let live = true;
    const ask = () => void api.doNotDisturb().catch(() => null).then((v) => { if (live) setDnd(v); });
    ask();
    // Режим меняют в самой Windows: после возврата в окно состояние перечитывается.
    window.addEventListener("focus", ask);
    return () => { live = false; window.removeEventListener("focus", ask); };
  }, [windows]);
  const set = (patch: Partial<NotifyPrefs>) => { const next = { ...p, ...patch }; setP(next); savePrefs(next); };
  return (
    <Group title="Подсказки в приложении" note="Относятся только к подсказкам, которые появляются в углу окна, и хранятся на этом компьютере. Уведомления в разделе «Уведомления» и счётчики остаются.">
      <SettingRow title="О новых сообщениях"><Switch checked={p.messages} onChange={(v) => set({ messages: v })} label="Подсказки о сообщениях" /></SettingRow>
      <SettingRow title="О добавлении в обсуждение"><Switch checked={p.groups} onChange={(v) => set({ groups: v })} label="Подсказки об обсуждениях" /></SettingRow>
      <SettingRow title="Тихие часы" hint="В это время подсказки не показываются." isNew="2026-12-quiet-windows">
        <Switch checked={p.quiet} onChange={(v) => set({ quiet: v })} label="Тихие часы" />
      </SettingRow>
      {p.quiet && (
        <SettingRow title="Когда не беспокоить" hint={windows ? "Пока в Windows включён режим «Не беспокоить»: вручную или по расписанию из параметров Windows." : "Каждый день в выбранное время."}>
          {!windows && (
            <>
              <input type="time" className="input" value={p.from} onChange={(e) => set({ from: e.target.value || p.from })} aria-label="Тихие часы с" />
              <span className="faint">до</span>
              <input type="time" className="input" value={p.to} onChange={(e) => set({ to: e.target.value || p.to })} aria-label="Тихие часы до" />
            </>
          )}
          <Select width={170} value={p.quietMode} options={QUIET_MODES} onChange={(v) => set({ quietMode: v })} label="Когда не беспокоить" />
        </SettingRow>
      )}
      {windows && dnd === null && <Notice tone="warn">Эта версия Windows не сообщает программам о режиме «Не беспокоить», поэтому подсказки будут показываться. Нужна Windows 11 с обновлениями или выберите «Своё время».</Notice>}
      {windows && typeof dnd === "boolean" && <Notice tone="info">{dnd ? "Сейчас в Windows включён режим «Не беспокоить»: подсказки не показываются." : "Сейчас режим «Не беспокоить» в Windows выключен: подсказки показываются."}</Notice>}
    <SeeAlso items={[{ section: "appearance", label: "Оформление" }]} />
      </Group>
  );
}
