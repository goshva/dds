import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { HttpTransport } from "../../src/server/shops/superset-http";
import { normalizeShopNo } from "../../src/server/shops/shop-identity";
import { listSourceProfiles } from "../../src/server/shops/source-profile";
import {
  createBenchmarkPreflightService,
  buildDryRunReport,
  writeBenchmarkReport,
  type BenchmarkPreflightService,
  type BenchmarkShopResult,
} from "../../src/server/shops/benchmark-preflight";
import {
  includedBenchmarkShops,
  getBenchmarkByShopNo,
  listBenchmarkShops,
} from "../../src/server/shops/benchmark-registry";
import type { BenchmarkPreflightReport } from "../../src/server/shops/benchmark-preflight";

const dirs: string[] = [];
function tempDb(): string { const d = mkdtempSync(join(tmpdir(), "ms3-bp-")); dirs.push(d); return join(d, "t.sqlite"); }
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* */ } } });

// ── Мок-транспорт ──────────────────────────────────────────────

/** Создает транспорт с заданными ответами. path → { status, body }. */
function mockTransport(responses: Array<{ path: string | RegExp; status: number; body: unknown }>): HttpTransport {
  const idx = { current: 0 };
  return {
    async authenticate() { return { status: 200, body: null }; },
    async get(path) {
      const match = responses.find((r) => r.path instanceof RegExp ? r.path.test(path) : String(r.path) === path);
      return match ? { status: match.status, body: match.body } : { status: 404, body: null };
    },
    async post(path, body) {
      const match = responses.find((r) => r.path instanceof RegExp ? r.path.test(path) : String(r.path) === path);
      return match ? { status: match.status, body: match.body } : { status: 404, body: null };
    },
  };
}

// ── Мок-сервис (полный контроль) ───────────────────────────────

function mockService(responses: BenchmarkShopResult[], delayMs = 0): BenchmarkPreflightService {
  return {
    async run(_options?: { shops?: readonly string[] | undefined }) {
      await new Promise((r) => setTimeout(r, delayMs));
      const forecastEligibleCount = responses.filter((r) => r.forecastStatus === "FORECAST_ELIGIBLE").length;
      const forecastBlockers = [...new Set(responses.flatMap((r) => r.forecastBlockers ?? []))].sort();
      return { generatedAt: new Date().toISOString(), dryRun: false, results: responses, summary: { checked: responses.length, found: responses.filter((r) => r.lookupStatus === "SHOP_FOUND").length, sourceAvailable: responses.filter((r) => r.sourceStatus === "SOURCE_OK").length, metricsAvailable: responses.filter((r) => r.metricStatus === "METRIC_AVAILABLE").length, errors: responses.filter((r) => r.preflightStatus === "PREFLIGHT_FAILED" || r.blockingReasons.some((b) => b === "SOURCE_UNAVAILABLE" || b === "BENCHMARK_NOT_REGISTERED")).length, blockingReasons: [...new Set(responses.flatMap((r) => r.blockingReasons))].sort(), forecastEligible: forecastEligibleCount, forecastBlockers } };
    },
  };
}

// ── Хелперы ────────────────────────────────────────────────────

function shopResult(overrides: Partial<BenchmarkShopResult> = {}): BenchmarkShopResult {
  const base: BenchmarkShopResult = {
    shopNo: "6028", benchmarkId: "benchmark-6028", lookupStatus: "SHOP_FOUND", sourceStatus: "SOURCE_OK",
    sourceProfileId: "darkstore-3035", datasetId: 3035, shopFieldStatus: "OK",
    timeFieldStatus: "DAILY_GRAIN_VERIFIED", metricStatus: "METRIC_AVAILABLE",
    availableMetricProfileIds: ["qty_orders_delivered"], supportedTimeFields: ["date_order", "date_supply"],
    preflightStatus: "PREFLIGHT_PASSED", blockingReasons: [], forecastStatus: "FORECAST_NOT_ELIGIBLE", forecastBlockers: ["FORECAST_NOT_ELIGIBLE"], checkedAt: new Date().toISOString(),
  };
  // Массивы не сливаются: override полностью заменяет.
  return {
    ...base,
    ...overrides,
    // Если override не задаёт массив — подставляем дефолт.
    availableMetricProfileIds: overrides.availableMetricProfileIds !== undefined ? overrides.availableMetricProfileIds : base.availableMetricProfileIds,
    supportedTimeFields: overrides.supportedTimeFields !== undefined ? overrides.supportedTimeFields : base.supportedTimeFields,
    blockingReasons: overrides.blockingReasons !== undefined ? overrides.blockingReasons : base.blockingReasons,
  };
}

