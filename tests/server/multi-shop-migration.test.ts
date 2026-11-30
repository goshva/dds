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
function tables(path: string): string[] {
  const db = new Database(path, { readonly: true });
  const rows = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  db.close();
  return rows.map((row) => row.name);
}
function migrations(path: string): Array<Record<string, unknown>> {
  const db = new Database(path, { readonly: true });
  const rows = db.query("SELECT * FROM schema_migrations ORDER BY rowid").all() as Array<Record<string, unknown>>;
  db.close();
  return rows;
}
function legacy(path: string, declaration: string): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE schema_migrations (${declaration})`);
  db.exec(`INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00.000Z')`);
  db.close();
}

describe("STAGE 2.3 / D.11.2 — миграция: legacy-совместимость schema_migrations", () => {
  test("TEXT-схема: версия регистрируется ровно один раз и идемпотентна", () => {
    const path = tempPath("text.sqlite");
    const db = new Database(path);
    db.exec("CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, name TEXT, checksum TEXT, applied_at TEXT)");
    db.close();
    const first = new JobsStore(path); first.close();
    const rowsAfterFirst = migrations(path);
    expect(rowsAfterFirst.some((row) => row.version === SCHEMA_VERSION)).toBe(true);
    const second = new JobsStore(path); second.close();
    expect(migrations(path).length).toBe(rowsAfterFirst.length); // повторная инициализация не дублирует
  });

  test("INTEGER PRIMARY KEY (legacy): JobsStore не падает, схема и записи не меняются", () => {
    const path = tempPath("intpk.sqlite");
    legacy(path, "version INTEGER PRIMARY KEY, applied_at TEXT");
    const before = migrations(path);
    let error: unknown = null;
    let store: JobsStore | null = null;
    try { store = new JobsStore(path); } catch (thrown) { error = thrown; }
    expect(error).toBeNull();
    expect(store).not.toBeNull();
    store!.close();
    expect(migrations(path)).toEqual(before);                       // ни новых, ни изменённых, ни удалённых записей
    expect(migrations(path).length).toBe(1);
    expect(migrations(path)[0]!.version).toBe(1);                  // чужое значение не переписано
    for (const table of TABLES) expect(tables(path)).toContain(table);
  });

  test("обычная колонка INTEGER без PRIMARY KEY: консервативная политика — регистрация пропускается", () => {
    const path = tempPath("int.sqlite");
    legacy(path, "version INTEGER, applied_at TEXT");
    const before = migrations(path);
    const store = new JobsStore(path);
    store.close();
    expect(migrations(path)).toEqual(before);                      // текстовый SCHEMA_VERSION не записан в не-TEXT колонку
    for (const table of TABLES) expect(tables(path)).toContain(table);
  });

  test("несовместимая схема вызывает WARN, а не необработанную ошибку", () => {
    const path = tempPath("warn.sqlite");
    legacy(path, "version INTEGER PRIMARY KEY, applied_at TEXT");
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
    try {
      const store = new JobsStore(path);
      store.close();
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.join(" | ")).toContain("регистрация версии");
  });

  test("таблица без колонки version не изменяется и не ломает инициализацию", () => {
    const path = tempPath("noversion.sqlite");
    const db = new Database(path);
    db.exec("CREATE TABLE schema_migrations (applied_at TEXT)");
    db.exec("INSERT INTO schema_migrations (applied_at) VALUES ('2026-01-01T00:00:00.000Z')");
    db.close();
    const before = migrations(path);
    const store = new JobsStore(path);
    store.close();
    expect(migrations(path)).toEqual(before);
    for (const table of TABLES) expect(tables(path)).toContain(table);
  });

  test("чистая БД: все Multi-Shop-таблицы создаются, повторная инициализация успешна", () => {
    const path = tempPath("fresh.sqlite");
    const first = new JobsStore(path);
    first.close();
    for (const table of TABLES) expect(tables(path)).toContain(table);
    // migrate() не создаёт schema_migrations: отсутствие собственной записи версии — не ошибка.
    const second = new JobsStore(path);
    second.close();
    for (const table of TABLES) expect(tables(path)).toContain(table);
  });
});
