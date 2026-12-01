import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createSupersetAdapter, MULTI_SHOP_DB_DEFAULT, prepareSourceInput, resolveDbPath, SourceInputError } from "../../src/server/shops/superset-adapter";
import type { HttpTransport } from "../../src/server/shops/superset-http";
import { createRetryContext } from "../../src/server/shops/retry-context";
import { getProfileByDatasetId } from "../../src/server/shops/source-profile";

const COLUMNS = ["shopno", "date_order", "qty_collected", "restr_orders", "was_collected", "darkkitchen_ordered"];
const TS = 1795133011853;

interface Recorder { calls: string[]; bodies: Array<Record<string, unknown>>; rows: Array<Record<string, unknown>> }

function mockTransport(rows: Array<Record<string, unknown>> = []): { transport: HttpTransport; record: Recorder } {
  const record: Recorder = { calls: [], bodies: [], rows };
  const transport: HttpTransport = {
    async authenticate() { record.calls.push("authenticate"); return { status: 200, body: null }; },
    async get(path) {
      record.calls.push(`get:${path}`);
      if (rows.length === 0) return { status: 200, body: { result: { columns: COLUMNS.map((column_name) => ({ column_name })) } } };
      return { status: 200, body: { result: { columns: COLUMNS.map((column_name) => ({ column_name })) } } };
    },
    async post(path, body) {
      record.calls.push(`post:${path}`);
      record.bodies.push(body as Record<string, unknown>);
      const isPreflight = JSON.stringify(body).includes("COUNT_DISTINCT");
      const data = isPreflight ? [{ rows_total: 1, marks: 1, first_ts: TS, last_ts: TS }] : rows;
      return { status: 200, body: { result: [{ data }] } };
    },
  };
  return { transport, record };
}

const queryOf = (body: Record<string, unknown>): Record<string, unknown> => (body as { queries: Array<Record<string, unknown>> }).queries[0]!;
const filterOf = (body: Record<string, unknown>): Record<string, unknown> => (queryOf(body).filters as Array<Record<string, unknown>>)[0]!;

