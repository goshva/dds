/**
 * MS3-01: тесты пакетной проверки эталонных магазинов (mock lookup/adapter, без реального Superset).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore } from "../../src/server/shops/jobs-store";
import { createRunner, type PreflightInput, type PreflightReport, type SourceAdapter } from "../../src/server/shops/jobs-runner";
import { multiShopRoutes } from "../../src/server/shops/extraction-api";
import { benchmarkRoutes } from "../../src/server/shops/benchmark-api";
import { createBenchmarkPreflightService, type BenchmarkPreflightReport } from "../../src/server/shops/benchmark-preflight";
import { BENCHMARK_STORES, buildBenchmarkRegistry, enabledBenchmarkStores, findBenchmarkByShopNo } from "../../src/server/shops/benchmark-registry";
import type { ShopLookupService, ShopLookupResult } from "../../src/server/shops/shop-lookup";
import { getActiveSourceProfile } from "../../src/server/shops/source-profile";
import { getMetricProfile } from "../../src/server/shops/metric-profile";

const dirs: string[] = [];
function tempDb(): string { const dir = mkdtempSync(join(tmpdir(), "ms3b-")); dirs.push(dir); return join(dir, "t.sqlite"); }
import { afterEach } from "bun:test";
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* уже удалено */ } } });

const NOW = new Date("2026-12-02T12:00:00.000Z");
const now = () => NOW;

/** Lookup-заглушка: маппинг shopNo → код; неизвестный магазин трактуется как UNKNOWN_SHOP. */
function fakeLookup(map: Record<string, ShopLookupResult["code"]>, datasetId = 3035): ShopLookupService & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async lookup(shopNo: string): Promise<ShopLookupResult> {
      calls.push(shopNo);
      const code = map[shopNo] ?? "UNKNOWN_SHOP";
      return { code, shopNo, datasetId: code === "INVALID_SHOPNO" ? datasetId : datasetId };
    },
  };
}

/** Adapter-заглушка: preflight поведению настраивается, fetch считывает вызовы (jobs не запускаются). */
function fakeAdapter(behavior: {
  ok?: (input: PreflightInput) => boolean;
  fields?: string[];
  throwOn?: (input: PreflightInput) => boolean;
}): SourceAdapter & { preflightCalls: PreflightInput[]; fetchCalls: PreflightInput[] } {
  const preflightCalls: PreflightInput[] = [];
  const fetchCalls: PreflightInput[] = [];
  return {
    preflightCalls,
    fetchCalls,
    async preflight(input): Promise<PreflightReport> {
      preflightCalls.push(input);
      if (behavior.throwOn?.(input)) throw new Error("SUPERSET_HTTP_503 (preflight)");
      const okResult = behavior.ok ? behavior.ok(input) : true;
      return {
        shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: okResult,
        totalRawRows: okResult ? 100 : 0, uniqueTimestamps: okResult ? 10 : 0, firstTs: null, lastTs: null,
        fieldsAvailable: behavior.fields ?? ["shopno", "date_supply", "qty_orders_delivered"], warnings: [],
      };
    },
    async fetch(input) {
      fetchCalls.push(input);
      return { pages: [], rowsReceived: 0, observations: [], foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: 0, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0 };
    },
  };
}

const ALL_FOUND: Record<string, ShopLookupResult["code"]> = { "6028": "SHOP_FOUND", "8958": "SHOP_FOUND", "8471": "SHOP_FOUND", "9493": "SHOP_FOUND" };
type ShopNoString = (typeof BENCHMARK_STORES)[number]["shopNo"];
const shopNo = (value: string): ShopNoString => value as ShopNoString;

function makeService(lookup: ShopLookupService, adapter: SourceAdapter) {
  return createBenchmarkPreflightService({ lookup, adapter, now });
}

