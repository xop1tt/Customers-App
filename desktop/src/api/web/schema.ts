// Сущности CRM для веб-клиента. `schema.json` строит тест ядра `web_schema_matches_the_core` из
// `src-tauri/src/workspace/schema.rs`, поэтому веб и ядро знают одни и те же таблицы, поля и поля поиска.

import data from "./schema.json";

export type Kind = "text" | "num" | "bool" | "ts" | "date" | "json" | "uuid";
export interface FieldInfo { kind: Kind; writable: boolean; max: number }
export interface EntityInfo {
  table: string;
  entityType: string | null;
  title: string;
  required: string[];
  search: string[];
  fields: Record<string, FieldInfo>;
}

export const ENTITIES = (data as unknown as { entities: EntityInfo[] }).entities;

/** Столбцы PostgreSQL типа text[] (остальные json-поля — jsonb): для них другие условия «пусто» и поиска. */
export const TEXT_ARRAYS = new Set(["phones", "emails", "dedupe_keys"]);

export function entity(table: string): EntityInfo {
  const e = ENTITIES.find((x) => x.table === table);
  if (!e) throw new Error(`Неизвестная сущность: ${table}`);
  return e;
}

export const byType = (entityType: string): EntityInfo | undefined => ENTITIES.find((x) => x.entityType === entityType);

/** Тип любого столбца, по которому можно фильтровать и сортировать (как `Entity::column_kind`). */
export function columnKind(e: EntityInfo, name: string): Kind | null {
  if (Object.prototype.hasOwnProperty.call(e.fields, name)) return e.fields[name]!.kind;
  if (name === "created_at" || name === "updated_at") return "ts";
  if (name === "created_by" || name === "updated_by") return "uuid";
  if (name === "version" || name === "server_seq") return "num";
  return null;
}

export const has = (e: EntityInfo, name: string) => Object.prototype.hasOwnProperty.call(e.fields, name);