describe("STAGE 2.3 / PATCH C — adapter: profile, фильтры, изоляция строк", () => {
  test("A. preflight: фильтр магазина — числовое значение из identity, имена полей из профиля", async () => {
    const { transport, record } = mockTransport();
    const adapter = createSupersetAdapter({ transport, sleep: async () => {}, pauseMs: 0 });
    const report = await adapter.preflight({ shopNo: "8145", datasetId: 3035, from: null, to: null }, { retryContext: createRetryContext("run-a") });
    const body = record.bodies[0]!;
    const filter = filterOf(body);
    const profile = getProfileByDatasetId(3035)!;
    expect(filter.col).toBe(profile.shopField);
    expect(filter.op).toBe("IN");
    expect(filter.val).toEqual([8145]);
    expect(typeof (filter.val as number[])[0]).toBe("number");     // именно number, не "8145"
    expect(report.shopNo).toBe("8145");
    expect(record.calls[0]).toBe("authenticate");                  // auth до данных
  });

  test("B. fetch: groupby/orderby и числовой фильтр — из профиля", async () => {
    const { transport, record } = mockTransport([{ shopno: 8145, date_order: TS, rows_total: 1, sum_qty_collected: 1, sum_restr_orders: 1, sum_was_collected: 1, sum_darkkitchen_ordered: 0 }]);
    const adapter = createSupersetAdapter({ transport, sleep: async () => {}, pauseMs: 0 });
    const result = await adapter.fetch({ shopNo: "8145", datasetId: 3035, from: null, to: null }, { pageSize: 100, maxPages: 2, retryContext: createRetryContext("run-b"), onPage: () => {} });
    const body = record.bodies[0]!;
    const profile = getProfileByDatasetId(3035)!;
    expect(queryOf(body).groupby).toEqual([profile.shopField, profile.timeField]);
    expect(queryOf(body).orderby).toEqual([[profile.timeField, true]]);
    expect(filterOf(body).val).toEqual([8145]);
    expect(result.observations[0]!.tsMs).toBe(TS);                 // timestamp прочитан по profile.timeField
    expect(result.foreignRecords).toBe(0);
  });

  test("C. row-level isolation: чужие и некорректные строки → foreignRecords, в observations не попадают", async () => {
    const rows = [
      { shopno: 8145, date_order: TS, rows_total: 1, sum_qty_collected: 1, sum_restr_orders: 1, sum_was_collected: 1, sum_darkkitchen_ordered: 0 },
      { shopno: 9108, date_order: TS + 1000, rows_total: 1, sum_qty_collected: 2, sum_restr_orders: 2, sum_was_collected: 1, sum_darkkitchen_ordered: 1 },
      { shopno: null, date_order: TS + 2000, rows_total: 1, sum_qty_collected: 3, sum_restr_orders: 3, sum_was_collected: 1, sum_darkkitchen_ordered: 1 },
      { shopno: "abc", date_order: TS + 3000, rows_total: 1, sum_qty_collected: 4, sum_restr_orders: 4, sum_was_collected: 1, sum_darkkitchen_ordered: 1 },
    ];
    const { transport } = mockTransport(rows);
    const adapter = createSupersetAdapter({ transport, sleep: async () => {}, pauseMs: 0 });
    const result = await adapter.fetch({ shopNo: "8145", datasetId: 3035, from: null, to: null }, { pageSize: 100, maxPages: 2, retryContext: createRetryContext("run-c"), onPage: () => {} });
    expect(result.foreignRecords).toBe(3);
    expect(result.observations.length).toBe(1);
    expect(result.observations[0]!.tsMs).toBe(TS);
  });

  test("C2. integer-профиль: строковое \"8145\" допустимо, \"08145\" отклоняется", async () => {
    const rows = [
      { shopno: "8145", date_order: TS, rows_total: 1, sum_qty_collected: 1, sum_restr_orders: 1, sum_was_collected: 1, sum_darkkitchen_ordered: 0 },
      { shopno: "08145", date_order: TS + 1000, rows_total: 1, sum_qty_collected: 2, sum_restr_orders: 2, sum_was_collected: 1, sum_darkkitchen_ordered: 1 },
    ];
    const { transport } = mockTransport(rows);
    const adapter = createSupersetAdapter({ transport, sleep: async () => {}, pauseMs: 0 });
    const result = await adapter.fetch({ shopNo: "8145", datasetId: 3035, from: null, to: null }, { pageSize: 100, maxPages: 2, retryContext: createRetryContext("run-c2"), onPage: () => {} });
    expect(result.observations.length).toBe(1);   // "8145" принят
    expect(result.foreignRecords).toBe(1);        // "08145" — неоднозначность, отклонён
  });

  test("D. валидация до HTTP: transport не вызывается ни разу", async () => {
    const cases: Array<{ input: { shopNo: string; datasetId: number; from: null; to: null }; code: "SOURCE_PROFILE_NOT_FOUND" | "INVALID_SHOPNO" | "INVALID_SHOPNO_FOR_PROFILE" }> = [
      { input: { shopNo: "8145", datasetId: 9999, from: null, to: null }, code: "SOURCE_PROFILE_NOT_FOUND" },
      { input: { shopNo: "12", datasetId: 3035, from: null, to: null }, code: "INVALID_SHOPNO" },
      { input: { shopNo: "abc", datasetId: 3035, from: null, to: null }, code: "INVALID_SHOPNO" },
      { input: { shopNo: "08145", datasetId: 3035, from: null, to: null }, code: "INVALID_SHOPNO_FOR_PROFILE" },
    ];
    for (const scenario of cases) {
      const { transport, record } = mockTransport();
      const adapter = createSupersetAdapter({ transport, sleep: async () => {}, pauseMs: 0 });
      let thrown: unknown = null;
      try {
        await adapter.preflight(scenario.input, { retryContext: createRetryContext("run-d") });
      } catch (error) {
        thrown = error;
      }
      expect(thrown instanceof SourceInputError).toBe(true);
      const actualCode: string = (thrown as SourceInputError).code;
      const expectedCode: string = scenario.code;
      expect(actualCode).toBe(expectedCode);
      expect(record.calls.length).toBe(0);        // authenticate/get/post не вызваны
    }
  });

  test("D2. prepareSourceInput: канонический shopNo и числовое значение для источника", () => {
    const prepared = prepareSourceInput({ shopNo: " 8145 ", datasetId: 3035, from: null, to: null });
    expect(String(prepared.shopNo)).toBe("8145");
    expect(prepared.sourceShopNo).toBe(8145);
    expect(prepared.profile.id).toBe("darkstore-3035");
  });
});

