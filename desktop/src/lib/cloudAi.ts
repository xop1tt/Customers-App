// Облачные модели Ai: каталог провайдеров для интерфейса и настройки без секретов.
// Ключи хранит ядро (`cloud_ai_*`) и в окно не отдаёт; адреса провайдеров тоже знает только ядро. Здесь — названия,
// подсказки и страницы, где берут ключ. Список провайдеров сверяется с ядром тестом `interface_catalog_lists_the_same_providers`.

import { AI_GROUPS, type AiGroup } from "./hub";

export type CloudProvider =
  | "openai" | "anthropic" | "gemini" | "xai" | "deepseek" | "mistral" | "qwen" | "moonshot" | "zai" | "minimax" | "yandex"
  | "cohere" | "perplexity" | "openrouter" | "groq" | "together" | "fireworks" | "cerebras" | "huggingface" | "custom";

export interface CloudProviderInfo { id: CloudProvider; title: string; hint: string; /** Где взять ключ. */ keys: string }

export const CLOUD_PROVIDERS: CloudProviderInfo[] = [
  { id: "openai", title: "OpenAI (GPT)", hint: "Ключ API оплачивается отдельно от подписки ChatGPT.", keys: "https://platform.openai.com/api-keys" },
  { id: "anthropic", title: "Anthropic (Claude)", hint: "Ключ API оплачивается отдельно от подписки Claude.", keys: "https://platform.claude.com/settings/keys" },
  { id: "gemini", title: "Google (Gemini)", hint: "Ключ из Google AI Studio.", keys: "https://aistudio.google.com/apikey" },
  { id: "xai", title: "xAI (Grok)", hint: "Ключ из консоли xAI.", keys: "https://console.x.ai" },
  { id: "deepseek", title: "DeepSeek", hint: "Серверы в Китае.", keys: "https://platform.deepseek.com/api_keys" },
  { id: "mistral", title: "Mistral", hint: "Европейский провайдер.", keys: "https://console.mistral.ai/api-keys" },
  { id: "qwen", title: "Alibaba (Qwen)", hint: "Ключ Model Studio для региона «Сингапур». Для другого региона выберите «Другой провайдер» и укажите его адрес.", keys: "https://modelstudio.console.alibabacloud.com" },
  { id: "moonshot", title: "Moonshot (Kimi)", hint: "Ключ международной платформы Kimi.", keys: "https://platform.kimi.ai" },
  { id: "zai", title: "Z.ai (GLM)", hint: "Обычный ключ API, не Coding Plan.", keys: "https://z.ai/manage-apikey/apikey-list" },
  { id: "minimax", title: "MiniMax", hint: "Ключ международной платформы MiniMax.", keys: "https://platform.minimax.io" },
  { id: "yandex", title: "Yandex AI Studio", hint: "Нужны ключ API сервисного аккаунта и идентификатор каталога.", keys: "https://aistudio.yandex.ru" },
  { id: "cohere", title: "Cohere", hint: "Ключ из панели Cohere.", keys: "https://dashboard.cohere.com/api-keys" },
  { id: "perplexity", title: "Perplexity", hint: "Модели разных компаний через Perplexity. Если нужной нет в списке, введите её название.", keys: "https://docs.perplexity.ai" },
  { id: "openrouter", title: "OpenRouter", hint: "Сотни моделей разных компаний по одному ключу.", keys: "https://openrouter.ai/keys" },
  { id: "groq", title: "Groq", hint: "Быстрые открытые модели.", keys: "https://console.groq.com/keys" },
  { id: "together", title: "Together AI", hint: "Открытые модели.", keys: "https://api.together.ai/settings/api-keys" },
  { id: "fireworks", title: "Fireworks AI", hint: "Открытые модели.", keys: "https://app.fireworks.ai" },
  { id: "cerebras", title: "Cerebras", hint: "Быстрые открытые модели.", keys: "https://cloud.cerebras.ai" },
  { id: "huggingface", title: "Hugging Face", hint: "Нужен токен с правом «Make calls to Inference Providers».", keys: "https://huggingface.co/settings/tokens" },
  { id: "custom", title: "Другой провайдер (OpenAI-совместимый)", hint: "Любой сервис с адресом вида https://…/v1 и методом /chat/completions.", keys: "" },
];

export const cloudProvider = (id: string | null): CloudProviderInfo | undefined => CLOUD_PROVIDERS.find((p) => p.id === id);
/** Короткое имя для строк «данные уходят в …». */
export const cloudTitle = (id: string | null): string => (id === "custom" ? "другой провайдер" : cloudProvider(id)?.title ?? "");

/** Подключённый провайдер, как его описывает ядро: без ключа, только его последние знаки. */
export interface CloudConnection { provider: CloudProvider; keyTail: string; baseUrl: string }

export interface CloudConfig {
  /** С кем идёт разговор во вкладке «Облако». */
  provider: CloudProvider | null;
  /** Выбранная модель каждого провайдера. */
  models: Partial<Record<CloudProvider, string>>;
  /** Что разрешено облачной модели. Отдельно от локальной: чтение данных CRM по умолчанию выключено. */
  allow: AiGroup[];
}

/** Источники, чьи лиды облачной модели не показываем: правила Telegram и VK ограничивают передачу их данных третьим лицам. */
export const CLOUD_CLOSED_SOURCES: readonly string[] = ["telegram_channels", "vk_communities"];

export const defaultCloud = (): CloudConfig => ({ provider: null, models: {}, allow: ["navigate", "settings"] });

export function normalizeCloud(raw: unknown): CloudConfig {
  const o = (raw && typeof raw === "object" ? raw : {}) as { provider?: unknown; models?: unknown; allow?: unknown };
  const d = defaultCloud();
  const known = (id: unknown): id is CloudProvider => CLOUD_PROVIDERS.some((p) => p.id === id);
  const models = o.models && typeof o.models === "object" ? Object.entries(o.models).filter(([k, v]) => known(k) && typeof v === "string") : [];
  return {
    provider: known(o.provider) ? o.provider : null,
    models: Object.fromEntries(models),
    allow: Array.isArray(o.allow) ? o.allow.filter((g): g is AiGroup => AI_GROUPS.some((x) => x.id === g)) : d.allow,
  };
}