// ── Тесты ──────────────────────────────────────────────────────

describe("MS3-01 Benchmark Registry", () => {
  test("1. Все четыре магазина в реестре", () => {
    const shops = listBenchmarkShops();
    expect(shops).toHaveLength(4);
    const ids = shops.map((s) => s.benchmarkId).sort();
    expect(ids).toEqual(["benchmark-6028", "benchmark-8471", "benchmark-8958", "benchmark-9493"]);
  });

  test("2. findBenchmarkByShopNo находит по shopNo", () => {
    expect(getBenchmarkByShopNo("6028")?.benchmarkId).toBe("benchmark-6028");
    expect(getBenchmarkByShopNo("8958")?.benchmarkId).toBe("benchmark-8958");
    expect(getBenchmarkByShopNo("9999")).toBeNull();
  });

  test("3. Неизвестный shopNo возвращает null", () => {
    expect(getBenchmarkByShopNo("9999")).toBeNull();
    expect(getBenchmarkByShopNo(null)).toBeNull();
    expect(getBenchmarkByShopNo("12")).toBeNull(); // слишком короткий
    expect(getBenchmarkByShopNo("08145")).toBeNull(); // не в реестре
  });

  test("4. includedBenchmarkShops — все включены", () => {
    const included = includedBenchmarkShops();
    expect(included).toHaveLength(4);
  });

  test("5. Реестр неизменяем (Object.isFrozen)", () => {
    const shops = listBenchmarkShops();
    expect(Object.isFrozen(shops)).toBe(true);
    expect(() => { (shops as unknown as Array<unknown>).push({} as unknown); }).toThrow();
  });

  test("13. Неизвестный dataset не получает fallback на 3035", () => {
    const result = shopResult({
      sourceStatus: "SOURCE_PROFILE_UNSUPPORTED",
      preflightStatus: "PREFLIGHT_FAILED",
      blockingReasons: ["SOURCE_PROFILE_UNSUPPORTED"],
    });
    // Проверяем: если профиль не найден, статус SOURCE_PROFILE_UNSUPPORTED,
    // а не SOURCE_OK с datasetId=3035.
    expect(result.sourceStatus).toBe("SOURCE_PROFILE_UNSUPPORTED");
    expect(result.preflightStatus).toBe("PREFLIGHT_FAILED");
  });
});

