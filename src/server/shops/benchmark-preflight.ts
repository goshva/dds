import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { MetricProfile } from "./metric-profile";
import { forecastEligible, resolveMetricsForSource } from "./metric-profile";
import { createRetryContext, type RetryContext } from "./retry-context";
import { callWithRetry, defaultTransport, type HttpTransport } from "./superset-http";
import { interpretLookupResponse, type ShopLookupCode } from "./shop-lookup";
import { normalizeShopNo, toSourceShopNo, type ShopNo } from "./shop-identity";
import { getActiveSourceProfile, listSourceProfiles, type SourceProfile } from "./source-profile";
import { resolveTimeDimension } from "./time-dimension";
import { includedBenchmarkShops, type BenchmarkShop } from "./benchmark-registry";

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ── Статусы (ТЗ MS3-01/01B). lookupStatus переиспользует коды Shop Lookup. ──

export type BenchmarkLookupStatus = ShopLookupCode | "NOT_CHECKED";
export type BenchmarkSourceStatus = "SOURCE_OK" | "SOURCE_UNAVAILABLE" | "SOURCE_PROFILE_UNSUPPORTED" | "NOT_CHECKED";
export type FieldCheckStatus = "OK" | "MISSING" | "NOT_CHECKED";
export type TimeFieldCheckStatus = "TECHNICALLY_SUPPORTED" | "DAILY_GRAIN_VERIFIED" | "SEMANTICS_CONFIRMED" | "TIME_FIELD_UNSUPPORTED" | "NOT_CHECKED";
export type MetricCheckStatus = "METRIC_AVAILABLE" | "METRIC_UNAVAILABLE" | "METRIC_UNCONFIRMED" | "NOT_CHECKED";
export type PreflightOverallStatus = "PREFLIGHT_PASSED" | "PREFLIGHT_FAILED" | "NOT_CHECKED";
/** MS3-01B: готовность к прогнозу независима от готовности extraction (blockingReasons). */
export type ForecastCheckStatus = "FORECAST_ELIGIBLE" | "FORECAST_NOT_ELIGIBLE" | "FORECAST_NOT_ASSESSED";

/** Итог проверки одного эталонного магазина; неизвестные поля — null/пустой массив, вымышленных значений нет. */
export interface BenchmarkShopResult {
  shopNo: string;
  benchmarkId: string | null;
  lookupStatus: BenchmarkLookupStatus;
  sourceStatus: BenchmarkSourceStatus;
  sourceProfileId: string | null;
  datasetId: number | null;
  shopFieldStatus: FieldCheckStatus;
  timeFieldStatus: TimeFieldCheckStatus;
  metricStatus: MetricCheckStatus;
  availableMetricProfileIds: string[];
  supportedTimeFields: string[];
  preflightStatus: PreflightOverallStatus;
  blockingReasons: string[];
  forecastStatus: ForecastCheckStatus;
  forecastBlockers: string[];
  checkedAt: string;
}

export interface BenchmarkPreflightSummary {
  checked: number;
  found: number;
  sourceAvailable: number;
  metricsAvailable: number;
  errors: number;
  blockingReasons: string[];
  forecastEligible: number;
  forecastBlockers: string[];
}

export interface BenchmarkPreflightReport {
  generatedAt: string;
  dryRun: boolean;
  results: BenchmarkShopResult[];
  summary: BenchmarkPreflightSummary;
}

export interface BenchmarkPreflightService {
  run(options?: { shops?: readonly string[] }): Promise<BenchmarkPreflightReport>;
}

function emptyResult(shop: BenchmarkShop | null, shopNo: string, checkedAt: string): BenchmarkShopResult {
  return {
    shopNo,
    benchmarkId: shop?.benchmarkId ?? null,
    lookupStatus: "NOT_CHECKED", sourceStatus: "NOT_CHECKED",
    sourceProfileId: null, datasetId: null,
    shopFieldStatus: "NOT_CHECKED", timeFieldStatus: "TIME_FIELD_UNSUPPORTED", metricStatus: "NOT_CHECKED",
    availableMetricProfileIds: [], supportedTimeFields: [],
    preflightStatus: "NOT_CHECKED", blockingReasons: [],
    forecastStatus: "FORECAST_NOT_ASSESSED", forecastBlockers: [], checkedAt,
  };
}

