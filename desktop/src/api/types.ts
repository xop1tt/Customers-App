// Типы данных, которые отдаёт Rust-ядро. Имена полей совпадают с JSON команд.

import type { LanguageChoice } from "../lib/i18n";

export type LeadKind = "order" | "organization";
export type Relevance = "high" | "medium" | "low" | "rejected";

export interface ExternalResult {
  service: string;
  processed_at?: string;
  ok: boolean;
  score?: number;
  label?: string;
  error?: string;
}

export interface LeadData {
  kind: LeadKind;
  source: string;
  external_id: string;
  title: string;
  url: string;
  description: string;
  published_at?: string;
  discovered_at?: string;
  budget?: number;
  currency?: string;
  region?: string;
  contacts: Record<string, string>;
  category?: string;
  project_type?: string;
  customer_name?: string;
  address?: string;
  phone?: string;
  website?: string;
  facts: string[];
  assumptions: string[];
  score: number;
  relevance: Relevance;
  score_reasons: string[];
  status: string;
  external_results: ExternalResult[];
  /** Отметка «перенесён в CRM» (Customers 2.0). */
  crm?: { workspace_id: string; company_id: string; contact_id: string | null; deal_id: string | null; converted_at: string };
}

export interface Lead {
  id: string;
  data: LeadData;
  discoveredAt: string;
  favorite: boolean;
  archived: boolean;
  excluded: boolean;
  seen: boolean;
  note: string;
  phones: string[];
  emails: string[];
}

export interface SourceState {
  source: string;
  last_success_at: string | null;
  last_attempt_at: string | null;
  consecutive_failures: number;
  status: string;
  last_error: string | null;
}

export interface PipelineError {
  id: number;
  at: string | null;
  module: string;
  message: string;
}

export type ExclusionKind = "domain" | "phone" | "email" | "name";

export interface Exclusion {
  id: number;
  kind: ExclusionKind;
  value: string;
  created_at: string | null;
}

export interface SyncLogEntry {
  id: number;
  at: string | null;
  ok: boolean;
  added: number;
  updated: number;
  message: string;
}

export interface LeadEvent {
  id: number;
  at: string | null;
  action: string;
}

export interface Snapshot {
  leads: Lead[];
  sources: SourceState[];
  pipelineErrors: PipelineError[];
  exclusions: Exclusion[];
  syncLog: SyncLogEntry[];
  lastSearchAt: string | null;
  databaseSize: number;
}

export interface CloudUserInfo {
  id: string;
  email: string;
  newEmail: string | null;
  confirmed: boolean;
}

export interface SessionInfo {
  id: string;
  displayName: string;
  /** Аватар в виде data-URL; приходит из облака вместе с остальными настройками. */
  avatar?: string | null;
  cloudUser: CloudUserInfo | null;
  databasePath: string;
}

export interface CallAppInfo {
  id: string;
  title: string;
  installed: boolean;
  opensChat: boolean;
}