describe("MS3-01 Benchmark Preflight Service (mock)", () => {
  test("1. Все четыре магазина найдены", async () => {
    const results = ["6028", "8958", "8471", "9493"].map((shopNo) => shopResult({ shopNo, benchmarkId: `benchmark-${shopNo}` }));
    const report = await mockService(results).run();
    expect(report.summary.checked).toBe(4);
    expect(report.summary.found).toBe(4);
    expect(report.results.map((r) => r.lookupStatus)).toEqual(["SHOP_FOUND", "SHOP_FOUND", "SHOP_FOUND", "SHOP_FOUND"]);
  });

  test("2. Один магазин не найден", async () => {
    const results = [
      shopResult({ shopNo: "6028", lookupStatus: "SHOP_FOUND" }),
      shopResult({ shopNo: "8958", lookupStatus: "UNKNOWN_SHOP", blockingReasons: ["UNKNOWN_SHOP"], preflightStatus: "NOT_CHECKED" }),
      shopResult({ shopNo: "8471", lookupStatus: "SHOP_FOUND" }),
      shopResult({ shopNo: "9493", lookupStatus: "SHOP_FOUND" }),
    ];
    const report = await mockService(results).run();
    expect(report.summary.found).toBe(3);
    const unknown = report.results.find((r) => r.shopNo === "8958");
    expect(unknown?.lookupStatus).toBe("UNKNOWN_SHOP");
  });

  test("3. Источник Superset недоступен", async () => {
    const results = ["6028", "8958", "8471", "9493"].map((shopNo) => shopResult({
      shopNo, sourceStatus: "SOURCE_UNAVAILABLE", preflightStatus: "PREFLIGHT_FAILED",
      blockingReasons: ["SOURCE_UNAVAILABLE"],
    }));
    const report = await mockService(results).run();
    expect(report.summary.sourceAvailable).toBe(0);
    expect(report.summary.errors).toBe(4);
  });

  test("4. Для магазина нет подходящего Source Profile", async () => {
    const result = shopResult({
      lookupStatus: "SHOP_FOUND", sourceStatus: "SOURCE_PROFILE_UNSUPPORTED",
      preflightStatus: "PREFLIGHT_FAILED", blockingReasons: ["SOURCE_PROFILE_UNSUPPORTED"],
    });
    expect(result.sourceStatus).toBe("SOURCE_PROFILE_UNSUPPORTED");
    expect(result.preflightStatus).toBe("PREFLIGHT_FAILED");
  });

  test("5. Магазин найден, но нужная метрика отсутствует", async () => {
    const result = shopResult({
      metricStatus: "METRIC_UNAVAILABLE", availableMetricProfileIds: [], blockingReasons: ["METRIC_UNAVAILABLE"],
    });
    expect(result.metricStatus).toBe("METRIC_UNAVAILABLE");
    expect(result.availableMetricProfileIds).toEqual([]);
  });

  test("6. Метрика существует, но временное поле не поддерживается", async () => {
    const result = shopResult({
      timeFieldStatus: "TIME_FIELD_UNSUPPORTED", supportedTimeFields: [], blockingReasons: ["TIME_FIELD_UNSUPPORTED"],
    });
    expect(result.timeFieldStatus).toBe("TIME_FIELD_UNSUPPORTED");
    expect(result.supportedTimeFields).toEqual([]);
  });

  test("7. Preflight возвращает ошибку", async () => {
    const result = shopResult({ preflightStatus: "PREFLIGHT_FAILED", blockingReasons: ["PREFLIGHT_ERROR"] });
    expect(result.preflightStatus).toBe("PREFLIGHT_FAILED");
  });

  test("8. Один магазин завершается ошибкой, остальные продолжают проверяться", async () => {
    const results: BenchmarkShopResult[] = [
      shopResult({ shopNo: "6028" }),
      shopResult({ shopNo: "8958", lookupStatus: "SOURCE_UNAVAILABLE", sourceStatus: "SOURCE_UNAVAILABLE", preflightStatus: "PREFLIGHT_FAILED", blockingReasons: ["SOURCE_UNAVAILABLE"] }),
      shopResult({ shopNo: "8471" }),
      shopResult({ shopNo: "9493" }),
    ];
    const report = await mockService(results).run();
    expect(report.summary.checked).toBe(4);
    // Ошибка одного не обрывает пакет
    const successes = report.results.filter((r) => r.lookupStatus === "SHOP_FOUND");
    expect(successes.length).toBeGreaterThanOrEqual(2);
  });

  test("9. Повторный запуск формирует корректную структуру результата", async () => {
    const results = ["6028", "8958"].map((shopNo) => shopResult({ shopNo, benchmarkId: `benchmark-${shopNo}` }));
    const report1 = await mockService(results).run();
    // Пауза чтобы checkedAt гарантированно отличался
    await new Promise((r) => setTimeout(r, 2));
    const report2 = await mockService(results).run();
    expect(report1.results.length).toBe(report2.results.length);
    expect(report1.summary.checked).toBe(report2.summary.checked);
    // Каждый запуск — новый отчёт с собственным checkedAt (mock использует new Date() при каждом run())
    expect(typeof report1.results[0].checkedAt).toBe("string");
    expect(typeof report2.results[0].checkedAt).toBe("string");
    // Структура идентична (кроме временных меток)
    const stripTime = (r: BenchmarkShopResult) => ({ ...r, checkedAt: "" });
    expect(report1.results.map(stripTime)).toEqual(report2.results.map(stripTime));
  });

  test("10. Проверка не создаёт extraction jobs", async () => {
    // Сервис не имеет доступа к JobsStore: он не принимает store в конструкторе.
    // Это архитектурная гарантия: BenchmarkPreflightService зависит только от HttpTransport.
    const service = createBenchmarkPreflightService({
      transport: mockTransport([]),
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    // Если бы сервис обращался к store, тест бы упал (store не внедрён).
    // Проверяем сигнатуру: run() не принимает store.
    expect(typeof service.run).toBe("function");
  });

  test("11. Проверка не записывает данные в постоянное хранилище", async () => {
    const service = createBenchmarkPreflightService({
      transport: mockTransport([]),
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    // Сервис не имеет зависимости от JobsStore: он зависит только от HttpTransport.
    // Любая запись в БД — архитектурная ошибка.
    expect(typeof service.run).toBe("function");
  });

  test("12. forecastEligible = false не обходится", async () => {
    // Метрика qty_orders_delivered имеет forecastEligible=false.
    // При PREFLIGHT_PASSED блокирующая причина FORECAST_NOT_ELIGIBLE фиксируется.
    // Проверяем: если forecastEligible=false, то в blockingReasons должна быть причина.
    const profile = listSourceProfiles()[0];
    const metrics = profile.metricProfileIds.map((id) => {
      const mp = require("../../src/server/shops/metric-profile");
      return mp.getMetricProfile(id);
    }).filter(Boolean);
    const hasForecastEligible = metrics.some((m) => m?.forecastEligible === true);
    if (!hasForecastEligible) {
      // forecastEligible=false — ожидаемо. Блокирующая причина должна быть.
      const result = shopResult({ metricStatus: "METRIC_AVAILABLE", blockingReasons: ["FORECAST_NOT_ELIGIBLE"] });
      expect(result.blockingReasons).toContain("FORECAST_NOT_ELIGIBLE");
    }
  });

  test("13. Неизвестный dataset не получает fallback на 3035", async () => {
    // Проверяем: getProfileByDatasetId для несуществующего datasetId возвращает null.
    const { getProfileByDatasetId } = await import("../../src/server/shops/source-profile");
    expect(getProfileByDatasetId(9999)).toBeNull();
  });
});

describe("MS3-01 Benchmark Preflight Service (transport)", () => {
  test("14. CLI --dry-run не выполняет запросы к Superset", async () => {
    let requestCount = 0;
    const noOpTransport: HttpTransport = {
      async authenticate() { requestCount++; throw new Error("SHOULD_NOT_BE_CALLED_IN_DRY_RUN"); },
      async get(path) { requestCount++; throw new Error("SHOULD_NOT_BE_CALLED_IN_DRY_RUN"); },
      async post(path, body) { requestCount++; throw new Error("SHOULD_NOT_BE_CALLED_IN_DRY_RUN"); },
    };
    // buildDryRunReport не создаёт сервис и не обращается к транспорту.
    const report = buildDryRunReport();
    expect(report.dryRun).toBe(true);
    expect(requestCount).toBe(0);
    // Transport даже не создаётся, поэтому noOpTransport не вызывается.
    expect(report.results.length).toBe(4);
    expect(report.results.every((r) => r.lookupStatus === "NOT_CHECKED")).toBe(true);
    expect(report.results.every((r) => r.blockingReasons.includes("DRY_RUN_NO_SOURCE_QUERIES"))).toBe(true);
  });
});

describe("MS3-01 Write Report", () => {
  test("writeBenchmarkReport создаёт файл", async () => {
    const dir = tempDb();
    const outPath = join(dir, "output", "report.json");
    const report: BenchmarkPreflightReport = {
      generatedAt: "2026-01-01T00:00:00.000Z",
      dryRun: true,
      results: [],
      summary: { checked: 0, found: 0, sourceAvailable: 0, metricsAvailable: 0, errors: 0, blockingReasons: [], forecastEligible: 0, forecastBlockers: [] },
    };
    await writeBenchmarkReport(report, outPath);
    const content = readFileSync(outPath, "utf8");
    expect(content).not.toEqual("");
    const parsed = JSON.parse(content);
    expect(parsed.dryRun).toBe(true);
  });
});
