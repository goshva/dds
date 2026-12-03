/**
 * MS3-01: пакетная read-only проверка эталонных магазинов (benchmark preflight).
 * Переиспользует существующие Shop Lookup и SourceAdapter.preflight;
 * НЕ создаёт extraction jobs, НЕ пишет в SQLite/постоянное хранилище,
 * НЕ обходит forecastEligible и не подменяет неизвестный dataset профилем 3035.
 */
import { createRetryContext } from "./retry-context";
import { getActiveSourceProfile, getProfileByDatasetId, listSourceProfiles, type SourceProfile } from "./source-profile";
import { listMetricProfiles, type MetricProfile } from "./metric-profile";
import { resolveTimeDimension } from "./time-dimension";
import { normalizeShopNo } from "./shop-identity";
import type { ShopLookupService } from "./shop-lookup";
import type { SourceAdapter } from "./jobs-runner";
import { BENCHMARK_STORES, enabledBenchmarkStores, type BenchmarkStore } from "./benchmark-registry";

export type LookupStatus = "SHOP_FOUND" | "UNKNOWN_SHOP" | "INVALID_SHOPNO" | "SOURCE_UNAVAILABLE";
export type SourceStatus = "SOURCE_OK" | "SOURCE_UNAVAILABLE" | "SOURCE_PROFILE_UNSUPPORTED" | "NOT_CHECKED";
export type FieldStatus = "AVAILABLE" | "MISSING" | "NOT_CHECKED";
export type MetricStatus = "METRIC_AVAILABLE" | "METRIC_UNAVAILABLE" | "METRIC_NOT_CHECKED";
export type PreflightStatus = "PREFLIGHT_PASSED" | "PREFLIGHT_FAILED" | "PREFLIGHT_ERROR" | "NOT_CHECKED";

export interface BenchmarkPreflightResult {
  shopNo: string;
  benchmarkId: string | null;
  lookupStatus: LookupStatus | "NOT_RUN";
  sourceStatus: SourceStatus;
  sourceProfileId: string | null;
  datasetId: number | null;
  shopFieldStatus: FieldStatus;
  timeFieldStatus: FieldStatus;
  metricStatus: MetricStatus;
  availableMetricProfileIds: string[];
  supportedTimeFields: string[];
  preflightStatus: PreflightStatus;
  blockingReasons: string[];
  checkedAt: string;
}

export interface BenchmarkPreflightReport {
  scope: "all" | "single";
  dryRun: boolean;
  totals: { checked: number; found: number; sourceAvailable: number; metricsAvailable: number; errors: number };
  blockingReasons: string[];
  results: BenchmarkPreflightResult[];
}

export interface BenchmarkPreflightService {
  run(input?: { shopNo?: string; dryRun?: boolean }): Promise<BenchmarkPreflightReport>;
}

export interface BenchmarkPreflightDeps {
  lookup: ShopLookupService;
  adapter: SourceAdapter;
  /** Активный профиль источника; по умолчанию — существующий getActiveSourceProfile(). */
  activeProfile?: SourceProfile;
  profiles?: readonly SourceProfile[];
  metrics?: readonly MetricProfile[];
  /** Инъекция времени для детерминированных тестов. */
  now?: () => Date;
}

/**
 * Статическая часть проверки без обращений к источнику: profile registry,
 * metric registry, временные поля. Используется и в dry-run.
 */
