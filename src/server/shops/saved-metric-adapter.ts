import { ChartApiError, callWithRetry, defaultTransport, type HttpTransport } from "./superset-http";
import { matchesShopNo, normalizeShopNo, toSourceShopNo, type ShopNo } from "./shop-identity";
import { resolveMetricsForSource, type MetricProfile, type TimeGrain } from "./metric-profile";
import { resolveTimeDimension, type TimeDimension } from "./time-dimension";
import { getProfileByDatasetId, type SourceProfile } from "./source-profile";
import type { FetchResult, PageResult, PreflightInput, PreflightReport, SourceAdapter } from "./jobs-runner";
import type { RetryContext } from "./retry-context";
import type { MetricObservation } from "./metric-observations";
import type { AdapterOptions } from "./superset-adapter";

const DEFAULT_MAX_ATTEMPTS = 3;
const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const GRAIN_TO_SQLA: Record<TimeGrain, string> = { day: "P1D", week: "P1W", month: "P1M" };
const simple = (column: string, aggregate: string, label: string) => ({ expressionType: "SIMPLE", column: { column_name: column }, aggregate, label });

/** Ошибки входных данных Saved Metric: стабильный machine code, это не сетевая ошибка Superset. */
export class SavedMetricInputError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "SavedMetricInputError";
    this.code = code;
  }
}

export interface SavedMetricPlan {
  profile: SourceProfile;
  shopNo: ShopNo;
  sourceShopNo: number | string;
  metrics: MetricProfile[];
  dimension: TimeDimension;
  from: string | null;
  to: string | null;
}

/** Порядок: profile → metric registry → time dimension. HTTP здесь не вызывается. */
export function prepareSavedMetricInput(input: PreflightInput): SavedMetricPlan {
  const profile = getProfileByDatasetId(input.datasetId);
  if (!profile) throw new SavedMetricInputError("SOURCE_PROFILE_NOT_FOUND");
  const shopNo = normalizeShopNo(input.shopNo);
  if (shopNo === null) throw new SavedMetricInputError("INVALID_SHOPNO");
  const sourceShopNo = toSourceShopNo(shopNo, profile.shopFieldType);
  if (sourceShopNo === null) throw new SavedMetricInputError("INVALID_SHOPNO_FOR_PROFILE");
  const resolved = resolveMetricsForSource(profile.datasetId, input.metricProfileIds ?? []);
  if (!resolved.ok) throw new SavedMetricInputError(resolved.code);
  const timeField = input.timeField ?? profile.dailyTimeField;
  const timeGrain = (input.timeGrain ?? "day") as TimeGrain;
  const dimension = resolveTimeDimension(profile, timeField, timeGrain);
  if (!dimension.ok) throw new SavedMetricInputError(dimension.code);
  return { profile, shopNo, sourceShopNo, metrics: resolved.metrics, dimension: dimension.dim, from: input.from, to: input.to };
}

/** Числовая метка не интерпретируется: таймзона не подтверждена (D-3), обработка останавливается. */
export class SavedMetricTimestampError extends Error {
  readonly code = "AMBIGUOUS_TIMESTAMP";
  constructor() { super("AMBIGUOUS_TIMESTAMP"); this.name = "SavedMetricTimestampError"; }
}

/** Дневная метка: строка bucket-даты используется как есть; числовая метка неоднозначна. */
export function parseDailyBucket(value: unknown): { date: string | null; tsMs: number | null; source: "bucket_label" | "epoch_ms_ambiguous" | "invalid" | "missing" } {
  if (value === null || value === undefined || value === "") return { date: null, tsMs: null, source: "missing" };
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 1e12) return { date: null, tsMs: null, source: "invalid" };
    return { date: null, tsMs: value, source: "epoch_ms_ambiguous" };
  }
  const text = String(value).trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(text);
  if (!match) return { date: null, tsMs: null, source: "invalid" };
  const ms = Date.parse(text);
  return { date: match[1]!, tsMs: Number.isNaN(ms) ? null : ms, source: "bucket_label" };
}