describe("MS3-01: benchmark registry", () => {
  test("R1: реестр содержит 4 эталонных магазина, неизменяем, без дублей", () => {
    expect(BENCHMARK_STORES.map((entry) => entry.shopNo as string)).toEqual(["6028", "8958", "8471", "9493"]);
    expect(BENCHMARK_STORES.map((entry) => entry.benchmarkId)).toEqual(["benchmark-6028", "benchmark-8958", "benchmark-8471", "benchmark-9493"]);
    expect(Object.isFrozen(BENCHMARK_STORES)).toBe(true);
    expect(Object.isFrozen(BENCHMARK_STORES[0])).toBe(true);
    expect(enabledBenchmarkStores().length).toBe(4);
    expect(findBenchmarkByShopNo(" 6028 ")?.benchmarkId).toBe("benchmark-6028");
    expect(findBenchmarkByShopNo("7745")).toBeNull();
    expect(findBenchmarkByShopNo("bad")).toBeNull();
  });

  test("R2: buildBenchmarkRegistry отклоняет дубли и некорректные shopNo", () => {
    expect(buildBenchmarkRegistry([{ benchmarkId: "a", shopNo: "6028" }, { benchmarkId: "b", shopNo: "6028" }])).toEqual({ ok: false, issues: ["DUPLICATE_SHOPNO"] });
    expect(buildBenchmarkRegistry([{ benchmarkId: "a", shopNo: "6028" }, { benchmarkId: "a", shopNo: "8958" }])).toEqual({ ok: false, issues: ["DUPLICATE_BENCHMARK_ID"] });
    expect(buildBenchmarkRegistry([{ benchmarkId: "a", shopNo: "12" }])).toEqual({ ok: false, issues: ["INVALID_SHOPNO"] });
    const okResult = buildBenchmarkRegistry([{ benchmarkId: "a", shopNo: "06028" }]);
    expect(okResult.ok).toBe(true);
  });
});

