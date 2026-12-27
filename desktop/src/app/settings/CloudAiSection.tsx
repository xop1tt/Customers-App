// Облачные модели Ai: выбор провайдера, подключение по своему ключу, модель и что ей доступно.
// Введённый ключ живёт в поле только до проверки: ядро кладёт его в защищённое хранилище и обратно не отдаёт.

import { useEffect, useState } from "react";
import { AI_GROUPS, type AiGroup } from "../../lib/hub";
import { CLOUD_PROVIDERS, type CloudProvider, cloudProvider, cloudTitle } from "../../lib/cloudAi";
import { confirmDialog } from "../../ui/overlay";
import { Button, Group, Notice, PasswordInput, Select, SettingRow, Switch, TextInput } from "../../ui/kit";
import { clearChat } from "../../state/ai";
import { connectCloud, disconnectCloud, isConnected, loadCloudModels, useCloudAi } from "../../state/cloudAi";
import { getHub, saveCloud, setChatKind, useHub } from "../../state/hub";
import { openLink } from "../../state/actions";
import { attempt, errText, openSettings, toggleAi } from "../../state/store";

/** Со скольких моделей показывать поле поиска над списком. */
const SEARCH_FROM = 15;

const CLOUD_GROUP_HINTS: Record<AiGroup, string> = {
  read: "Лиды, контакты, сделки и имена сотрудников, которые модель запросит, уйдут провайдеру",
  navigate: "Переходить между экранами и окнами",
  settings: "Тема, масштаб, язык и подобное",
  data: "Заметки, задачи, ответственные, избранное, удаление лидов. Подтверждения — как у локальной модели",
};