export interface DevicePrefs {
  /** Цвет иконок (#RRGGBB) или null — стандартный. */
  accent: string | null;
  /** Свои цвета элементов: buttons, controls, selection, links (ADR-104). */
  accentParts: Record<string, string>;
  /** Размер шрифтов: 0.9–1.3, стандарт 1. */
  fontScale: number;
  theme: "system" | "dark" | "light";
  language: LanguageChoice;
  uiScale: number;
  navWidth: number;
  navOpen: boolean;
  navHidden: boolean;
  inspectorWidth: number;
  inspectorShown: boolean;
  /** Устарело: настройка убрана из интерфейса, строки всегда обычной высоты. */
  compactRows: boolean;
  animations: boolean;
  sidebarHidden: string[];
  sidebarHiddenSources: string[];
  sidebarOrder: string[];
  sidebarSourceOrder: string[];
  sidebarCounts: boolean;
  sidebarSources: boolean;
  sidebarHover: boolean;
  /** Свёрнутые группы боковой панели. */
  sidebarCollapsed: string[];
  lightModeAuto: boolean;
  lightModeThreshold: number;
  /** Искать лиды автоматически, пока идёт экономия энергии. */
  energySearch: boolean;
  /** Проверка обновлений во время экономии энергии, часы; 0 — как обычно. */
  energyUpdateHours: number;
  checkUpdates: boolean;
  updateCheckHours: number;
  lastUpdateCheck: string | null;
  backgroundDownload: boolean;
  /** При каждом запуске заставка проверяет обновления и ставит найденное. */
  checkOnLaunch: boolean;
  /** Скачанное обновление ставится само, пока компьютером не пользуются. */
  installWhenIdle: boolean;
  /** Последняя попытка поставить обновление при запуске (защита от цикла перезапусков). */
  launchInstallVersion?: string | null;
  launchInstallAt?: string | null;
  lastSeenVersion: string | null;
  closeToTray: boolean;
  startMinimized: boolean;
  launchAtLogin: boolean;
  /** Убранные пункты меню значка в трее: open, search, new, sync. */
  trayHidden: string[];
  trayHintShown: boolean;
  lastSection: string;
  listSort: string;
  listSortDescending: boolean;
  reportsOfferAfterCrash: boolean;
  reportsLogErrors: boolean;
  reportsIncludeLog: boolean;
  reportsLastSeen: string | null;
  legacyImported: boolean;
}

export interface AccountPrefs {
  autoSearchMinutes: number;
  /** Сколько последних поисков считать «новыми» (1–50). */
  newLeadsSearches: number;
  signature: string;
  backupDirectory: string;
  autoBackup: boolean;
  /** Частота автоматических копий, часы: 6, 12, 24, 72 или 168. */
  backupHours: number;
  keepBackups: number;
  dataPath: string | null;
  notifyNewLeads: boolean;
  notifyErrors: boolean;
  notifySync: boolean;
  notifyMessages: boolean;
  mailAccount: string;
  mailDelivery: string;
  confirmCalls: boolean;
  confirmCallsVersion: number;
  callApp: string;
  welcomeDone: boolean;
  exportLastTab: string;
}

export interface BootInfo {
  version: string;
  platform: "windows" | "linux";
  cloudAvailable: boolean;
  session: SessionInfo | null;
  device: DevicePrefs;
  error: string | null;
}

export interface SourceReport {
  source: string;
  found: number;
  added: number;
  updated: number;
  duplicates: number;
  skipped: string | null;
  warnings: string[];
  errors: string[];
  failed: boolean;
}

export interface SearchReport {
  sources: SourceReport[];
  cancelled: boolean;
}

export interface SearchStatus {
  running: boolean;
  progress: string | null;
  lastReport: SearchReport | null;
}

export type SyncKind = "idle" | "syncing" | "offline" | "failed";

export interface SyncStatus {
  enabled: boolean;
  kind: SyncKind;
  message: string | null;
  lastSync: string | null;
  pending: number;
  /** Итоги последней синхронизации: отправлено и получено изменений. */
  lastPushed?: number;
  lastPulled?: number;
}

export type UpdatePhase =
  | { phase: "idle" | "checking" | "upToDate" | "available" | "downloading" | "ready" | "installing" }
  | { phase: "failed"; message: string };

/** Что показывает заставка при запуске. */
export type LaunchStage =
  | { stage: "checking" | "opening" }
  | { stage: "downloading"; version: string; size: number | null }
  | { stage: "installing"; version: string };

export interface AvailableUpdateInfo {
  version: string;
  title: string;
  notes: string;
  page: string | null;
  size: number | null;
}

export type UpdateInfo = {
  phase: UpdatePhase["phase"];
  message?: string;
  current: string;
  canUpdate: boolean;
  available: AvailableUpdateInfo | null;
  stagedVersion: string | null;
  lastCheck: string | null;
  releasesPage: string;
};

export interface ReleaseSummary {
  tag: string;
  title: string;
  date: string | null;
  notes: string;
  page: string | null;
  current: boolean;
}