export function evaluateRegistryStatic(
  shopNo: string,
  benchmarkId: string | null,
  activeProfile: SourceProfile,
  profiles: readonly SourceProfile[],
  metrics: readonly MetricProfile[],
  now: () => Date,
): BenchmarkPreflightResult {
  const datasetId = activeProfile.datasetId;
  const registered = getProfileByDatasetId(datasetId) !== null && profiles.some((profile) => profile.datasetId === datasetId);
  const blockingReasons: string[] = [];

  const supportedTimeFields: string[] = [];
  let timeFieldStatus: FieldStatus = "NOT_CHECKED";
  if (registered) {
    for (const field of activeProfile.supportedTimeFields) {
      for (const grain of activeProfile.supportedGrains) {
        if (resolveTimeDimension(activeProfile, field, grain).ok) {
          if (!supportedTimeFields.includes(field)) supportedTimeFields.push(field);
        }
      }
    }
    timeFieldStatus = supportedTimeFields.length > 0 ? "AVAILABLE" : "MISSING";
    if (supportedTimeFields.length === 0) blockingReasons.push("TIME_FIELD_UNSUPPORTED");
  }

  const availableMetricProfileIds = registered
    ? metrics.filter((metric) => metric.datasetId === datasetId && activeProfile.metricProfileIds.includes(metric.metricProfileId) && metric.allowedTimeFields.some((field) => supportedTimeFields.includes(field))).map((metric) => metric.metricProfileId)
    : [];
  const metricStatus: MetricStatus = registered ? (availableMetricProfileIds.length > 0 ? "METRIC_AVAILABLE" : "METRIC_UNAVAILABLE") : "METRIC_NOT_CHECKED";
  if (registered && availableMetricProfileIds.length === 0) blockingReasons.push("METRIC_UNAVAILABLE");
  if (!registered) blockingReasons.push("SOURCE_PROFILE_UNSUPPORTED");

  return {
    shopNo,
    benchmarkId,
    lookupStatus: "NOT_RUN",
    sourceStatus: registered ? "SOURCE_OK" : "SOURCE_PROFILE_UNSUPPORTED",
    sourceProfileId: registered ? activeProfile.id : null,
    datasetId,
    shopFieldStatus: "NOT_CHECKED",
    timeFieldStatus,
    metricStatus,
    availableMetricProfileIds,
    supportedTimeFields,
    preflightStatus: "NOT_CHECKED",
    blockingReasons,
    checkedAt: now().toISOString(),
  };
}

/**
 * Проверка одного магазина: lookup → registry → preflight.
 * Ошибки отдельных шагов фиксируются в blockingReasons, исключение наружу не выпускается.
 */
async function checkStore(
  store: { shopNo: string; benchmarkId: string | null },
  deps: Required<Pick<BenchmarkPreflightDeps, "lookup" | "adapter" | "activeProfile" | "profiles" | "metrics" | "now">>,
): Promise<BenchmarkPreflightResult> {
  const result = evaluateRegistryStatic(store.shopNo, store.benchmarkId, deps.activeProfile, deps.profiles, deps.metrics, deps.now);
  try {
    const lookup = await deps.lookup.lookup(store.shopNo);
    result.lookupStatus = lookup.code;
    result.datasetId = lookup.datasetId;
    if (lookup.code === "INVALID_SHOPNO") {
      result.blockingReasons.push("INVALID_SHOPNO");
      return result;
    }
    if (lookup.code === "UNKNOWN_SHOP") {
      result.sourceStatus = "NOT_CHECKED";
      result.blockingReasons.push("UNKNOWN_SHOP");
      return result;
    }
    if (lookup.code === "SOURCE_UNAVAILABLE") {
      result.sourceStatus = "SOURCE_UNAVAILABLE";
      result.blockingReasons.push("SOURCE_UNAVAILABLE");
      return result;
    }
    // SHOP_FOUND: dataset берётся из lookup-ответа. Неизвестный dataset НЕ получает fallback на 3035.
    const profile = getProfileByDatasetId(lookup.datasetId);
    if (!profile) {
      result.sourceStatus = "SOURCE_PROFILE_UNSUPPORTED";
      result.sourceProfileId = null;
      result.sourceStatus = "SOURCE_PROFILE_UNSUPPORTED";
      result.blockingReasons.push("SOURCE_PROFILE_UNSUPPORTED");
      return result;
    }
    result.sourceStatus = "SOURCE_OK";
    result.sourceProfileId = profile.id;

    // Preflight через существующий адаптер (saved metric путь — по зарегистрированным метрикам профиля).
    const metricIds = result.availableMetricProfileIds.length > 0 ? result.availableMetricProfileIds : profile.metricProfileIds;
    const report = await deps.adapter.preflight(
      { shopNo: store.shopNo, datasetId: lookup.datasetId, from: null, to: null, sourceProfileId: profile.id, metricProfileIds: metricIds },
      { retryContext: createRetryContext(`benchmark-${store.shopNo}`) },
    );
    result.shopFieldStatus = report.fieldsAvailable.includes(profile.shopField) ? "AVAILABLE" : "MISSING";
    if (report.fieldsAvailable.length > 0) {
      const timeOk = result.supportedTimeFields.some((field) => report.fieldsAvailable.includes(field));
      result.timeFieldStatus = timeOk ? "AVAILABLE" : "MISSING";
      if (!timeOk) result.blockingReasons.push("TIME_FIELD_UNSUPPORTED");
    }
    if (result.shopFieldStatus === "MISSING") result.blockingReasons.push("SHOP_FIELD_MISSING");
    if (report.sourceAvailable) {
      result.preflightStatus = "PREFLIGHT_PASSED";
      result.metricStatus = result.availableMetricProfileIds.length > 0 ? "METRIC_AVAILABLE" : "METRIC_UNAVAILABLE";
    } else {
      result.preflightStatus = "PREFLIGHT_FAILED";
      result.metricStatus = "METRIC_UNAVAILABLE";
      result.blockingReasons.push("PREFLIGHT_FAILED");
    }
  } catch (error) {
    result.preflightStatus = "PREFLIGHT_ERROR";
    result.blockingReasons.push(`PREFLIGHT_ERROR: ${String((error as Error).message ?? error).slice(0, 120)}`);
  }
  return result;
}

