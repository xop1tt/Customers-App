export interface FoundString { text: string; file: string; line: number }
export function collect(kind: "ui" | "rust" | "sql"): FoundString[];
