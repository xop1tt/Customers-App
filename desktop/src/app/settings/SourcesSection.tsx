import { useContext, useState } from "react";
import { api } from "../../api";
import type { OsmCategory, SearchSettings } from "../../api/types";
import { intervalTitle, plural, shortRelative } from "../../lib/format";
import { SOURCES, type SourceMeta, INTERVAL_OPTIONS, sourceItemCount, sourceSettings } from "../../lib/sources";
import { feedUrl, keyword, region, telegramChannel, vkCommunity } from "../../lib/sourceInput";
import { Button, Checkbox, Group, Notice, NumberInput, PasswordInput, Select, SettingRow, SubContext, Switch, Tag, TextInput, ValueList } from "../../ui/kit";
import { SourceList } from "./SourceList";
import { confirmDialog } from "../../ui/overlay";
import { attempt, refreshOverview, toast, updateSettings, useStore } from "../../state/store";
import { startSearch } from "../../state/actions";

const intervals = (extra?: number[]) => [...new Set([...INTERVAL_OPTIONS, ...(extra ?? [])])].sort((a, b) => a - b).map((h) => ({ value: h, label: intervalTitle(h) }));

export function SourcesSection() {
  const overview = useStore((s) => s.overview);
  const states = useStore((s) => s.snap.sources);
  const search = useStore((s) => s.search);
  const sub = useContext(SubContext);
  if (!overview) return null;
  const meta = SOURCES.find((s) => s.key === sub) ?? (SOURCES[0] as SourceMeta);
  const cfg = sourceSettings(overview.settings, meta.group);
  const st = states.find((s) => s.source === meta.key);
  const n = sourceItemCount(overview.settings, meta.group);
  return (
    <>
      <Group>
        <SettingRow title={meta.title} hint={meta.note}>
          <Switch checked={cfg.enabled} label={`Включить ${meta.title}`} onChange={(v) => void setSourceEnabled(meta, v)} />
        </SettingRow>
        <SettingRow title="Состояние" hint={cfg.enabled ? `${n} ${plural(n, "запись", "записи", "записей")}${st?.last_success_at ? ` · последняя проверка ${shortRelative(st.last_success_at)}` : ""}` : "Выключен"}>
          {st && st.consecutive_failures > 0 && cfg.enabled && <Tag tone="orange" title={st.last_error ?? undefined}>сбои</Tag>}
        </SettingRow>
      </Group>
      {meta.rules && (
        <p className="group-note">
          Правила площадки ограничивают сбор сообщений. <button type="button" className="link" onClick={() => void api.openUrl(meta.rules!.url)}>Прочитать правила</button>
        </p>
      )}
      {overview.problems[meta.key] && <Notice tone="warn">{overview.problems[meta.key]}</Notice>}
      <SourceEditor meta={meta} settings={overview.settings} hasVk={overview.hasVkToken} />
      <Group title="Действия">
        <SettingRow title="Проверить сейчас" hint={meta.group === "osm" ? "Запустит поиск только по этому источнику." : "Запустит поиск только по этому источнику: по всем записям, в том числе со своей частотой."}>
          <Button icon="play" disabled={search.running || !cfg.enabled} onClick={() => void startSearch([meta.key])}>Запустить</Button>
        </SettingRow>
        <SettingRow title="Сбросить историю источника" hint="Источник снова обработает записи, которые уже видел. Лиды в базе не удаляются.">
          <Button variant="danger" onClick={async () => {
            const ok = await confirmDialog({ title: `Сбросить историю источника «${meta.title}»?`, message: "При следующем поиске источник заново пройдёт по доступным записям.", confirm: "Сбросить", danger: true });
            if (ok) { await attempt(() => api.resetSourceMemory(meta.key)); toast("Память источника очищена"); }
          }}>Сбросить</Button>
        </SettingRow>
      </Group>
    </>
  );
}

/** Перед включением источника, чьи правила ограничивают сбор, человек видит предупреждение и решает сам (ADR-119). */
async function setSourceEnabled(meta: SourceMeta, on: boolean) {
  if (on && meta.rules && !(await confirmDialog({ title: `Включить ${meta.title}?`, message: meta.rules.message, confirm: "Включить" }))) return;
  await updateSettings((s) => { sourceSettings(s, meta.group).enabled = on; });
}

function IntervalRow({ hours, onChange, own }: { hours: number; onChange: (h: number) => void; own?: boolean }) {
  return (
    <SettingRow title="Как часто проверять" hint={own ? "Для записей с частотой «По умолчанию». Запись со своей частотой проверяется только по своему расписанию, отдельно от остальных." : "Источник проверяется не чаще этого интервала, даже если поиск запущен вручную чаще."}>
      <Select width={190} value={hours} options={intervals([hours])} onChange={onChange} label="Интервал" />
    </SettingRow>
  );
}