export interface WhatsNewFeature {
  topic: string;
  title: string;
  items: string[];
  preview: string | null;
}

export type WhatsNew = { show: false } | { show: true; version: string; title: string; page: string | null; features: WhatsNewFeature[]; notes: string };

export interface OsmCategory {
  key: string;
  label: string;
  group: string;
  filters: string[];
  enabled: boolean;
  weight: number;
}

/** Сведения о ленте, канале или сообществе. Без `addedAt` — добавлено до ADR-117, без `intervalHours` — «По умолчанию». */
export interface SourceItem { addedAt?: string; intervalHours?: number }

export interface SearchSettings {
  rss: { enabled: boolean; intervalHours: number; feeds: string[]; items?: Record<string, SourceItem>; keywords: string[] };
  telegram: { enabled: boolean; intervalHours: number; channels: string[]; items?: Record<string, SourceItem>; maxPages: number; keywords: string[] };
  vk: { enabled: boolean; intervalHours: number; communities: string[]; items?: Record<string, SourceItem>; pageSize: number; maxPages: number; keywords: string[] };
  osm: {
    enabled: boolean;
    intervalHours: number;
    regions: string[];
    categories: OsmCategory[];
    checkWebsites: boolean;
    refreshDays: number;
    recheckDays: number;
    maxNewPerRun: number;
    endpoint: string;
  };
}

export interface SearchOverview {
  settings: SearchSettings;
  hasVkToken: boolean;
  problems: Record<string, string | null>;
  autoSearchMinutes: number;
}

/** Переносимая копия (G8, ADR-062): создан ли ключ восстановления. */
export interface PortableState {
  hasKey: boolean;
  extension: string;
  keyLength: number;
}

export interface BackupFile {
  name: string;
  path: string;
  size: number;
  modifiedAt: string | null;
}

export interface DriveInfo {
  service: string;
  title: string;
  subtitle: string;
  kind: "oauth" | "webdav";
  provider: string | null;
  connected: boolean;
  connectedAt: string | null;
  available: boolean;
  defaultUrl: string;
  passwordPage: string | null;
  passwordOptional: boolean;
  webdavUrl: string | null;
  login: string | null;
}

export interface ProviderInfo {
  provider: string;
  clientIdLabel: string;
  consolePage: string;
  needsSecret: boolean;
  buildVariable: string;
  builtIn: boolean;
  hasKey: boolean;
}

export interface DrivesState {
  drives: DriveInfo[];
  providers: ProviderInfo[];
  redirect: string;
  busy: string | null;
}

export interface MailAccount {
  provider: string;
  host: string;
  port: number;
  security: "tls" | "startTls";
  username: string;
  fromAddress: string;
  fromName: string;
  copyToSelf: boolean;
}

export interface MailProviderInfo {
  id: string;
  title: string;
  host: string;
  port: number;
  security: "tls" | "startTls";
  passwordPage: string | null;
  hint: string;
}

export interface MailState {
  account: MailAccount | null;
  delivery: "mailApp" | "smtp";
  hasPassword: boolean;
  smtpReady: boolean;
  signature: string;
}

export interface NotionProperty {
  name: string;
  type: string;
  typeTitle: string;
  writable: boolean;
}

export interface CrmState {
  bitrix: { connected: boolean; target: string | null };
  webhook: { connected: boolean; target: string | null };
  notion: { connected: boolean; title?: string; database?: string; properties?: NotionProperty[]; mapping?: Record<string, string>; hasTitle?: boolean };
  lastTab: string;
}

export interface ExportFieldInfo {
  key: string;
  title: string;
  default: boolean;
}

/** Колонка экспорта CRM: поле записи или своё поле Workspace (`custom`). */
export interface CrmExportField extends ExportFieldInfo { custom: boolean }
/** Объединение дубликатов (пакет G4): `values` — выбранные значения полей оставшейся записи. */
export interface CrmMergeRequest { entity: "companies" | "contacts"; keep: string; remove: string; values: Record<string, unknown> }
export interface CrmMergeInfo { entity: string; keep: string; remove: string; removedTitle: string; at: string }