export function CloudAiSection() {
  const { ai, cloud } = useHub();
  const state = useCloudAi();
  const [shown, setShown] = useState<CloudProvider>(cloud.provider ?? "openai");
  const [key, setKey] = useState("");
  const [url, setUrl] = useState("");
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [find, setFind] = useState("");
  const info = cloudProvider(shown)!;
  const link = state.connections.find((c) => c.provider === shown);
  const list = state.models[shown];
  const model = cloud.models[shown] ?? "";
  useEffect(() => { if (link) void loadCloudModels(shown); }, [shown, link]);

  const pick = (id: CloudProvider) => {
    setShown(id); setKey(""); setUrl(""); setFolder(""); setFind(""); setStatus(null);
    if (isConnected(id)) use(id);
  };
  /** Сделать провайдера собеседником вкладки «Облако». Разговор с прежним ему не пересылается. */
  const use = (id: CloudProvider) => {
    if (getHub().cloud.provider === id) return;
    clearChat("cloud");
    void saveCloud({ provider: id });
  };
  const connect = async () => {
    setBusy(true); setStatus(null);
    try {
      const models = await connectCloud(shown, key, url.trim(), folder.trim());
      setKey("");
      use(shown);
      setStatus({ ok: true, text: models.length ? `Подключено. Моделей: ${models.length}. Выберите нужную ниже.` : "Подключено. Провайдер не отдал список моделей: введите название модели ниже." });
    } catch (e) {
      setStatus({ ok: false, text: errText(e) });
    }
    setBusy(false);
  };
  const disconnect = async () => {
    await attempt(async () => {
      await disconnectCloud(shown);
      if (getHub().cloud.provider !== shown) return;
      clearChat("cloud");
      await saveCloud({ provider: CLOUD_PROVIDERS.find((p) => isConnected(p.id))?.id ?? null });
    });
    setStatus(null);
  };
  const setModel = (v: string) => void saveCloud({ models: { ...cloud.models, [shown]: v } });
  const toggle = async (g: AiGroup, on: boolean) => {
    // Чтение CRM — передача данных клиентов третьему лицу: согласие с названием провайдера и списком того, что уйдёт.
    if (g === "read" && on && !(await confirmDialog({
      title: "Разрешить облаку читать данные CRM?",
      message: `Провайдер: ${cloudTitle(cloud.provider) || "не выбран"}. Ему уйдут лиды, контакты, сделки, задачи и имена сотрудников, которые запросит модель, вместе с телефонами. Для передачи персональных данных клиентов нужно основание, например их согласие.`,
      confirm: "Разрешить",
    }))) return;
    await saveCloud({ allow: on ? [...new Set([...cloud.allow, g])] : cloud.allow.filter((x) => x !== g) });
  };

  const names = (list?.items ?? []).map((m) => m.id);
  const matching = names.filter((n) => n === model || n.toLowerCase().includes(find.trim().toLowerCase()));

  return (
    <>
      <Group title="Провайдер и модель" sub="providers" isNew="2026-12-cloud-ai" note="Запросы идут с этого компьютера прямо провайдеру и оплачиваются по его тарифу с вашего счёта. Customers их не видит и не хранит. Указания модели, режим подтверждений и число шагов — общие с локальной моделью.">
        {!ai.enabled && <Notice tone="warn" action={<Button small onClick={() => openSettings("ai", "model")}>Открыть</Button>}>Помощник Ai выключен. Включите его в разделе «Локальная модель».</Notice>}
        <Notice tone="warn">Всё, что вы напишете во вкладке «Облако», и приложенные файлы уходят выбранному провайдеру. Не отправляйте персональные данные клиентов, если не имеете права передавать их третьим лицам.</Notice>
        <SettingRow title="Провайдер" hint={info.hint}>
          <Select width={280} value={shown} label="Облачный провайдер" disabled={busy}
            options={CLOUD_PROVIDERS.map((p) => ({ value: p.id, label: p.title, ...(isConnected(p.id, state) ? { hint: "Подключён" } : {}) }))} onChange={pick} />
        </SettingRow>
        {link ? (
          <SettingRow title="Подключение" hint={`${link.baseUrl ? `${link.baseUrl}. ` : ""}Ключ${link.keyTail ? ` …${link.keyTail}` : ""} хранится в защищённом хранилище Windows на этом компьютере.`}>
            <Button icon="trash" onClick={() => void disconnect()}>Отключить и удалить ключ</Button>
          </SettingRow>
        ) : (
          <>
            {shown === "custom" && (
              <SettingRow title="Адрес провайдера" hint="Адрес OpenAI-совместимого API, начинается с https://." stack>
                <TextInput value={url} onChange={setUrl} placeholder="https://api.example.com/v1" aria-label="Адрес провайдера" />
              </SettingRow>
            )}
            {shown === "yandex" && (
              <SettingRow title="Идентификатор каталога" hint="Виден в консоли Yandex Cloud рядом с названием каталога." stack>
                <TextInput value={folder} onChange={setFolder} placeholder="b1g…" aria-label="Идентификатор каталога" />
              </SettingRow>
            )}
            <SettingRow title="Ключ API" hint={info.keys ? <button type="button" className="link" onClick={() => void openLink(info.keys)}>Где взять ключ</button> : undefined} stack>
              <PasswordInput value={key} onChange={setKey} placeholder="Вставьте ключ" aria-label="Ключ API" onKeyDown={(e) => { if (e.key === "Enter" && key.trim() && !busy) void connect(); }} />
            </SettingRow>
            <SettingRow title="Подключение" hint="Проверяет ключ у провайдера и сохраняет его.">
              <Button variant="primary" icon="cloud" busy={busy} disabled={!key.trim() || (shown === "custom" && !url.trim()) || (shown === "yandex" && !folder.trim())} onClick={() => void connect()}>Подключить</Button>
            </SettingRow>
          </>
        )}
        {status && <Notice tone={status.ok ? "ok" : "error"}>{status.text}</Notice>}
        {link && (
          <>
            {list?.error && <Notice tone="error" action={<Button small onClick={() => void loadCloudModels(shown, true)}>Повторить</Button>}>{list.error}</Notice>}
            {names.length > SEARCH_FROM && (
              <SettingRow title="Найти модель" hint={`Подходит: ${matching.length} из ${names.length}`}>
                <TextInput value={find} onChange={setFind} placeholder="Часть названия" aria-label="Найти модель" />
              </SettingRow>
            )}
            {names.length > 0 && (
              <SettingRow title="Модель" hint="Цена зависит от модели, смотрите тарифы провайдера.">
                <Select width={280} value={model} label="Модель провайдера" placeholder="Выберите модель" disabled={!matching.length} options={matching.map((m) => ({ value: m, label: m }))} onChange={setModel} />
              </SettingRow>
            )}
            <SettingRow title={names.length ? "Или введите название" : "Модель"} hint={list?.loading ? "Загружаем список моделей…" : "Точно как в документации провайдера."}>
              <TextInput value={model} onChange={(v) => setModel(v.trim())} placeholder="Название модели" aria-label="Название облачной модели" />
            </SettingRow>
            <SettingRow title="Чат" hint="Вкладка «Облако» в чате Ai.">
              <Button icon="bot" disabled={!model || !ai.enabled} onClick={() => { void setChatKind("cloud"); openSettings(null); toggleAi(true); }}>Открыть чат</Button>
            </SettingRow>
          </>
        )}
      </Group>

      <Group title="Что доступно облаку" sub="access" note="Настройки локальной модели на облако не распространяются. Удаление подтверждается всегда. После чтения лидов или CRM облачная модель спрашивает и перед любой правкой. Лиды из Telegram и VK ей не показываются: это ограничивают правила площадок. При смене провайдера чтение данных выключается.">
        {AI_GROUPS.map((g) => (
          <SettingRow key={g.id} title={g.title} hint={CLOUD_GROUP_HINTS[g.id]}>
            <Switch checked={cloud.allow.includes(g.id)} onChange={(v) => void toggle(g.id, v)} label={`Разрешить облаку: ${g.title}`} />
          </SettingRow>
        ))}
      </Group>
    </>
  );
}