const rejectedToast = (what: string) => (r: string[]) => toast(`Не удалось добавить (${what}): ${r.slice(0, 3).join(", ")}${r.length > 3 ? "…" : ""}`, "error");

function SourceEditor({ meta, settings, hasVk }: { meta: SourceMeta; settings: SearchSettings; hasVk: boolean }) {
  const set = (f: (s: SearchSettings) => void) => void updateSettings(f);
  switch (meta.group) {
    case "rss":
      return (
        <>
          <Group title="Ленты" isNew="2026-12-source-rss">
            <SourceList label="Ленты" values={settings.rss.feeds} items={settings.rss.items} onChange={(feeds, items) => set((s) => { s.rss.feeds = feeds; s.rss.items = items; })} normalize={feedUrl} placeholder="Адрес ленты, например https://www.fl.ru/rss/all.xml" emptyText="Лент пока нет." onRejected={rejectedToast("ссылки")} />
          </Group>
          <Group title="Ключевые слова" note="Если слова заданы, берутся только записи, где встречается хотя бы одно из них. Пусто: подходят все записи.">
            <ValueList items={settings.rss.keywords} onChange={(keywords) => set((s) => { s.rss.keywords = keywords; })} normalize={keyword} placeholder="Слово или фраза" />
          </Group>
          <Group title="Расписание"><IntervalRow own hours={settings.rss.intervalHours} onChange={(h) => set((s) => { s.rss.intervalHours = h; })} /></Group>
        </>
      );
    case "telegram":
      return (
        <>
          <Group title="Каналы" isNew="2026-12-source-telegram" note="Нужны публичные каналы с веб-просмотром (t.me/s/…). Можно вставить ссылку или имя через @.">
            <SourceList label="Каналы" values={settings.telegram.channels} items={settings.telegram.items} prefix="@" onChange={(channels, items) => set((s) => { s.telegram.channels = channels; s.telegram.items = items; })} normalize={telegramChannel} placeholder="@канал или https://t.me/канал" emptyText="Каналов пока нет." onRejected={rejectedToast("каналы")} />
          </Group>
          <Group title="Ключевые слова">
            <ValueList items={settings.telegram.keywords} onChange={(keywords) => set((s) => { s.telegram.keywords = keywords; })} normalize={keyword} placeholder="Слово или фраза" />
          </Group>
          <Group title="Параметры">
            <SettingRow title="Страниц на канал" hint="Каждая страница — около 20 последних сообщений."><NumberInput value={settings.telegram.maxPages} min={1} max={10} onChange={(v) => set((s) => { s.telegram.maxPages = v; })} /></SettingRow>
            <IntervalRow own hours={settings.telegram.intervalHours} onChange={(h) => set((s) => { s.telegram.intervalHours = h; })} />
          </Group>
        </>
      );
    case "vk":
      return (
        <>
          <Group title="Сервисный ключ VK" note="Бесплатный ключ приложения создаётся на dev.vk.com. Ключ хранится только на этом устройстве в защищённом хранилище.">
            <VkToken hasToken={hasVk} />
          </Group>
          <Group title="Сообщества" isNew="2026-12-source-vk">
            <SourceList label="Сообщества" values={settings.vk.communities} items={settings.vk.items} onChange={(communities, items) => set((s) => { s.vk.communities = communities; s.vk.items = items; })} normalize={vkCommunity} placeholder="Ссылка или короткое имя сообщества" emptyText="Сообществ пока нет." onRejected={rejectedToast("сообщества")} />
          </Group>
          <Group title="Ключевые слова">
            <ValueList items={settings.vk.keywords} onChange={(keywords) => set((s) => { s.vk.keywords = keywords; })} normalize={keyword} placeholder="Слово или фраза" />
          </Group>
          <Group title="Параметры">
            <SettingRow title="Записей на странице"><NumberInput value={settings.vk.pageSize} min={5} max={100} step={5} onChange={(v) => set((s) => { s.vk.pageSize = v; })} /></SettingRow>
            <SettingRow title="Страниц на сообщество"><NumberInput value={settings.vk.maxPages} min={1} max={10} onChange={(v) => set((s) => { s.vk.maxPages = v; })} /></SettingRow>
            <IntervalRow own hours={settings.vk.intervalHours} onChange={(h) => set((s) => { s.vk.intervalHours = h; })} />
          </Group>
        </>
      );
    case "osm":
      return <OsmEditor settings={settings} set={set} />;
  }
}