export type CrmExportFormat = "xlsx" | "csv";
/** Что выгрузить: записи таблицы `entity` или то, что показывает коллекция; `query` — поиск и фильтры пользователя. */
export interface CrmExportRequest {
  entity: string;
  collection?: string | null;
  query?: WsQuery;
  format: CrmExportFormat;
  fields: string[];
  lang: string;
}

export interface CrmReport {
  exported: number;
  skipped: number;
  failures: { id: string; title: string; message: string }[];
  stoppedEarly: boolean;
}

export interface PathsInfo {
  root: string;
  logs: string;
  documents: string;
  errorLog: string;
}

export interface CrashReport {
  path: string;
  date: string;
  kind: string;
}

export interface PowerState {
  systemSaver: boolean;
  batteryPercent: number | null;
  charging: boolean | null;
}

export interface CmdError {
  code: string;
  message: string;
}

export type AuthCallback = { kind: "newPassword" | "signedIn" } | { kind: "message" | "error"; message: string };

// ---------------------------------------------------------------- Customers 2.0: Workspace и CRM

export interface WorkspaceInfo {
  id: string;
  name: string;
  personal: boolean;
  role: string;
  roleName: string;
  rank: number;
  permissions: string[];
  members: number;
  /** Workspace в Supabase; иначе — только на этом устройстве. */
  remote: boolean;
  defaultCurrency: string;
}

export interface WsMember {
  userId: string;
  displayName: string;
  role: string;
  roleName: string;
  rank: number;
  avatarPath: string | null;
  email: string | null;
}

export interface WsPresence { user_id: string; entity_type: string | null; entity_id: string | null; seen_at: string }
/** Какие записи видит роль (ADR-096): все, свой отдел с подотделами (и записи без отдела), только свои. */
export type RecordScope = "all" | "department" | "own";
/** `scope: null` — видимость ещё не выбиралась, действует умолчание по роли (lib/roleScope.ts). */
export interface WsRole { key: string; name: string; rank: number; system: boolean; permissions: string[]; scope?: RecordScope | null }
/** Отдел Workspace (ADR-096): дерево по `parent_id`, руководитель — `head_id`. */
export interface Department { id: string; name: string; parent_id: string | null; head_id: string | null; position: number }
/** `scopesLoaded: false` — видимость ролей прочитать не удалось: умолчания не записываются поверх сохранённых. */
export interface WsRoles { roles: WsRole[]; catalog: { key: string; description: string }[]; scopesLoaded?: boolean }

export interface WsState {
  isCloud: boolean;
  me: string;
  workspaces: WorkspaceInfo[];
  active: string | null;
  permissions: string[];
  members: WsMember[];
  pending: number;
  rejected: number;
  conflicts: number;
  syncing: boolean;
  lastSync: string | null;
  error: string | null;
}

/** Строка CRM-таблицы как есть: системные столбцы и поля сущности (snake_case, как в базе). */
export interface CrmRecord {
  id: string;
  workspace_id: string;
  version: number;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by?: string | null;
  owner_id?: string | null;
  archived_at?: string | null;
  deleted_at?: string | null;
  [field: string]: unknown;
}

export interface WsFilter { field: string; op: string; value?: unknown }
export interface WsSort { field: string; dir: "asc" | "desc" }
export interface WsQuery {
  filters?: WsFilter[];
  sort?: WsSort[];
  search?: string | null;
  limit?: number;
  offset?: number;
  archived?: boolean;
  deleted?: boolean;
}

export interface WsCollection extends CrmRecord {
  name: string;
  emoji: string | null;
  icon: string | null;
  entity_type: string;
  visibility: "private" | "workspace";
  config: { filters?: WsFilter[]; sort?: WsSort[]; columns?: string[] };
  position: number;
  builtin: string | null;
  count: number;
}