function chartRows(body: unknown): Array<Record<string, unknown>> {
  const result = (body as { result?: Array<{ data?: Array<Record<string, unknown>>; errors?: unknown[] }> })?.result?.[0];
  if (result?.errors && result.errors.length > 0) throw new ChartApiError("result.errors");
  return result?.data ?? [];
}

function shopFilters(plan: SavedMetricPlan): Array<Record<string, unknown>> {
  return [{ col: plan.profile.shopField, op: "IN", val: [plan.sourceShopNo] }];
}

/** Запрос Saved Metric: metric — сохранённое имя, shopno и в фильтре, и в группировке (изоляция). */
export function buildSavedMetricQuery(plan: SavedMetricPlan, metric: MetricProfile, page: number, pageSize: number): Record<string, unknown> {
  return {
    datasource: { id: plan.profile.datasetId, type: "table" },
    queries: [{
      ...(plan.from && plan.to ? { time_range: `${plan.from} : ${plan.to}` } : {}),
      granularity: plan.dimension.field,
      filters: shopFilters(plan),
      extras: { time_grain_sqla: GRAIN_TO_SQLA[plan.dimension.grain], having: "", where: "" },
      columns: [plan.profile.shopField],
      metrics: [metric.metricName],
      row_limit: pageSize,
      row_offset: (page - 1) * pageSize,
      is_timeseries: true,
    }],
    result_format: "json",
    result_type: "full",
  };
}

