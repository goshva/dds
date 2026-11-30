import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore } from "../../src/server/shops/jobs-store";
import type { Runner, SourceAdapter } from "../../src/server/shops/jobs-runner";
import { multiShopRoutes } from "../../src/server/shops/extraction-api";
import type { ShopLookupCode, ShopLookupService } from "../../src/server/shops/shop-lookup";

const dirs: string[] = [];
function tempDb(): string { const dir = mkdtempSync(join(tmpdir(), "ms3l-")); dirs.push(dir); return join(dir, "t.sqlite"); }
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* БД удерживается */ } } });

interface Counters { createJob: number; createJobId: number; run: number; cancel: number; preflight: number; fetch: number }
const freshCounters = (): Counters => ({ createJob: 0, createJobId: 0, run: 0, cancel: 0, preflight: 0, fetch: 0 });

function deps(code: ShopLookupCode | "THROW" | null, counters: Counters, withLookup = true) {
  const path = tempDb();
  const store = new JobsStore(path);
  const adapter: SourceAdapter = {
    async preflight() { counters.preflight++; throw new Error("PREFLIGHT_MUST_NOT_BE_CALLED"); },
    async fetch() { counters.fetch++; throw new Error("FETCH_MUST_NOT_BE_CALLED"); },
  };
  const runner = {
    createJob() { counters.createJob++; return "should-not-be-created"; },
    createJobId() { counters.createJobId++; return "should-not-be-created"; },
    async run() { counters.run++; },
    cancel() { counters.cancel++; return true; },
    pending: () => 0,
    finalizationErrors: () => [],
  } as unknown as Runner;
  const lookup: ShopLookupService = {
    async lookup(shopNo: string) {
      if (code === "THROW") throw new Error("INTERNAL_LOOKUP_FAILURE: token=SECRET");
      return { code: code ?? "SOURCE_UNAVAILABLE", shopNo, datasetId: 3035 };
    },
  };
  const app = multiShopRoutes(withLookup ? { store, runner, adapter, lookup } : { store, runner, adapter });
  return { app, store, path };
}

const TABLES = ["extraction_jobs", "extraction_events", "extraction_quality", "shop_observations"] as const;
/** Полный снимок содержимого четырёх таблиц: сравнение строк, а не COUNT(*). */
function snapshotAll(path: string): Record<string, unknown[]> {
  const db = new Database(path, { readonly: true });
  const snapshot: Record<string, unknown[]> = {};
  for (const table of TABLES) snapshot[table] = db.query(`SELECT * FROM ${table} ORDER BY rowid`).all() as unknown[];
  db.close();
  return snapshot;
}
/** Наполнение всех четырёх таблиц через реальные API хранилища (в изолированной временной БД). */
function seed(store: JobsStore): void {
  store.createJob({ id: "seed-run", shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 10 });
  store.appendEvent("seed-run", "INFO", "seed event");
  store.saveQuality("seed-run", [{ name: "seed-check", status: "INFO" }]);
  store.saveObservations("seed-run", "8145", [{ tsMs: 1795133011853, tsIso: "2026-11-20T00:00:00.000Z", rowsTotal: 1, metrics: { qty_collected: 1, restr_orders: 1, was_collected: 1, darkkitchen_ordered: 0 } }]);
}

describe("STAGE 2.3 / PATCH D — HTTP lookup API", () => {
  test("A. 200 SHOP_FOUND", async () => {
    const counters = freshCounters();
    const { app, store } = deps("SHOP_FOUND", counters);
    const response = await app.request("/api/multi-shop/shops/8145");
    const body = (await response.json()) as { status: string; data: { code: string; shopNo: string; datasetId: number } };
    expect(response.status).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.data).toMatchObject({ code: "SHOP_FOUND", shopNo: "8145", datasetId: 3035 });
    store.close();
  });

  test("B. 404 UNKNOWN_SHOP", async () => {
    const { app, store } = deps("UNKNOWN_SHOP", freshCounters());
    const response = await app.request("/api/multi-shop/shops/999999");
    expect(response.status).toBe(404);
    expect(JSON.stringify(await response.json())).toContain("UNKNOWN_SHOP");
    store.close();
  });

  test("C. 400 INVALID_SHOPNO (в т.ч. /shops/08145)", async () => {
    const { app, store } = deps("INVALID_SHOPNO", freshCounters());
    for (const path of ["/api/multi-shop/shops/12", "/api/multi-shop/shops/08145"]) {
      const response = await app.request(path);
      expect(response.status).toBe(400);
      expect(JSON.stringify(await response.json())).toContain("INVALID_SHOPNO");
    }
    store.close();
  });

  test("D. 503 SOURCE_UNAVAILABLE", async () => {
    const { app, store } = deps("SOURCE_UNAVAILABLE", freshCounters());
    const response = await app.request("/api/multi-shop/shops/8145");
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).toContain("SOURCE_UNAVAILABLE");
    store.close();
  });

  test("E. 503 при отсутствии lookup-зависимости (без исключения)", async () => {
    const { app, store } = deps(null, freshCounters(), false);
    const response = await app.request("/api/multi-shop/shops/8145");
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).toContain("SOURCE_UNAVAILABLE");
    store.close();
  });

  test("F. 503 при неожиданном исключении; внутренние детали не раскрываются", async () => {
    const { app, store } = deps("THROW", freshCounters());
    const response = await app.request("/api/multi-shop/shops/8145");
    const text = JSON.stringify(await response.json());
    expect(response.status).toBe(503);
    expect(text).toContain("SOURCE_UNAVAILABLE");
    expect(text).not.toContain("INTERNAL_LOOKUP_FAILURE");
    expect(text).not.toContain("SECRET");
    store.close();
  });

  test("G. Zero side effects: полный снимок 4 таблиц идентичен до/после lookup (SHOP_FOUND / UNKNOWN_SHOP / SOURCE_UNAVAILABLE)", async () => {
    for (const code of ["SHOP_FOUND", "UNKNOWN_SHOP", "SOURCE_UNAVAILABLE"] as ShopLookupCode[]) {
      const counters = freshCounters();
      const { app, store, path } = deps(code, counters);
      seed(store);                                  // в каждой таблице есть записи — проверяем не только «пусто → пусто»
      const before = snapshotAll(path);
      expect(Object.values(before).map((rows) => rows.length)).toEqual([1, 1, 1, 1]);

      await app.request("/api/multi-shop/shops/8145");

      const after = snapshotAll(path);
      expect(after).toEqual(before);                 // полное равенство содержимого всех строк
      expect(counters).toEqual(freshCounters());     // ни одного extraction-вызова
      store.close();
    }
  });

  test("H. регрессия: прежние jobs-маршруты отвечают, lookup их не ломает", async () => {
    const { app, store } = deps("SHOP_FOUND", freshCounters());
    expect((await app.request("/api/multi-shop/jobs")).status).toBe(200);
    expect((await app.request("/api/multi-shop/jobs/unknown-id")).status).toBe(404);
    expect((await app.request("/api/multi-shop/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shopNo: "12" }) })).status).toBe(400);
    expect((await app.request("/api/multi-shop/preflight", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shopNo: "12" }) })).status).toBe(400);
    store.close();
  });
});