/** Источник подтверждён только профилем из реестра; fallback на DARKSTORE_3035 для неизвестного dataset запрещён. */
function profileForDataset(datasetId: number): SourceProfile | null {
  return listSourceProfiles().find((profile) => profile.datasetId === datasetId) ?? null;
}

/** Разрешение метрик через существующий Metric Profile Registry (кросс-датасет отклоняется). */
function registeredMetrics(profile: SourceProfile): MetricProfile[] {
  const resolved = resolveMetricsForSource(profile.datasetId, profile.metricProfileIds);
  return resolved.ok ? resolved.metrics : [];
}

interface DatasetEvidence { columns: string[]; savedMetrics: string[] | null }

/** Один bounded dataset-detail на магазин: read-only GET /api/v1/dataset/:id. */
async function fetchDatasetDetail(datasetId: number, context: RetryContext, transport: HttpTransport, attempts: number, sleepFn: (ms: number) => Promise<void>): Promise<DatasetEvidence> {
  const detail = await callWithRetry("dataset-detail", "metadata", context, { attempts, sleep: sleepFn, events: { push: () => {} } },
    () => transport.get(`/api/v1/dataset/${datasetId}`),
    (body) => body as { result?: { columns?: Array<{ column_name?: string }>; metrics?: Array<{ metric_name?: string; name?: string }> } });
  const columns = (detail?.result?.columns ?? []).map((column) => String(column.column_name ?? "")).filter(Boolean);
  const metricsKnown = Array.isArray(detail?.result?.metrics);
  const savedMetrics = metricsKnown ? (detail?.result?.metrics ?? []).map((metric) => String(metric.metric_name ?? metric.name ?? "")).filter(Boolean) : null;
  return { columns, savedMetrics };
}

/** Проверка временных полей профиля через существующий resolveTimeDimension (дневная гранулярность). */
function checkTimeFields(profile: SourceProfile): { supported: string[]; status: TimeFieldCheckStatus } {
  const supported: string[] = [];
  let status: TimeFieldCheckStatus = "TIME_FIELD_UNSUPPORTED";
  for (const field of profile.supportedTimeFields) {
    if (!resolveTimeDimension(profile, field, "day").ok) continue;
    supported.push(field);
    const fieldStatus = profile.timeFieldStatus[field];
    if (fieldStatus === "SEMANTICS_CONFIRMED") status = "SEMANTICS_CONFIRMED";
    else if (fieldStatus === "DAILY_GRAIN_VERIFIED" && status !== "SEMANTICS_CONFIRMED") status = "DAILY_GRAIN_VERIFIED";
    else if (status === "TIME_FIELD_UNSUPPORTED") status = "TECHNICALLY_SUPPORTED";
  }
  return { supported, status };
}

/**
 * Пакетный read-only preflight эталонных магазинов: только lookup и metadata-запросы источника.
 * Jobs не создаются, в хранилище ничего не пишется, запросы строго последовательны (concurrency = 1).
 */
