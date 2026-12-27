// Настройки локальной модели («Ai»): загрузка и сохранение.

import { useEffect, useState, useSyncExternalStore } from "react";
import { api } from "../api";
import type { AiCaps } from "../api/types";
import { type AiConfig, type HubConfig, defaultHub, normalizeHub } from "../lib/hub";
import type { AiChatKind } from "../lib/hub";
import type { CloudConfig } from "../lib/cloudAi";
import { cloudCaps, loadCloudAi, loadCloudModels, useCloudAi } from "./cloudAi";
import { clearChat } from "./ai";
import { attempt, useStore } from "./store";

let cfg: HubConfig = defaultHub();
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

export const getHub = (): HubConfig => cfg;
export const useHub = (): HubConfig => useSyncExternalStore(subscribe, getHub);

export async function loadHub(): Promise<void> {
  capsCache.clear();
  await loadCloudAi();
  try {
    cfg = normalizeHub(await api.hubLoad());
  } catch {
    cfg = defaultHub();
  }
  emit();
}

async function persist(next: HubConfig): Promise<boolean> {
  const prev = cfg;
  cfg = next;
  emit();
  if ((await attempt(() => api.hubSave(next))) === undefined) { cfg = prev; emit(); return false; }
  return true;
}

export const saveAi = (patch: Partial<AiConfig>) => persist({ ...cfg, ai: { ...cfg.ai, ...patch } });
/** Согласие читать данные CRM даётся одному провайдеру: при смене провайдера оно снимается. */
export const saveCloud = (patch: Partial<CloudConfig>) => {
  const cloud = { ...cfg.cloud, ...patch };
  if (cloud.provider !== cfg.cloud.provider && !patch.allow) cloud.allow = cloud.allow.filter((g) => g !== "read");
  return persist({ ...cfg, cloud });
};
export const setChatKind = (chat: AiChatKind) => persist({ ...cfg, chat });

// ---------------------------------------------------------------- что понимает модель

export const UNKNOWN_CAPS: AiCaps = { vision: null, audio: null };
const capsCache = new Map<string, Promise<AiCaps>>();

/** Понимает ли модель изображения и звук: спрашивает ядро один раз на адрес и модель. Ошибка — «неизвестно», без повторов до перезапуска. */
export function aiCaps(ai: Pick<AiConfig, "baseUrl" | "apiKey" | "model">): Promise<AiCaps> {
  if (!ai.baseUrl.trim() || !ai.model.trim()) return Promise.resolve(UNKNOWN_CAPS);
  const key = `${ai.baseUrl.trim()}\n${ai.model.trim()}`;
  let p = capsCache.get(key);
  if (!p) {
    p = api.aiCapabilities(ai.baseUrl.trim(), ai.apiKey || undefined, ai.model.trim()).catch(() => UNKNOWN_CAPS);
    capsCache.set(key, p);
  }
  return p;
}

/** Возможности текущей модели; пока ответ не пришёл — «неизвестно». */
export function useAiCaps(): AiCaps {
  const { ai } = useHub();
  const [caps, setCaps] = useState<{ key: string; caps: AiCaps } | null>(null);
  const key = `${ai.baseUrl}\n${ai.model}`;
  useEffect(() => {
    let live = true;
    void aiCaps(ai).then((c) => { if (live) setCaps({ key, caps: c }); });
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return caps?.key === key ? caps.caps : UNKNOWN_CAPS;
}

/** Возможности модели открытой вкладки чата. Список моделей облака подгружается, только когда вкладка «Облако» открыта. */
export function useChatCaps(kind: AiChatKind): AiCaps {
  const local = useAiCaps();
  const { cloud } = useHub();
  const state = useCloudAi();
  useEffect(() => { if (kind === "cloud" && cloud.provider) void loadCloudModels(cloud.provider); }, [kind, cloud.provider, state.connections]);
  return kind === "local" ? local : cloudCaps(cloud.provider, cloud.provider ? cloud.models[cloud.provider] ?? "" : "", state);
}

/** Загружает настройки при входе. Вызывается один раз из оболочки. */
export function useHubSync(): void {
  const user = useStore((s) => s.session?.id ?? null);
  useEffect(() => {
    // Разговор одной учётной записи не должен достаться другой (и уйти провайдеру по её ключу).
    clearChat();
    if (!user) return;
    void loadHub();
  }, [user]);
}
