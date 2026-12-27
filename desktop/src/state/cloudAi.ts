// Облачные модели Ai: какие провайдеры подключены и какие у них модели. Ключей здесь нет — только ответы ядра.

import { useSyncExternalStore } from "react";
import { api } from "../api";
import type { AiCaps, CloudAiModel } from "../api/types";
import type { CloudConnection, CloudProvider } from "../lib/cloudAi";
import { errText } from "./store";

export interface ModelList { items: CloudAiModel[]; loading: boolean; error: string | null }
interface State { connections: CloudConnection[]; models: Partial<Record<CloudProvider, ModelList>> }

let state: State = { connections: [], models: {} };
const subs = new Set<() => void>();
const set = (p: Partial<State>) => { state = { ...state, ...p }; subs.forEach((f) => f()); };
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
const setModels = (id: CloudProvider, m: ModelList) => set({ models: { ...state.models, [id]: m } });

export const getCloudAi = (): State => state;
export const useCloudAi = (): State => useSyncExternalStore(subscribe, getCloudAi);
export const isConnected = (id: CloudProvider | null, s: State = state): id is CloudProvider => !!id && s.connections.some((c) => c.provider === id);

export async function loadCloudAi(): Promise<void> {
  try {
    set({ connections: await api.cloudAiState(), models: {} });
  } catch {
    set({ connections: [], models: {} });
  }
}

/** Проверить ключ и подключить. Ошибка проверки — исключение с понятным текстом, прежнее подключение остаётся. */
export async function connectCloud(id: CloudProvider, key: string, baseUrl: string, folder: string): Promise<CloudAiModel[]> {
  const items = await api.cloudAiConnect(id, key, baseUrl, folder);
  set({ connections: await api.cloudAiState() });
  setModels(id, { items, loading: false, error: null });
  return items;
}

export async function disconnectCloud(id: CloudProvider): Promise<void> {
  await api.cloudAiDisconnect(id);
  set({ connections: await api.cloudAiState(), models: { ...state.models, [id]: undefined } });
}

/** Загружает список моделей подключённого провайдера один раз; повтор — по кнопке (`force`). */
export async function loadCloudModels(id: CloudProvider, force = false): Promise<void> {
  if (!isConnected(id) || state.models[id]?.loading || (state.models[id] && !force)) return;
  const items = state.models[id]?.items ?? [];
  setModels(id, { items, loading: true, error: null });
  try {
    setModels(id, { items: await api.cloudAiModels(id), loading: false, error: null });
  } catch (e) {
    setModels(id, { items, loading: false, error: errText(e) });
  }
}

/** Что понимает модель: из списка провайдера; введённая вручную — «неизвестно», файл уйдёт на пробу. */
export function cloudCaps(id: CloudProvider | null, model: string, s: State = state): AiCaps {
  const m = id ? s.models[id]?.items.find((x) => x.id === model) : undefined;
  return { vision: m?.vision ?? null, audio: m?.audio ?? null };
}