/** Адаптер Saved Metrics: отдельный путь, колоночный адаптер не изменяется. */
export function createSavedMetricAdapter(options: AdapterOptions = {}): SourceAdapter {
  const events = options.events ?? { push: () => {} };
  const transport: HttpTransport = options.transport ?? defaultTransport();
  const sleep = options.sleep ?? realSleep;
  const attempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const retryOptions = { attempts, sleep, events };

  async function ensureAuthenticated(context: RetryContext): Promise<void> {
    if (context.authenticated) return;
    await callWithRetry("authenticate", "login", context, retryOptions, () => transport.authenticate(), () => null);
    context.authenticated = true;
  }

  return {
    async preflight(input, opts): Promise<PreflightReport> {
      const context = opts?.retryContext;
      if (!context) throw new Error("RETRY_CONTEXT_REQUIRED");
      const plan = prepareSavedMetricInput(input);
      await ensureAuthenticated(context);
      const detail = await callWithRetry("dataset-detail", "metadata", context, retryOptions, () => transport.get(`/api/v1/dataset/${plan.profile.datasetId}`), (body) => body as { result?: { columns?: Array<{ column_name?: string }>; metrics?: Array<{ metric_name?: string; name?: string }> } });
      const columns = (detail?.result?.columns ?? []).map((column) => String(column.column_name ?? ""));
      const metricsKnown = Array.isArray(detail?.result?.metrics);
      const savedMetrics = (detail?.result?.metrics ?? []).map((metric) => String(metric.metric_name ?? metric.name ?? ""));
      const missingFields = [plan.profile.shopField, plan.dimension.field].filter((field) => !columns.includes(field));
      const missingMetrics = metricsKnown ? plan.metrics.filter((metric) => !savedMetrics.includes(metric.metricName)) : [];
      const totals = await callWithRetry("preflight-totals", "fetch", context, retryOptions, () => transport.post("/api/v1/chart/data", {
        datasource: { id: plan.profile.datasetId, type: "table" },
        queries: [{
          ...(plan.from && plan.to ? { time_range: `${plan.from} : ${plan.to}` } : {}),
          filters: shopFilters(plan),
          metrics: [simple(plan.profile.shopField, "COUNT", "rows_total"), simple(plan.dimension.field, "COUNT_DISTINCT", "marks")],
          row_limit: 5,
        }],
        result_format: "json", result_type: "full",
      }), chartRows);
      const row = (totals[0] ?? {}) as Record<string, unknown>;
      const warnings = [
        ...missingFields.map((field) => `поле ${field} отсутствует в датасете`),
        ...missingMetrics.map((metric) => `saved metric ${metric.metricName} не найдена в датасете`),
        ...(metricsKnown ? [] : ["список saved metrics датасета недоступен: проверка метрики выполнена только по запросу"]),
      ];
      if (plan.dimension.timezoneStatus !== "CONFIRMED") warnings.push(`таймзона ${plan.dimension.timezone} не подтверждена (${plan.dimension.timezoneStatus}); календарные границы не сдвигаются`);
      return {
        shopNo: plan.shopNo, datasetId: plan.profile.datasetId,
        sourceAvailable: missingFields.length === 0 && missingMetrics.length === 0,
        totalRawRows: Number(row.rows_total ?? 0), uniqueTimestamps: Number(row.marks ?? 0),
        firstTs: null, lastTs: null,
        fieldsAvailable: [plan.profile.shopField, plan.dimension.field, ...plan.metrics.map((metric) => metric.metricName)].filter((field) => columns.includes(field) || savedMetrics.includes(field)),
        warnings,
      };
    },

    async fetch(input, opts): Promise<FetchResult> {
      const context = opts.retryContext;
      if (!context) throw new Error("RETRY_CONTEXT_REQUIRED");
      const plan = prepareSavedMetricInput(input);
      await ensureAuthenticated(context);
      const pages: PageResult[] = [];
      const metricObservations: MetricObservation[] = [];
      let foreignRecords = 0; let invalidTimestamps = 0; let missingTimestamps = 0; let droppedDuplicates = 0; let invalidOrRejectedRows = 0; let paginationComplete = false;
      const seen = new Set<string>();
      for (let page = 1; page <= opts.maxPages; page++) {
        if (opts.isCancelled?.()) break;
        const rows = await callWithRetry(`page-${page}`, "fetch", context, retryOptions, () => transport.post("/api/v1/chart/data", buildSavedMetricQuery(plan, plan.metrics[0]!, page, opts.pageSize)), chartRows);
        pages.push({ page, rows: rows.length });
        opts.onPage({ page, rows: rows.length });
        for (const row of rows) {
          if (!matchesShopNo(row[plan.profile.shopField], plan.shopNo, plan.profile.shopFieldType)) { foreignRecords++; continue; }
          const bucket = parseDailyBucket(row.__timestamp);
          if (bucket.source === "epoch_ms_ambiguous") throw new SavedMetricTimestampError();
          if (bucket.source === "missing") { missingTimestamps++; invalidOrRejectedRows++; continue; }
          if (bucket.source === "invalid") { invalidTimestamps++; invalidOrRejectedRows++; continue; }
          for (const metric of plan.metrics) {
            const raw = row[metric.metricName];
            const value = raw === null || raw === undefined ? null : Number(raw);
            if (value !== null && !Number.isFinite(value)) { invalidOrRejectedRows++; continue; }
            const key = `${metric.metricProfileId}|${bucket.date}`;
            if (seen.has(key)) { droppedDuplicates++; continue; }
            seen.add(key);
            metricObservations.push({ date: bucket.date!, tsMs: bucket.tsMs, metricProfileId: metric.metricProfileId, value, unit: metric.unit, semanticsStatus: metric.semanticsStatus, dateSource: "bucket_label" });
          }
        }
        if (rows.length < opts.pageSize) { paginationComplete = true; break; }
      }
      const uniqueDates = new Set(metricObservations.map((observation) => `${observation.metricProfileId}|${observation.date}`)).size;
      return {
        pages, rowsReceived: pages.reduce((total, entry) => total + entry.rows, 0), observations: [], metricObservations,
        foreignRecords, retries: context.counters.totalRetries, paginationComplete, countsConsistent: uniqueDates === metricObservations.length,
        uniqueTimestamps: uniqueDates, droppedDuplicates, invalidTimestamps, missingTimestamps, invalidOrRejectedRows,
        loginRetries: context.counters.loginRetries, metadataRetries: context.counters.metadataRetries, fetchRetries: context.counters.fetchRetries,
      };
    },
  };
}