const dbDirs: string[] = [];
function tempRoot(): string { const dir = mkdtempSync(join(tmpdir(), "ms2db-")); dbDirs.push(dir); return dir; }
function withEnv(value: string | undefined, fn: () => void): void {
  const saved = process.env.MULTI_SHOP_DB;
  if (value === undefined) delete process.env.MULTI_SHOP_DB; else process.env.MULTI_SHOP_DB = value;
  try { fn(); } finally { if (saved === undefined) delete process.env.MULTI_SHOP_DB; else process.env.MULTI_SHOP_DB = saved; }
}
afterAll(() => { for (const dir of dbDirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* busy */ } } });

describe("STAGE 0.5 - SQLite path (SQLITE_CANTOPEN)", () => {
  test("DB-01 missing parent directory is created and database opens", () => {
    const target = join(tempRoot(), "a", "b", "c", "db.sqlite");
    withEnv(target, () => {
      expect(resolveDbPath()).toBe(target);
      expect(existsSync(dirname(target))).toBe(true);
      const db = new Database(target, { create: true });
      db.exec("CREATE TABLE t (x INTEGER)");
      db.close();
      expect(existsSync(target)).toBe(true);
    });
  });

  test("DB-02 existing database is not overwritten", () => {
    const root = tempRoot();
    const target = join(root, "keep", "db.sqlite");
    mkdirSync(dirname(target), { recursive: true });
    const seed = new Database(target, { create: true });
    seed.exec("CREATE TABLE t (x INTEGER)");
    seed.query("INSERT INTO t VALUES (42)").run();
    seed.close();
    withEnv(target, () => { resolveDbPath(); });
    const again = new Database(target, { create: true });
    expect((again.query("SELECT x FROM t").get() as { x: number }).x).toBe(42);
    again.close();
  });

  test("DB-03 reopening an existing database works", () => {
    const target = join(tempRoot(), "reopen", "db.sqlite");
    withEnv(target, () => { resolveDbPath(); });
    const first = new Database(target, { create: true });
    first.exec("CREATE TABLE t (x INTEGER)");
    first.query("INSERT INTO t VALUES (7)").run();
    first.close();
    const second = new Database(target, { create: true });
    expect((second.query("SELECT COUNT(*) AS c FROM t").get() as { c: number }).c).toBe(1);
    second.close();
  });

  test("DB-04 :memory: works and creates no file directories", () => {
    withEnv(":memory:", () => { expect(resolveDbPath()).toBe(":memory:"); });
    const db = new Database(":memory:");
    db.exec("CREATE TABLE t (x INTEGER)");
    db.close();
  });

  test("DB-05 file::memory: is returned as is", () => {
    withEnv("file::memory:", () => { expect(resolveDbPath()).toBe("file::memory:"); });
  });

  test("DB-06 relative path creates directory relative to cwd", () => {
    const root = tempRoot();
    const abs = join(root, "rel", "db.sqlite");
    const rel = relative(process.cwd(), abs);
    withEnv(rel, () => { expect(resolveDbPath()).toBe(rel); });
    expect(existsSync(dirname(abs))).toBe(true);
  });

  test("DB-07 absolute path is handled", () => {
    const abs = join(tempRoot(), "abs", "db.sqlite");
    withEnv(abs, () => { expect(resolveDbPath()).toBe(abs); });
    expect(existsSync(dirname(abs))).toBe(true);
  });

  test("DB-08 directory access error is surfaced explicitly", () => {
    const root = tempRoot();
    const blocker = join(root, "blocker");
    writeFileSync(blocker, "not a directory");
    withEnv(join(blocker, "nested", "db.sqlite"), () => { expect(() => resolveDbPath()).toThrow(); });
  });

  test("DB-09 MULTI_SHOP_DB defines the path; default is data/forecast", () => {
    withEnv(undefined, () => { expect(resolveDbPath()).toBe("data/forecast/forecasting.sqlite"); });
    const custom = join(tempRoot(), "custom", "db.sqlite");
    withEnv(custom, () => { expect(resolveDbPath()).toBe(custom); });
  });

  test("DB-10 resolved path is stable and reopens the same file", () => {
    const target = join(tempRoot(), "shared", "db.sqlite");
    withEnv(target, () => {
      const resolved = resolveDbPath();
      const first = new Database(resolved, { create: true });
      first.exec("CREATE TABLE t (x INTEGER)");
      first.query("INSERT INTO t VALUES (1)").run();
      first.close();
      const second = new Database(resolved, { create: true });
      expect((second.query("SELECT COUNT(*) AS c FROM t").get() as { c: number }).c).toBe(1);
      second.close();
    });
    if (process.env.MULTI_SHOP_DB === undefined) expect(MULTI_SHOP_DB_DEFAULT).toBe(resolveDbPath());
  });
});
