// Что показывает веб-версия (пакет W3, ADR-110). Браузер работает с CRM и командой на сервере; всё, чему нужен
// компьютер — поиск клиентов, локальная модель Ai, резервные копии и перенос базы, обновления приложения, системные
// настройки, отправка почты через SMTP, — в вебе скрыто, а не показывает ошибку «недоступно» по нажатию.

import { isWeb } from "../api/backend";
import type { ModuleId } from "./modules";
import type { SettingsSection } from "../state/store";

/**
 * Разделы настроек веб-версии: учётная запись и оформление. «Уведомления» — системные уведомления компьютера и
 * события поиска; в браузере новое показывает колокольчик и счётчики чата.
 */
export const WEB_SETTINGS: ReadonlySet<SettingsSection> = new Set<SettingsSection>(["account", "appearance"]);
/** Модули рейки веб-версии: CRM и команда (поиск клиентов работает только в приложении). */
export const WEB_MODULES: ReadonlySet<ModuleId> = new Set<ModuleId>(["crm", "team"]);

export const settingsAvailable = (id: SettingsSection, web = isWeb): boolean => !web || WEB_SETTINGS.has(id);
export const moduleAvailable = (id: ModuleId, web = isWeb): boolean => !web || WEB_MODULES.has(id);
/** Ai — локальная модель на компьютере пользователя и облачные модели, ключи которых хранит приложение. */
export const aiAvailable = (web = isWeb): boolean => !web;