describe("MS3-01: benchmark preflight service (mock)", () => {
  test("S1: все четыре магазина найдены — полный успех", async () => {
    const report = await makeService(fakeLookup(ALL_FOUND), fakeAdapter({})).run();
    expect(report.scope).toBe("all");
    expect(report.totals).toEqual({ checked: 4, found: 4, sourceAvailable: 4, metricsAvailable: 4, errors: 0 });
    expect(report.blockingReasons).toEqual([]);
    for (const entry of report.results) {
      expect(entry.lookupStatus).toBe("SHOP_FOUND");
      expect(entry.sourceStatus).toBe("SOURCE_OK");
      expect(entry.preflightStatus).toBe("PREFLIGHT_PASSED");
      expect(entry.metricStatus).toBe("METRIC_AVAILABLE");
      expect(entry.availableMetricProfileIds).toEqual(["qty_orders_delivered"]);
      expect(entry.supportedTimeFields).toContain("date_supply");
      expect(entry.checkedAt).toBe(NOW.toISOString());
    }
  });

  test("S2: один магазин не найден — UNKNOWN_SHOP, остальные проверены", async () => {
    const lookup = fakeLookup({ ...ALL_FOUND, "8471": "UNKNOWN_SHOP" });
    const report = await makeService(lookup, fakeAdapter({})).run();
    const missing = report.results.find((entry) => entry.shopNo === "8471")!;
    expect(missing.lookupStatus).toBe("UNKNOWN_SHOP");
    expect(missing.sourceStatus).toBe("NOT_CHECKED");
    expect(missing.preflightStatus).toBe("NOT_CHECKED");
    expect(missing.blockingReasons).toContain("UNKNOWN_SHOP");
    expect(report.totals.found).toBe(3);
    expect(report.totals.checked).toBe(4);
    expect(lookup.calls).toEqual(["6028", "8958", "8471", "9493"]); // последовательно, все
  });

  test("S3: источник Superset недоступен — SOURCE_UNAVAILABLE, не UNKNOWN_SHOP", async () => {
    const report = await makeService(fakeLookup({ ...ALL_FOUND, "6028": "SOURCE_UNAVAILABLE" }), fakeAdapter({})).run();
    const entry = report.results.find((item) => item.shopNo === "6028")!;
    expect(entry.lookupStatus).toBe("SOURCE_UNAVAILABLE");
    expect(entry.sourceStatus).toBe("SOURCE_UNAVAILABLE");
    expect(entry.blockingReasons).toContain("SOURCE_UNAVAILABLE");
    expect(report.totals.errors).toBe(1);
  });

  test("S4: нет подходящего Source Profile (dataset из lookup неизвестен) — без fallback на 3035", async () => {
    const lookup = fakeLookup(ALL_FOUND, 9999);
    const adapter = fakeAdapter({});
    const report = await makeService(lookup, adapter).run();
    for (const entry of report.results) {
      expect(entry.sourceStatus).toBe("SOURCE_PROFILE_UNSUPPORTED");
      expect(entry.sourceProfileId).toBeNull();
      expect(entry.blockingReasons).toContain("SOURCE_PROFILE_UNSUPPORTED");
      expect(entry.preflightStatus).toBe("NOT_CHECKED");
    }
    expect(adapter.preflightCalls.length).toBe(0);
  });

  test("S5: магазин найден, но метрика отсутствует в источнике — METRIC_UNAVAILABLE", async () => {
    const adapter = fakeAdapter({ fields: ["shopno", "date_supply"], ok: () => false });
    const report = await makeService(fakeLookup(ALL_FOUND), adapter).run();
    for (const entry of report.results) {
      expect(entry.preflightStatus).toBe("PREFLIGHT_FAILED");
      expect(entry.metricStatus).toBe("METRIC_UNAVAILABLE");
      expect(entry.blockingReasons).toContain("PREFLIGHT_FAILED");
    }
    expect(report.totals.metricsAvailable).toBe(0);
  });

  test("S6: метрика есть, но временное поле не поддерживается источником — TIME_FIELD_UNSUPPORTED", async () => {
    const adapter = fakeAdapter({ fields: ["shopno", "qty_orders_delivered"] });
    const report = await makeService(fakeLookup(ALL_FOUND), adapter).run();
    for (const entry of report.results) {
      expect(entry.timeFieldStatus).toBe("MISSING");
      expect(entry.blockingReasons).toContain("TIME_FIELD_UNSUPPORTED");
    }
  });

  test("S7: preflight бросает ошибку — PREFLIGHT_ERROR, статусы обнаружения сохранены", async () => {
    const adapter = fakeAdapter({ throwOn: (input) => input.shopNo === "8958" });
    const report = await makeService(fakeLookup(ALL_FOUND), adapter).run();
    const failed = report.results.find((entry) => entry.shopNo === "8958")!;
    expect(failed.preflightStatus).toBe("PREFLIGHT_ERROR");
    expect(failed.lookupStatus).toBe("SHOP_FOUND");
    expect(failed.sourceStatus).toBe("SOURCE_OK");
    expect(failed.blockingReasons.some((reason) => reason.startsWith("PREFLIGHT_ERROR:"))).toBe(true);
    expect(report.results.filter((entry) => entry.preflightStatus === "PREFLIGHT_PASSED").length).toBe(3);
  });

  test("S8: ошибка одного магазина не прерывает проверку остальных", async () => {
    const lookup = fakeLookup({ "6028": "SOURCE_UNAVAILABLE", "8958": "UNKNOWN_SHOP", "8471": "SHOP_FOUND", "9493": "SHOP_FOUND" });
    const adapter = fakeAdapter({ throwOn: (input) => input.shopNo === "8471" });
    const report = await makeService(lookup, adapter).run();
    expect(report.results.length).toBe(4);
    expect(report.results.map((entry) => entry.shopNo)).toEqual(["6028", "8958", "8471", "9493"]);
    expect(report.results[3]!.preflightStatus).toBe("PREFLIGHT_PASSED");
  });

  test("S9: повторный запуск идемпотентен по структуре", async () => {
    const service = makeService(fakeLookup(ALL_FOUND), fakeAdapter({}));
    const first = await service.run();
    const second = await service.run();
    expect(second.results.length).toBe(first.results.length);
    expect(JSON.stringify({ ...second, results: second.results.map((entry) => ({ ...entry, checkedAt: "" })) }))
      .toBe(JSON.stringify({ ...first, results: first.results.map((entry) => ({ ...entry, checkedAt: "" })) }));
  });

  test("S10/S11/S12: нет jobs, нет записей в хранилище, forecastEligible=false не обходится", async () => {
    const store = new JobsStore(tempDb());
    const adapter = fakeAdapter({});
    const runner = createRunner(store, adapter, { pageSize: 10, maxPages: 1 });
    const app = multiShopRoutes({ store, runner, adapter, lookup: fakeLookup(ALL_FOUND) });
    app.route("/", benchmarkRoutes({ preflight: makeService(fakeLookup(ALL_FOUND), adapter) }));

    const response = await app.request("/api/multi-shop/benchmarks/preflight", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; data: BenchmarkPreflightReport };
    expect(body.status).toBe("ok");
    expect(body.data.results.length).toBe(4);
    // fetch адаптера не вызывался, jobs в хранилище не появились
    expect(adapter.fetchCalls.length).toBe(0);
    expect(store.listJobs(200).length).toBe(0);
    // forecastEligible зарегистрированной метрики остаётся false и не влияет на read-only проверку,
    // но и не «снимается» сервисом: в отчёте нет полей forecast/persistence
    expect(getMetricProfile("qty_orders_delivered")!.forecastEligible).toBe(false);
    expect(JSON.stringify(body.data).toLowerCase()).not.toContain("forecasteligible");
    store.close();
  });

  test("S13: неизвестный dataset не получает fallback на 3035 (прямая проверка сервиса)", async () => {
    const lookup = fakeLookup({ "6028": "SHOP_FOUND" }, 3035);
    // одиночный прогон по одному магазину с активным профилем на неизвестном dataset
    const service = createBenchmarkPreflightService({
      lookup: { async lookup(shopNo) { return { code: "SHOP_FOUND", shopNo, datasetId: 4242 }; } },
      adapter: fakeAdapter({}),
      activeProfile: { ...getActiveSourceProfile(), datasetId: 4242, id: "unknown-4242" },
      profiles: [],
      metrics: [],
      now,
    });
    const report = await service.run({ shopNo: "6028" });
    const entry = report.results[0]!;
    expect(entry.datasetId).toBe(4242);
    expect(entry.sourceStatus).toBe("SOURCE_PROFILE_UNSUPPORTED");
    expect(entry.sourceProfileId).toBeNull();
    expect(entry.availableMetricProfileIds).toEqual([]);
    expect(entry.metricStatus).toBe("METRIC_NOT_CHECKED");
    expect(lookup.calls).toEqual([]);
  });

  test("S4b: одиночный прогон --shop для эталонного магазина", async () => {
    const report = await makeService(fakeLookup({ "6028": "SHOP_FOUND" }), fakeAdapter({})).run({ shopNo: "6028" });
    expect(report.scope).toBe("single");
    expect(report.results[0]!.benchmarkId).toBe("benchmark-6028");
    expect(report.results[0]!.lookupStatus).toBe("SHOP_FOUND");
  });

  test("S4c: одиночный прогон для не-эталонного магазина — benchmarkId=null", async () => {
    const report = await makeService(fakeLookup({ "7745": "SHOP_FOUND" }), fakeAdapter({})).run({ shopNo: "7745" });
    expect(report.results[0]!.benchmarkId).toBeNull();
    expect(report.results[0]!.preflightStatus).toBe("PREFLIGHT_PASSED");
  });
});