export interface WsConflict {
  id: string;
  entityType: string;
  entityId: string;
  field: string;
  kept: unknown;
  lost: unknown;
  lostBy: string | null;
  keptBy: string | null;
  at: string | null;
}

export interface WsOp {
  op_id: string;
  entity: string;
  id: string;
  kind: string;
  fields: Record<string, unknown>;
  state: string;
  last_error: string | null;
}

export interface WsStageChange { from_stage_id: string | null; to_stage_id: string; changed_by: string | null; changed_at: string }

/** Строка истории этапов для отчётов (ws_stage_history). */
export interface StageChange { deal_id: string; from_stage_id: string | null; to_stage_id: string; changed_at: string }

export interface WsCard {
  record: CrmRecord;
  tasks?: CrmRecord[];
  activities?: CrmRecord[];
  notes?: CrmRecord[];
  comments?: CrmRecord[];
  custom_field_values?: CrmRecord[];
  attachments?: CrmRecord[];
  contacts?: CrmRecord[];
  deals?: CrmRecord[];
  history?: WsStageChange[];
  dealContacts?: CrmRecord[];
  dealLinks?: CrmRecord[];
  conflicts: WsConflict[];
}

export interface WsConverted {
  workspaceId: string;
  companyId: string;
  contactId: string | null;
  dealId: string | null;
  reusedCompany: boolean;
  reusedContact: boolean;
}

export interface WsInvitation { id: string; email: string; role: string; roleName: string; createdAt: string; expiresAt: string; sentCount: number; lastSentAt: string; invitedBy: string | null }
export interface WsAuditItem { id: number; actor_id: string | null; action: string; entity_type: string | null; entity_id: string | null; at: string; details: Record<string, unknown> }
export interface WsAuditQuery { actor?: string | null; action?: string | null; entityId?: string | null; offset?: number }

/** Входящее приглашение: адресовано почте вашей учётной записи; принять можно в приложении, без ссылки. */
export interface WsIncoming { id: string; workspaceName: string; roleName: string; invitedByName: string; createdAt: string; expiresAt: string }

export interface WsInvite { id: string; email: string; role: string; expiresAt: string; token: string; link: string }

// ---------------------------------------------------------------- сотрудники, чат и уведомления

/** Сотрудник в справочнике Workspace (snake_case — как отдаёт сервер). */
export interface TeamMember {
  user_id: string;
  display_name: string;
  avatar: string | null;
  email: string | null;
  role: string;
  role_name: string;
  rank: number;
  joined_at: string | null;
  title: string;
  department: string;
  /** Отдел-сущность (ADR-096); `department` — его название. */
  department_id?: string | null;
  manager_id: string | null;
  /** Дата прихода в компанию (ГГГГ-ММ-ДД); по умолчанию — дата входа в рабочее пространство. */
  hired_on: string | null;
  last_seen: string | null;
  online: boolean;
  can_edit: boolean;
  /** Нет связи с облаком: данные из локальной копии, без карточек и статуса. */
  offline?: boolean;
}

export interface MemberPatch { title?: string; department?: string; managerId?: string | null; hiredOn?: string | null }

export interface ChatParticipant { user_id: string; role: "owner" | "admin" | "member"; active: boolean }

export interface ChatLast { seq: number; author_id: string | null; kind: "text" | "system"; body: string; deleted: boolean; created_at: string }

export interface ChatConversation {
  id: string;
  kind: "direct" | "group";
  title: string | null;
  members_can_add: boolean;
  created_by: string | null;
  created_at: string;
  last_message_at: string;
  my_role: "owner" | "admin" | "member";
  muted: boolean;
  last_read_seq: number;
  participants: ChatParticipant[];
  last: ChatLast | null;
  unread: number;
}

export interface ChatMessage {
  id: string;
  seq: number;
  author_id: string | null;
  kind: "text" | "system";
  body: string;
  mentions: string[];
  created_at: string;
  edited_at: string | null;
  deleted: boolean;
  /** Карточки CRM в сообщении; название и подпись — только при праве просмотра. */
  attachments?: ChatAttachment[];
  /** Файлы в сообщении (только если сервер чата их поддерживает). */
  files?: ChatFile[];
}

