import { resolve } from "node:path";
import { loadConfig } from "../../config";
import { SupersetClient } from "../../superset";
import { SqlLabClient } from "../../phase1-6/client";
import { normalizeObservation } from "./jobs-schema";
import type { FetchResult, PageResult, PreflightInput, PreflightReport, RetryEvent, SourceAdapter } from "./jobs-runner";
const TIME_FIELD = "date_order";
const SHOP_FIELD = "shopno";
const METRICS = ["qty_collected", "restr_orders", "was_collected", "darkkitchen_ordered"];
const PAUSE_MS = 2000;
const DEFAULT_MAX_ATTEMPTS = 3;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const AUTH_STATUS = new Set([401, 403]);
export const FAR_FUTURE = "2999-12-31";
export const EPOCH_START = "1970-01-01";
const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const simple = (column: string, aggregate: string, label: string) => ({ expressionType: "SIMPLE", column: { column_name: column }, aggregate, label });
export interface HttpResponse { status: number; body: unknown }
/** Транспорт внедряется для тестов: production-поведение не меняется, если транспорт не передан. */
export interface HttpTransport { post(path: string, body: unknown): Promise<HttpResponse>; get(path: string): Promise<HttpResponse> }
export interface AdapterOptions {
  events?: { push: (level: "INFO" | "WARN" | "ERROR" | "SUCCESS", message: string) => void };
  transport?: HttpTransport;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  pauseMs?: number;
}
export interface RetryCounters { loginRetries: number; metadataRetries: number; fetchRetries: number; totalRetries: number }
/** Счётчики создаются на каждый контекст запуска: экземпляр адаптера не хранит общую статистику. */
export function newRetryCounters(): RetryCounters { return { loginRetries: 0, metadataRetries: 0, fetchRetries: 0, totalRetries: 0 }; }
export class SupersetHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(status: number, label: string) { super(`SUPERSET_HTTP_${status} (${label})`); this.name = "SupersetHttpError"; this.status = status; this.retryable = RETRYABLE_STATUS.has(status); }
}
export class ChartApiError extends Error {
  constructor(label: string) { super(`CHART_API_ERROR (${label})`); this.name = "ChartApiError"; }
}
/** Календарная проверка ISO: невозможные даты (2026-02-31, 2026-13-01) и время (25:00) отклоняются. */
export function isRealIsoDateTime(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hours, minutes, seconds] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return false;
  if (hours === undefined) return true;
  if (Number(hours) > 23 || Number(minutes) > 59) return false;
  return seconds === undefined || Number(seconds) <= 59;
}

/** Формат date_order подтверждён фактическими данными: epoch milliseconds. Секунды не подтверждены и отклоняются. */
export function parseTimestamp(value: unknown): { ms: number | null; format: "iso" | "epoch_ms" | "invalid" | "missing" } {
  if (value === null || value === undefined || value === "") return { ms: null, format: "missing" };
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0 || value < 1e12) return { ms: null, format: "invalid" };
    const date = new Date(value);
    return Number.isNaN(date.getTime()) || Math.abs(value) > 8.64e15 ? { ms: null, format: "invalid" } : { ms: value, format: "epoch_ms" };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!isRealIsoDateTime(trimmed)) return { ms: null, format: "invalid" };
    const ms = Date.parse(trimmed);
    return Number.isNaN(ms) ? { ms: null, format: "invalid" } : { ms, format: "iso" };
  }
  return { ms: null, format: "invalid" };
}

/** Комбинации периода: обе даты, только начало, только конец, без ограничения — ни один предел не игнорируется. */
export function periodFilters(input: PreflightInput): Array<Record<string, unknown>> {
  const filters: Array<Record<string, unknown>> = [{ col: SHOP_FIELD, op: "IN", val: [input.shopNo] }];
  if (input.from && input.to) filters.push({ col: TIME_FIELD, op: "TEMPORAL_RANGE", val: `${input.from} : ${input.to}` });
  else if (input.from) filters.push({ col: TIME_FIELD, op: "TEMPORAL_RANGE", val: `${input.from} : ${FAR_FUTURE}` });
  else if (input.to) filters.push({ col: TIME_FIELD, op: "TEMPORAL_RANGE", val: `${EPOCH_START} : ${input.to}` });
  return filters;
}