export function createBenchmarkPreflightService(options: {
  transport?: HttpTransport;
  maxAttempts?: number;
  pauseMs?: number;
  now?: () => Date;
} = {}): BenchmarkPreflightService {
  const attempts = options.maxAttempts ?? 2;
  const pauseMs = options.pauseMs ?? 250;
  const now = options.now ?? (() => new Date());
  const baseTransport = options.transport ?? defaultTransport();

  // Transport с троттлингом между HTTP-вызовами: пакетная проверка не должна нагружать Superset.
  const throttled: HttpTransport = {
    async authenticate() { await realSleep(pauseMs); return baseTransport.authenticate(); },
    async post(path, body) { await realSleep(pauseMs); return baseTransport.post(path, body); },
    async get(path) { await realSleep(pauseMs); return baseTransport.get(path); },
  };

  /** Магазин найден: profile → dataset-detail → независимые статусы поля, времени и метрик. */
  async function checkFoundShop(shop: BenchmarkShop, shopNo: ShopNo, datasetId: number, context: RetryContext): Promise<BenchmarkShopResult> {
    const result: BenchmarkShopResult = { ...emptyResult(shop, shopNo, now().toISOString()), lookupStatus: "SHOP_FOUND", datasetId };
    const profile = profileForDataset(datasetId);
    if (!profile) {
      // Источник без подтверждённого Source Profile: продолжать нельзя, fallback запрещён.
      result.sourceStatus = "SOURCE_PROFILE_UNSUPPORTED";
      result.preflightStatus = "PREFLIGHT_FAILED";
      result.blockingReasons.push("SOURCE_PROFILE_UNSUPPORTED");
      return result;
    }
    result.sourceProfileId = profile.id;
    result.sourceStatus = "SOURCE_OK";

    let evidence: DatasetEvidence;
    try {
      evidence = await fetchDatasetDetail(profile.datasetId, context, throttled, attempts, realSleep);
    } catch {
      result.preflightStatus = "PREFLIGHT_FAILED";
      result.blockingReasons.push("PREFLIGHT_ERROR");
      return result;
    }

    result.shopFieldStatus = evidence.columns.includes(profile.shopField) ? "OK" : "MISSING";
    const timeCheck = checkTimeFields(profile);
    result.supportedTimeFields = timeCheck.supported;
    result.timeFieldStatus = timeCheck.status;

    const metrics = registeredMetrics(profile);
    // Наличие магазина ≠ доступность метрики: статус только по фактическому списку saved metrics датасета.
    if (evidence.savedMetrics === null) result.metricStatus = "METRIC_UNCONFIRMED";
    else {
      const available = metrics.filter((metric) => evidence.savedMetrics!.includes(metric.metricName));
      result.availableMetricProfileIds = available.map((metric) => metric.metricProfileId);
      result.metricStatus = available.length > 0 ? "METRIC_AVAILABLE" : "METRIC_UNAVAILABLE";
    }

    const blockers: string[] = [];
    if (result.shopFieldStatus !== "OK") blockers.push("SHOP_FIELD_MISSING");
    if (result.timeFieldStatus === "TIME_FIELD_UNSUPPORTED") blockers.push("TIME_FIELD_UNSUPPORTED");
    if (result.metricStatus === "METRIC_UNAVAILABLE") blockers.push("METRIC_UNAVAILABLE");
    if (result.metricStatus === "METRIC_UNCONFIRMED") blockers.push("METRIC_LIST_UNAVAILABLE");
    // forecastEligible=false не обходится: прогноз вне объёма MS3-01, причина фиксируется как ограничение пакета.
    if (metrics.length > 0 && metrics.every((metric) => !metric.forecastEligible)) blockers.push("FORECAST_NOT_ELIGIBLE");
    result.blockingReasons = blockers;
    result.preflightStatus = blockers.length === 0 ? "PREFLIGHT_PASSED" : "PREFLIGHT_FAILED";
    return result;
  }

  /** Один магазин: lookup (существующая интерпретация ответа) → проверка источника; исключения не прерывают пакет. */
  async function checkOne(shop: BenchmarkShop): Promise<BenchmarkShopResult> {
    const shopNo = normalizeShopNo(shop.shopNo);
    const profile = getActiveSourceProfile();
    const result = emptyResult(shop, String(shop.shopNo), now().toISOString());
    result.datasetId = profile.datasetId;
    if (shopNo === null) return { ...result, lookupStatus: "INVALID_SHOPNO", blockingReasons: ["INVALID_SHOPNO"] };
    const context = createRetryContext(`benchmark-${shopNo}`);
    try {
      await callWithRetry("benchmark-authenticate", "login", context, { attempts, sleep: realSleep, events: { push: () => {} } }, () => throttled.authenticate(), () => null);
      const sourceShopNo = toSourceShopNo(shopNo, profile.shopFieldType);
      if (sourceShopNo === null) return { ...result, lookupStatus: "INVALID_SHOPNO", blockingReasons: ["INVALID_SHOPNO"] };
      const response = await callWithRetry("benchmark-shop", "fetch", context, { attempts, sleep: realSleep, events: { push: () => {} } }, () => throttled.post("/api/v1/chart/data", {
        datasource: { id: profile.datasetId, type: "table" },
        queries: [{ filters: [{ col: profile.shopField, op: "IN", val: [sourceShopNo] }], columns: [profile.shopField], row_limit: 1 }],
        result_format: "json",
        result_type: "full",
      }), (body) => body);
      // Интерпретация lookup — существующая функция Shop Lookup, логика не дублируется.
      const lookupCode = interpretLookupResponse(response, profile, shopNo);
      if (lookupCode === "SHOP_FOUND") return await checkFoundShop(shop, shopNo, profile.datasetId, context);
      if (lookupCode === "UNKNOWN_SHOP") return { ...result, lookupStatus: "UNKNOWN_SHOP", blockingReasons: ["UNKNOWN_SHOP"] };
      return { ...result, lookupStatus: lookupCode, sourceStatus: "SOURCE_UNAVAILABLE", preflightStatus: "PREFLIGHT_FAILED", blockingReasons: ["SOURCE_UNAVAILABLE"] };
    } catch {
      return { ...result, lookupStatus: "SOURCE_UNAVAILABLE", sourceStatus: "SOURCE_UNAVAILABLE", preflightStatus: "PREFLIGHT_FAILED", blockingReasons: ["SOURCE_UNAVAILABLE"] };
    }
  }

  return {
    async run(runOptions = {}): Promise<BenchmarkPreflightReport> {
      const all = includedBenchmarkShops();
      const requested = runOptions.shops;
      const targets: Array<{ raw: string; shop: BenchmarkShop | null }> = requested && requested.length > 0
        ? requested.map((raw) => ({ raw, shop: all.find((entry) => entry.shopNo === normalizeShopNo(raw)) ?? null }))
        : all.map((shop) => ({ raw: shop.shopNo, shop }));
      const results: BenchmarkShopResult[] = [];
      for (const target of targets) {
        if (!target.shop) {
          // Запрошенный магазин отсутствует в реестре или исключён — ошибка конфигурации вызывающего кода.
          results.push({ ...emptyResult(null, String(target.raw), now().toISOString()), blockingReasons: ["BENCHMARK_NOT_REGISTERED"] });
          continue;
        }
        results.push(await checkOne(target.shop));
        await realSleep(pauseMs); // пауза между магазинами: нагрузка на источник ограничена
      }
      const summary: BenchmarkPreflightSummary = {
        checked: results.length,
        found: results.filter((item) => item.lookupStatus === "SHOP_FOUND").length,
        sourceAvailable: results.filter((item) => item.sourceStatus === "SOURCE_OK").length,
        metricsAvailable: results.filter((item) => item.metricStatus === "METRIC_AVAILABLE").length,
        errors: results.filter((item) => item.preflightStatus === "PREFLIGHT_FAILED" || item.blockingReasons.includes("BENCHMARK_NOT_REGISTERED")).length,
        blockingReasons: [...new Set(results.flatMap((item) => item.blockingReasons))].sort(),
      };
      return { generatedAt: now().toISOString(), dryRun: false, results, summary };
    },
  };
}

