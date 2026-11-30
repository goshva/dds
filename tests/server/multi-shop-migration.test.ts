import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore } from "../../src/server/shops/jobs-store";
import { SCHEMA_VERSION } from "../../src/server/shops/jobs-schema";

const dirs: string[] = [];
function tempPath(name: string): string { const dir = mkdtempSync(join(tmpdir(), "msm-")); dirs.push(dir); return join(dir, name); }
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* БД удерживается */ } } });

const TABLES = ["extraction_jobs", "extraction_events", "extraction_quality", "shop_observations"];
function read<T>(path: string, query: string): T[] {
  const db = new Database(path, { readonly: true });
  const rows = db.query(query).all() as T[];
  db.close();
  return rows;
}
const tables = (path: string): string[] => read<{ name: string }>(path, "SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name);
const rows = (path: string): Array<Record<string, unknown>> => read(path, "SELECT * FROM schema_migrations ORDER BY rowid");
const versions = (path: string): unknown[] => rows(path).map((row) => row.version);
/** Полный снимок структуры: SQL таблицы + PRAGMA table_info + индексы/триггеры. */
function schema(path: string): { objects: Array<Record<string, unknown>>; columns: Array<Record<string, unknown>> } {
  return {
    objects: read(path, "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'schema_migrations' ORDER BY type, name"),
    columns: read(path, "PRAGMA table_info(schema_migrations)"),
  };
}
function legacy(path: string, declaration: string): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE schema_migrations (${declaration})`);
  db.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00.000Z')");
  db.close();
}
/** Инициализация с перехватом WARN: возвращает ошибку (если была) и текст предупреждений. */
function init(path: string): { error: unknown; warnings: string[] } {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  let error: unknown = null;
  try { new JobsStore(path).close(); } catch (thrown) { error = thrown; } finally { console.warn = original; }
  return { error, warnings };
}
const textDeclarations = ["version TEXT PRIMARY KEY, applied_at TEXT", "version VARCHAR(255), applied_at TEXT", "version CHAR(64), applied_at TEXT", "version CLOB, applied_at TEXT"];
const rejectedDeclarations: Array<[string, string]> = [
  ["INTEGER", "version INTEGER, applied_at TEXT"],
  ["INTEGER TEXT", "version INTEGER TEXT, applied_at TEXT"],
  ["INT TEXT", "version INT TEXT, applied_at TEXT"],
  ["FLOATING POINT", "version FLOATING POINT, applied_at TEXT"],
  ["REAL", "version REAL, applied_at TEXT"],
  ["NUMERIC", "version NUMERIC, applied_at TEXT"],
  ["BLOB", "version BLOB, applied_at TEXT"],
  ["без типа", "version, applied_at TEXT"],
];

describe("D.11.2b — SQLite affinity: приоритет INT над TEXT", () => {
  test("TEXT-affinity (TEXT / VARCHAR / CHAR / CLOB): регистрация версии разрешена ровно один раз", () => {
    for (const declaration of textDeclarations) {
      const path = tempPath(`${declaration.slice(0, 12).replace(/\W/g, "")}.sqlite`);
      legacy(path, declaration);
      const before = rows(path).length;
      const { error, warnings } = init(path);
      expect(error).toBeNull();
      expect(warnings.length).toBe(0);
      const after = versions(path);
      expect(after).toContain(SCHEMA_VERSION);
      expect(after.length).toBe(before + 1);
      const again = init(path);                       // идемпотентность
      expect(again.error).toBeNull();
      expect(versions(path).length).toBe(after.length);
    }
  });

  test("не-TEXT affinity: WARN, INSERT пропущен, данные и структура legacy-таблицы неизменны", () => {
    for (const [label, declaration] of rejectedDeclarations) {
      const path = tempPath(`${label.replace(/\W/g, "")}.sqlite`);
      legacy(path, declaration);
      const rowsBefore = rows(path);
      const schemaBefore = schema(path);
      const { error, warnings } = init(path);
      expect(error).toBeNull();                       // исключения нет
      expect(warnings.join(" | ")).toContain("регистрация версии");        // WARN есть
      expect(rows(path)).toEqual(rowsBefore);         // строки не изменились
      expect(versions(path)).not.toContain(SCHEMA_VERSION);               // строковая версия не добавлена
      expect(schema(path)).toEqual(schemaBefore);     // SQL, колонки, индексы и триггеры не изменились
      for (const table of TABLES) expect(tables(path)).toContain(table);  // Multi-Shop-таблицы созданы
    }
  });

  test("INTEGER PRIMARY KEY legacy: безопасный пропуск и полная структурная неизменность", () => {
    const path = tempPath("intpk.sqlite");
    legacy(path, "version INTEGER PRIMARY KEY, applied_at TEXT");
    const rowsBefore = rows(path);
    const schemaBefore = schema(path);
    const { error, warnings } = init(path);
    expect(error).toBeNull();
    expect(warnings.length).toBeGreaterThan(0);
    expect(rows(path)).toEqual(rowsBefore);
    expect(schema(path)).toEqual(schemaBefore);
    expect(versions(path)).toEqual([1]);              // чужое значение не переписано
    for (const table of TABLES) expect(tables(path)).toContain(table);
  });

  test("INTEGER без PRIMARY KEY и INTEGER TEXT: снимок структуры идентичен до/после", () => {
    for (const [label, declaration] of [["int", "version INTEGER, applied_at TEXT"], ["inttext", "version INTEGER TEXT, applied_at TEXT"]] as Array<[string, string]>) {
      const path = tempPath(`${label}.sqlite`);
      legacy(path, declaration);
      const rowsBefore = rows(path);
      const schemaBefore = schema(path);
      expect(schemaBefore.columns.length).toBeGreaterThan(0);
      const { error } = init(path);
      expect(error).toBeNull();
      expect(rows(path)).toEqual(rowsBefore);
      expect(schema(path)).toEqual(schemaBefore);
    }
  });

  test("таблица без колонки version: инициализация безопасна, структура не меняется", () => {
    const path = tempPath("noversion.sqlite");
    const db = new Database(path);
    db.exec("CREATE TABLE schema_migrations (applied_at TEXT)");
    db.exec("INSERT INTO schema_migrations (applied_at) VALUES ('2026-01-01T00:00:00.000Z')");
    db.close();
    const rowsBefore = rows(path);
    const schemaBefore = schema(path);
    const { error } = init(path);
    expect(error).toBeNull();
    expect(rows(path)).toEqual(rowsBefore);
    expect(schema(path)).toEqual(schemaBefore);
    for (const table of TABLES) expect(tables(path)).toContain(table);
  });

  test("чистая БД: Multi-Shop-таблицы создаются, повторная инициализация успешна", () => {
    const path = tempPath("fresh.sqlite");
    const { error } = init(path);
    expect(error).toBeNull();
    for (const table of TABLES) expect(tables(path)).toContain(table);
    const second = init(path);
    expect(second.error).toBeNull();
    for (const table of TABLES) expect(tables(path)).toContain(table);
  });
});