export interface ChatFile { id: string; name: string; size: number; mime: string }

export type ChatCardType = "company" | "contact" | "crm_lead" | "deal";
export interface ChatCardRef { type: ChatCardType; id: string }
export interface ChatAttachment extends ChatCardRef { title: string; subtitle: string; available: boolean }

export interface ChatPage { conversation: ChatConversation; messages: ChatMessage[] }

export interface ChatFresh { seq: number; conversation_id: string; kind: "direct" | "group"; title: string | null; author_id: string | null; author_name: string; body: string; mentioned: boolean }

export interface AppNotification {
  id: string;
  seq: number;
  kind: "mention" | "added_to_group" | "note_mention" | "comment_mention" | "task_assigned" | "record_assigned";
  actor_id: string | null;
  actor_name: string;
  conversation_id: string | null;
  message_id: string | null;
  entity_type: string | null;
  entity_id: string | null;
  excerpt: string;
  created_at: string;
  read: boolean;
}

export interface ChatPoll {
  cursor: number;
  /** Непрочитанные сообщения по обсуждениям. */
  unread: Record<string, number>;
  /** Новые сообщения после прошлого опроса. */
  fresh: ChatFresh[];
  notifications: AppNotification[];
  freshNotifications: AppNotification[];
  /** Чат работает: облачное рабочее пространство и сервер с миграцией чата. */
  available: boolean;
  /** Сервер без миграции 20261110170000. */
  missing?: boolean;
  /** Открыт канал Realtime: новое приходит сразу, без ожидания опроса. */
  live?: boolean;
}

// ---------------------------------------------------------------- локальная модель (OpenAI-совместимый ответ)

export interface AiToolCall { id?: string; type?: string; function: { name: string; arguments: string | Record<string, unknown> } }
/** Что модель принимает кроме текста; null — неизвестно (файл отправляется, ответ сервера покажет, принят ли он). */
export interface AiCaps { vision: boolean | null; audio: boolean | null }
export interface AiChatReply {
  choices: {
    message: {
      role: string; content: string | null; tool_calls?: AiToolCall[];
      /** Размышление модели и исходные части ответа: облачный провайдер ждёт их обратно без изменений. */
      reasoning_content?: string; native?: unknown;
    };
    finish_reason?: string;
  }[];
}
export interface CloudAiModel { id: string; vision: boolean | null; audio: boolean | null }

// ---------------------------------------------------------------- маркетплейс