/** Dry-run: проверяет конфигурацию (реестр + профили источников), к Superset НЕ обращается. */
export function buildDryRunReport(now: () => Date = () => new Date()): BenchmarkPreflightReport {
  const profile = getActiveSourceProfile();
  const results: BenchmarkShopResult[] = includedBenchmarkShops().map((shop) => ({
    ...emptyResult(shop, shop.shopNo, now().toISOString()),
    sourceProfileId: profile.id,
    datasetId: profile.datasetId,
    supportedTimeFields: [...profile.supportedTimeFields],
    blockingReasons: ["DRY_RUN_NO_SOURCE_QUERIES"],
  }));
  return {
    generatedAt: now().toISOString(),
    dryRun: true,
    results,
    summary: { checked: results.length, found: 0, sourceAvailable: 0, metricsAvailable: 0, errors: 0, blockingReasons: ["DRY_RUN_NO_SOURCE_QUERIES"] },
  };
}

/** Сохранение JSON-отчёта по явно указанному оператором пути (файл вне БД; в постоянное хранилище не пишем). */
export function writeBenchmarkReport(report: BenchmarkPreflightReport, outPath: string): void {
  const dir = dirname(outPath);
  if (dir && dir !== "." && dir !== "/") mkdirSync(dir, { recursive: true });
  // Синхронная запись: вызывающий код (CLI) гарантированно завершается после сохранения отчёта.
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}