function VkToken({ hasToken }: { hasToken: boolean }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async (value: string) => {
    setBusy(true);
    const ok = await attempt(async () => { await api.setVkToken(value); return true; });
    setBusy(false);
    if (ok) { setToken(""); await refreshOverview(); toast(value ? "Ключ сохранён" : "Ключ удалён"); }
  };
  return (
    <SettingRow title={hasToken ? "Ключ сохранён" : "Ключ не задан"} hint={hasToken ? "Чтобы заменить, введите новый ключ." : "Без ключа источник не работает."} stack>
      <div className="row" style={{ width: "100%" }}>
        <div className="grow"><PasswordInput value={token} onChange={setToken} placeholder="Сервисный ключ" aria-label="Сервисный ключ VK" /></div>
        <Button variant="primary" busy={busy} disabled={!token.trim()} onClick={() => void save(token.trim())}>Сохранить</Button>
        {hasToken && <Button variant="danger" onClick={() => void save("")}>Удалить</Button>}
      </div>
    </SettingRow>
  );
}

function OsmEditor({ settings, set }: { settings: SearchSettings; set: (f: (s: SearchSettings) => void) => void }) {
  const osm = settings.osm;
  const groups = new Map<string, OsmCategory[]>();
  for (const c of osm.categories) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
  const enabledCount = osm.categories.filter((c) => c.enabled).length;
  const [more, setMore] = useState(false);
  return (
    <>
      <Group title="Регионы" note="Название города или области, как на карте: «Казань», «Санкт-Петербург», «Республика Татарстан».">
        <ValueList items={osm.regions} onChange={(regions) => set((s) => { s.osm.regions = regions; })} normalize={region} placeholder="Город или регион" emptyText="Регионов пока нет: поиск по организациям не запустится." />
      </Group>
      <Group title={`Категории организаций (${enabledCount} из ${osm.categories.length})`}
        action={<><Button small variant="ghost" onClick={() => set((s) => { s.osm.categories.forEach((c) => { c.enabled = true; }); })}>Все</Button><Button small variant="ghost" onClick={() => set((s) => { s.osm.categories.forEach((c) => { c.enabled = false; }); })}>Ничего</Button></>}>
        <div className="cats">
          {[...groups.entries()].map(([g, list]) => (
            <div key={g} className="cat">
              <Checkbox
                checked={list.every((c) => c.enabled)}
                indeterminate={list.some((c) => c.enabled) && !list.every((c) => c.enabled)}
                onChange={(v) => set((s) => { s.osm.categories.filter((c) => c.group === g).forEach((c) => { c.enabled = v; }); })}
                label={list[0]?.label ?? g}
              />
              {list.length > 1 && (
                <ul className="cat-sub">
                  {list.map((c) => <li key={c.key}><Checkbox checked={c.enabled} onChange={(v) => set((s) => { const t = s.osm.categories.find((x) => x.key === c.key); if (t) t.enabled = v; })} label={c.label} /></li>)}
                </ul>
              )}
            </div>
          ))}
        </div>
      </Group>
      <Group title="Параметры">
        <SettingRow title="Проверять сайты организаций" hint="Приложение открывает сайт и отмечает, работает ли он, есть ли HTTPS и мобильная версия."><Switch checked={osm.checkWebsites} onChange={(v) => set((s) => { s.osm.checkWebsites = v; })} /></SettingRow>
        <SettingRow title="Новых организаций за запуск" hint="Ограничивает нагрузку на бесплатный сервис карт."><NumberInput value={osm.maxNewPerRun} min={5} max={500} step={5} onChange={(v) => set((s) => { s.osm.maxNewPerRun = v; })} /></SettingRow>
        <SettingRow title="Обновлять данные не реже" hint="Через сколько дней повторно запрашивать уже найденные организации."><NumberInput value={osm.refreshDays} min={1} max={365} suffix="дн." width={130} onChange={(v) => set((s) => { s.osm.refreshDays = v; })} /></SettingRow>
        <SettingRow title="Перепроверять сайт через" hint="Через сколько дней заново проверять сайт организации."><NumberInput value={osm.recheckDays} min={1} max={365} suffix="дн." width={130} onChange={(v) => set((s) => { s.osm.recheckDays = v; })} /></SettingRow>
        <IntervalRow hours={osm.intervalHours} onChange={(h) => set((s) => { s.osm.intervalHours = h; })} />
      </Group>
      <Group title="Дополнительно">
        <SettingRow title="Сервер Overpass" hint="Адрес API карт. Менять нужно, только если основной сервер недоступен." stack>
          {more ? <TextInput value={osm.endpoint} onChange={(v) => set((s) => { s.osm.endpoint = v; })} aria-label="Адрес Overpass" /> : <Button small variant="subtle" onClick={() => setMore(true)}>Показать адрес</Button>}
        </SettingRow>
      </Group>
      <p className="group-note">Данные © участники OpenStreetMap, лицензия ODbL.</p>
    </>
  );
}