describe("MS3-01: API POST /api/multi-shop/benchmarks/preflight", () => {
  function appWith(service: ReturnType<typeof createBenchmarkPreflightService>) {
    const store = new JobsStore(tempDb());
    const adapter = fakeAdapter({});
    const runner = createRunner(store, adapter, { pageSize: 10, maxPages: 1 });
    const app = multiShopRoutes({ store, runner, adapter });
    app.route("/", benchmarkRoutes({ preflight: service }));
    return { app, store, adapter };
  }

  test("A1: пустое тело — проверка всех магазинов", async () => {
    const { app, store } = appWith(createBenchmarkPreflightService({ lookup: fakeLookup(ALL_FOUND), adapter: fakeAdapter({}), now }));
    const response = await app.request("/api/multi-shop/benchmarks/preflight", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: BenchmarkPreflightReport };
    expect(body.data.scope).toBe("all");
    expect(body.data.results.length).toBe(4);
    expect(store.listJobs(200).length).toBe(0);
    store.close();
  });

  test("A2: shopNo в теле — одиночная проверка", async () => {
    const { app, store } = appWith(createBenchmarkPreflightService({ lookup: fakeLookup({ "8958": "SHOP_FOUND" }), adapter: fakeAdapter({}), now }));
    const response = await app.request("/api/multi-shop/benchmarks/preflight", { method: "POST", body: JSON.stringify({ shopNo: "8958" }), headers: { "content-type": "application/json" } });
    const body = (await response.json()) as { data: BenchmarkPreflightReport };
    expect(body.data.scope).toBe("single");
    expect(body.data.results[0]!.shopNo).toBe("8958");
    expect(store.listJobs(200).length).toBe(0);
    store.close();
  });

  test("A3: некорректный shopNo — 400 INVALID_SHOPNO", async () => {
    const { app, store } = appWith(createBenchmarkPreflightService({ lookup: fakeLookup({}), adapter: fakeAdapter({}), now }));
    const response = await app.request("/api/multi-shop/benchmarks/preflight", { method: "POST", body: JSON.stringify({ shopNo: "../../etc" }), headers: { "content-type": "application/json" } });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { status: string; meta: { reason: string } };
    expect(body.status).toBe("not_available");
    expect(body.meta.reason).toBe("INVALID_SHOPNO");
    expect(store.listJobs(200).length).toBe(0);
    store.close();
  });

  test("A4: dryRun через API — без обращений к lookup/adapter", async () => {
    const lookup = fakeLookup(ALL_FOUND);
    const adapter = fakeAdapter({});
    const { app, store } = appWith(createBenchmarkPreflightService({ lookup, adapter, now }));
    const response = await app.request("/api/multi-shop/benchmarks/preflight", { method: "POST", body: JSON.stringify({ dryRun: true }), headers: { "content-type": "application/json" } });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: BenchmarkPreflightReport };
    expect(body.data.dryRun).toBe(true);
    expect(lookup.calls.length).toBe(0);
    expect(adapter.preflightCalls.length).toBe(0);
    expect(store.listJobs(200).length).toBe(0);
    store.close();
  });

  test("A5: невалидное dryRun — 400", async () => {
    const { app, store } = appWith(createBenchmarkPreflightService({ lookup: fakeLookup({}), adapter: fakeAdapter({}), now }));
    const response = await app.request("/api/multi-shop/benchmarks/preflight", { method: "POST", body: JSON.stringify({ dryRun: "yes" }), headers: { "content-type": "application/json" } });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { meta: { reason: string } };
    expect(body.meta.reason).toBe("INVALID_DRY_RUN");
    store.close();
  });

  test("S14: CLI --dry-run не выполняет запросов к Superset (干 проверка через dryRun-сервис)", async () => {
    // Прямая проверка контракта dry-run: ни lookup, ни adapter не вызываются (см. A4); здесь — контракт сервиса.
    const lookup = fakeLookup(ALL_FOUND);
    const adapter = fakeAdapter({});
    const report = await makeService(lookup, adapter).run({ dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(lookup.calls).toEqual([]);
    expect(adapter.preflightCalls).toEqual([]);
    expect(adapter.fetchCalls).toEqual([]);
    expect(report.results.length).toBe(4);
    for (const entry of report.results) {
      expect(entry.lookupStatus).toBe("NOT_RUN");
      expect(entry.preflightStatus).toBe("NOT_CHECKED");
      expect(entry.sourceStatus).toBe("SOURCE_OK"); // реестр: активный профиль 3035 поддерживается
    }
  });
});