function defaultTransport(cfg: ReturnType<typeof loadConfig>): HttpTransport {
  const meta = new SupersetClient(cfg);
  const lab = new SqlLabClient(cfg);
  let ready = false;
  const login = async (): Promise<void> => { if (ready) return; await meta.login(); await lab.login(); await lab.getCsrf(); ready = true; };
  return {
    async get(path) { await login(); try { return { status: 200, body: await meta.get(path) }; } catch (error) { return { status: Number((error as { status?: number }).status ?? 500), body: null }; } },
    async post(path, body) { await login(); const response = await lab.post(path, body); return { status: response.status, body: response.body }; },
  };
}

function chartRows(body: unknown): Array<Record<string, unknown>> {
  const result = (body as { result?: Array<{ data?: Array<Record<string, unknown>>; errors?: unknown[] }> })?.result?.[0];
  if (result?.errors && result.errors.length > 0) throw new ChartApiError("result.errors");
  return result?.data ?? [];
}

export function createSupersetAdapter(options: AdapterOptions = {}): SourceAdapter {
  const cfg = loadConfig();
  const events = options.events ?? { push: () => {} };
  const transport = options.transport ?? defaultTransport(cfg);
  const sleep = options.sleep ?? realSleep;
  const pauseMs = options.pauseMs ?? PAUSE_MS;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

  /** Счётчики принадлежат конкретному вызову (контексту запуска) и не шарятся между заданиями. */
  async function call<T>(label: string, bucket: "login" | "metadata" | "fetch", counters: RetryCounters, runId: string | undefined, onRetry: ((event: RetryEvent) => void) | undefined, request: () => Promise<HttpResponse>, validate: (body: unknown) => T): Promise<T> {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let response: HttpResponse;
      try {
        response = await request();
      } catch (error) {
        if (attempt === maxAttempts) { events.push("ERROR", `${label}: сетевой сбой — попытки исчерпаны (${attempt})`); throw error; }
        counters[`${bucket}Retries` as "loginRetries" | "metadataRetries" | "fetchRetries"]++; counters.totalRetries++;
        onRetry?.({ stage: bucket, attempt });
        events.push("WARN", `runId=${runId ?? "n/a"} ${label}: сетевой сбой — повтор ${attempt}/${maxAttempts}`);
        await sleep(Math.min(1000 * 2 ** (attempt - 1), 8000) + Math.floor(Math.random() * 250));
        continue;
      }
      if (response.status >= 200 && response.status < 300) return validate(response.body);
      const error = new SupersetHttpError(response.status, label);
      if (AUTH_STATUS.has(response.status)) { events.push("ERROR", `${label}: HTTP ${response.status} — повтор запрещён`); throw error; }
      const retryable = RETRYABLE_STATUS.has(response.status);
      if (!retryable || attempt === maxAttempts) { events.push("ERROR", `${label}: HTTP ${response.status} — попытки исчерпаны (${attempt})`); throw error; }
      counters[`${bucket}Retries` as "loginRetries" | "metadataRetries" | "fetchRetries"]++; counters.totalRetries++;
      onRetry?.({ stage: bucket, attempt, status: response.status });
      events.push("WARN", `runId=${runId ?? "n/a"} ${label}: HTTP ${response.status} — повтор ${attempt}/${maxAttempts}`);
      await sleep(Math.min(1000 * 2 ** (attempt - 1), 8000) + Math.floor(Math.random() * 250));
    }
    throw new Error("unreachable");
  }

  return {
    async preflight(input, opts): Promise<PreflightReport> {
      const counters = newRetryCounters();
      const runId = opts?.runId;
      const detail = await call("dataset-detail", "metadata", counters, runId, opts?.onRetry, () => transport.get(`/api/v1/dataset/${input.datasetId}`), (body) => body as { result?: { columns?: Array<{ column_name: string }> } });
      const columns = (detail?.result?.columns ?? []).map((column) => column.column_name);
      const missingFields = [SHOP_FIELD, TIME_FIELD, ...METRICS].filter((field) => !columns.includes(field));
      const totals = await call("preflight-totals", "fetch", counters, runId, opts?.onRetry, () => transport.post("/api/v1/chart/data", {
        datasource: { id: input.datasetId, type: "table" },
        queries: [{ filters: periodFilters(input), metrics: [simple(SHOP_FIELD, "COUNT", "rows_total"), simple(TIME_FIELD, "COUNT_DISTINCT", "marks"), simple(TIME_FIELD, "MIN", "first_ts"), simple(TIME_FIELD, "MAX", "last_ts")], row_limit: 5 }],
        result_format: "json", result_type: "full",
      }), chartRows);
      const row = (totals[0] ?? {}) as Record<string, unknown>;
      const first = parseTimestamp(row.first_ts);
      const last = parseTimestamp(row.last_ts);
      const warnings = missingFields.map((field) => `поле ${field} отсутствует в датасете`);
      if (first.format === "invalid" || last.format === "invalid") warnings.push("временные метки источника не распознаны (ожидается epoch ms или ISO)");
      return {
        shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: missingFields.length === 0,
        totalRawRows: Number(row.rows_total ?? 0), uniqueTimestamps: Number(row.marks ?? 0),
        firstTs: first.ms === null ? null : new Date(first.ms).toISOString(),
        lastTs: last.ms === null ? null : new Date(last.ms).toISOString(),
        fieldsAvailable: [SHOP_FIELD, TIME_FIELD, ...METRICS].filter((field) => columns.includes(field)), warnings,
      };
    },

    async fetch(input, opts): Promise<FetchResult> {
      const counters = newRetryCounters();
      const runId = opts.runId;
      const onRetry = opts.onRetry;
      const pages: PageResult[] = [];
      const observations: FetchResult["observations"] = [];
      let foreignRecords = 0; let invalidTimestamps = 0; let missingTimestamps = 0; let droppedDuplicates = 0; let invalidOrRejectedRows = 0; let paginationComplete = false;
      const seen = new Set<string>();
      for (let page = 1; page <= opts.maxPages; page++) {
        if (opts.isCancelled?.()) break;
        const rows = await call(`page-${page}`, "fetch", counters, runId, onRetry, () => transport.post("/api/v1/chart/data", {
          datasource: { id: input.datasetId, type: "table" },
          queries: [{ filters: periodFilters(input), metrics: [simple(SHOP_FIELD, "COUNT", "rows_total"), ...METRICS.map((metric) => simple(metric, "SUM", `sum_${metric}`))], groupby: [SHOP_FIELD, TIME_FIELD], orderby: [[TIME_FIELD, true]], row_limit: opts.pageSize, row_offset: (page - 1) * opts.pageSize }],
          result_format: "json", result_type: "full",
        }), chartRows);
        pages.push({ page, rows: rows.length });
        opts.onPage({ page, rows: rows.length });
        for (const row of rows) {
          if (String(row[SHOP_FIELD] ?? "") !== input.shopNo && row[SHOP_FIELD] !== Number(input.shopNo)) { foreignRecords++; continue; }
          const parsed = parseTimestamp(row[TIME_FIELD]);
          if (parsed.format === "missing") { missingTimestamps++; invalidOrRejectedRows++; continue; }
          if (parsed.format === "invalid") { invalidTimestamps++; invalidOrRejectedRows++; continue; }
          const metrics = Object.fromEntries(METRICS.map((metric) => { const value = row[`sum_${metric}`]; return [metric, value === null || value === undefined ? null : Number(value)]; }));
          const observation = { tsMs: parsed.ms, tsIso: parsed.ms === null ? null : new Date(parsed.ms).toISOString(), rowsTotal: row.rows_total === null || row.rows_total === undefined ? null : Number(row.rows_total), metrics };
          const key = normalizeObservation(input.shopNo, observation);
          if (seen.has(key)) { droppedDuplicates++; continue; }
          seen.add(key);
          observations.push(observation);
        }
        if (rows.length < opts.pageSize) { paginationComplete = true; break; }
      }
      const uniqueTimestamps = new Set(observations.map((observation) => observation.tsMs)).size;
      return {
        pages, rowsReceived: pages.reduce((total, entry) => total + entry.rows, 0), observations, foreignRecords,
        retries: counters.totalRetries, paginationComplete, countsConsistent: uniqueTimestamps === observations.length, uniqueTimestamps,
        droppedDuplicates, invalidTimestamps, missingTimestamps, invalidOrRejectedRows,
        loginRetries: counters.loginRetries, metadataRetries: counters.metadataRetries, fetchRetries: counters.fetchRetries,
      };
    },
  };
}

export const MULTI_SHOP_DB_DEFAULT = resolve(process.env.MULTI_SHOP_DB ?? "data/forecast/forecasting.sqlite");