export function createBenchmarkPreflightService(deps: BenchmarkPreflightDeps): BenchmarkPreflightService {
  const activeProfile = deps.activeProfile ?? getActiveSourceProfile();
  const profiles = deps.profiles ?? listSourceProfiles();
  const metrics = deps.metrics ?? listMetricProfiles();
  const now = deps.now ?? (() => new Date());
  const resolved = { lookup: deps.lookup, adapter: deps.adapter, activeProfile, profiles, metrics, now };

  return {
    async run(input = {}): Promise<BenchmarkPreflightReport> {
      const stores: Array<{ shopNo: string; benchmarkId: string | null }> = input.shopNo !== undefined
        ? (() => {
            const shopNo = normalizeShopNo(input.shopNo);
            const known = BENCHMARK_STORES.find((entry: BenchmarkStore) => shopNo !== null && entry.shopNo === shopNo);
            return [{ shopNo: String(input.shopNo).trim(), benchmarkId: known?.benchmarkId ?? null }];
          })()
        : enabledBenchmarkStores().map((entry) => ({ shopNo: entry.shopNo, benchmarkId: entry.benchmarkId }));

      const results: BenchmarkPreflightResult[] = [];
      // Последовательный обход: без параллельных запросов к Superset; ошибка одного магазина не прерывает остальные.
      for (const store of stores) {
        if (input.dryRun) {
          results.push(evaluateRegistryStatic(store.shopNo, store.benchmarkId, activeProfile, profiles, metrics, now));
          continue;
        }
        results.push(await checkStore(store, resolved));
      }

      const blocking = [...new Set(results.flatMap((entry) => entry.blockingReasons))];
      return {
        scope: input.shopNo !== undefined ? "single" : "all",
        dryRun: input.dryRun === true,
        totals: {
          checked: results.length,
          found: results.filter((entry) => entry.lookupStatus === "SHOP_FOUND").length,
          sourceAvailable: results.filter((entry) => entry.sourceStatus === "SOURCE_OK").length,
          metricsAvailable: results.filter((entry) => entry.metricStatus === "METRIC_AVAILABLE").length,
          errors: results.filter((entry) => entry.preflightStatus === "PREFLIGHT_ERROR" || entry.lookupStatus === "SOURCE_UNAVAILABLE" || entry.sourceStatus === "SOURCE_UNAVAILABLE").length,
        },
        blockingReasons: blocking,
        results,
      };
    },
  };
}