export type MarketCategory = "crm" | "telephony" | "messaging" | "email" | "documents" | "analytics" | "marketing" | "other";
export type MarketEntity = "company" | "contact" | "crm_lead" | "deal";
export interface MarketAction { id: string; label: string; entity: MarketEntity; url: string }
/** Манифест интеграции: кнопки в карточках, события на сервер разработчика, права; окно — на будущее. */
export interface MarketManifest {
  schema: 1;
  scopes?: string[];
  webhooks?: { url: string; events: string[] };
  actions?: MarketAction[];
  window?: { url: string };
}
export interface MarketInstall { version: string; manifest: MarketManifest; enabled: boolean; installed_at: string; update_available: boolean }
/** Замечание автопроверки (lib/connectors.ts и private.market_checks на сервере). */
export interface MarketCheck { id: string; label: string; level: "ok" | "warn" | "fail"; detail: string }
export interface MarketVersion {
  id: string; version: string; status: "pending" | "approved" | "rejected" | "superseded"; review_note: string | null; created_at: string; manifest: MarketManifest;
  /** Отчёт серверной автопроверки при подаче (ADR-095); у версий, поданных раньше, — пусто. */
  checks?: MarketCheck[];
  reviewed_at?: string | null;
}
export interface MarketApp {
  id: string;
  slug: string;
  name: string;
  tagline: string;
  description: string;
  category: MarketCategory;
  icon: string;
  website: string | null;
  support_email: string | null;
  developer_name: string;
  status: "draft" | "listed" | "suspended";
  version: string | null;
  manifest: MarketManifest | null;
  updated_at: string;
  installs: number;
  installed: MarketInstall | null;
  /** Только в «Моих интеграциях». */
  versions?: MarketVersion[];
  status_note?: string | null;
}
/** Компания-разработчик: подать коннектор может только проверенная (ADR-083). */
export interface MarketCompany {
  legal_name: string; country: string; reg_number: string; website: string; contact_name: string; contact_email: string; privacy_url: string;
  status: "none" | "submitted" | "verified" | "rejected";
  note: string | null;
  submitted_at: string | null;
}
export interface MarketCompanyReview { user_id: string; account_email?: string | null; company: MarketCompany }
export type MarketAuditAction = "version_approved" | "version_rejected" | "app_suspended" | "app_restored" | "company_verified" | "company_rejected" | "moderator_added" | "moderator_removed";
export interface MarketReview {
  version_id: string; version: string; manifest: MarketManifest; created_at: string; live_manifest: MarketManifest | null; developer_email: string | null; app: MarketApp;
  /** ADR-095: что опубликовано сейчас, автопроверка при подаче и сейчас, компания и прошлые решения. Старый сервер их не присылает. */
  live_version?: string | null;
  checks?: MarketCheck[];
  server_checks?: MarketCheck[];
  company?: MarketCompany | null;
  history?: { action: MarketAuditAction; note: string | null; created_at: string; version: string | null }[];
}
/** Запись журнала решений модераторов (только модераторам). */
export interface MarketAuditEntry {
  id: number; created_at: string; action: MarketAuditAction; actor_email: string | null; subject_email: string | null;
  app_id: string | null; version_id: string | null; note: string | null;
  details: { app_name?: string; version?: string; developer_name?: string; developer_email?: string; legal_name?: string; email?: string; scopes?: string[]; checks?: MarketCheck[] };
}
export interface MarketModerator { user_id: string; email: string | null; added_at: string; added_by_email: string | null; me: boolean }
export interface MarketNotice { id: number; kind: Exclude<MarketAuditAction, "moderator_added" | "moderator_removed">; app_id: string | null; title: string; note: string | null; created_at: string; read: boolean }
export interface MarketNotices { unread: number; items: MarketNotice[] }
export interface MarketInstalled { app_id: string; name: string; icon: string; actions: MarketAction[]; scopes: string[] }
export interface MarketSubmission {
  id?: string;
  slug: string;
  name: string;
  developer_name: string;
  tagline: string;
  description: string;
  category: MarketCategory;
  icon: string;
  website: string;
  support_email: string;
  version: string;
  manifest: MarketManifest;
}

// ------------------------------------------------------------------ импорт таблиц (B1)

export type ImportDuplicates = "link" | "skip" | "create";
export interface ImportOptions { mapping: (string | null)[]; duplicates: ImportDuplicates; pipelineId?: string | null; ownerId?: string | null }
export interface ImportFile { headers: string[]; rows: number; sample: string[][]; mapping: (string | null)[]; fields: { key: string; label: string }[] }
export interface ImportRowPreview { line: number; company: string | null; contact: string | null; deal: string | null; status: "new" | "existing" | "skip" | "empty" | "error"; existing: string | null; messages: string[] }
export interface ImportPreview { rows: number; new: number; existing: number; skipped: number; errors: number; empty: number; deals: number; contacts: number; warnings: number; items: ImportRowPreview[] }
export interface ImportSummary { companies: number; contacts: number; deals: number; notes: number; linked: number; skipped: number; errors: number; unknownStages: string[] }
export interface ImportResult extends ImportSummary { batchId: string | null; errorRows: { line: number; message: string }[] }
export interface ImportBatch { id: string; file: string; createdAt: string; summary: ImportSummary | null; undoneAt: string | null }
