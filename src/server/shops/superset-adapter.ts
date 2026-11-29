import { resolve } from "node:path";
import { loadConfig } from "../../config";
import { SupersetClient } from "../../superset";
import { SqlLabClient } from "../../phase1-6/client";
import type { FetchResult, PageResult, PreflightInput, PreflightReport, SourceAdapter } from "./jobs-runner";

const TIME_FIELD = "date_order";
const SHOP_FIELD = "shopno";
const METRICS = ["qty_collected", "restr_orders", "was_collected", "darkkitchen_ordered"];
const PAUSE_MS = 2000;
const MAX_RETRY = 3;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const AUTH_STATUS = new Set([401, 403]);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const simple = (column: string, aggregate: string, label: string) => ({ expressionType: "SIMPLE", column: { column_name: column }, aggregate, label });
export const FAR_FUTURE = "2999-12-31";
export const EPOCH_START = "1970-01-01";

export class SupersetHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(status: number, label: string) {
    super(`SUPERSET_HTTP_${status} (${label})`);
    this.name = "SupersetHttpError";
    this.status = status;
    this.retryable = RETRYABLE_STATUS.has(status);
  }
}

export type TimestampFormat = "iso" | "epoch_ms" | "invalid" | "missing";

/** Формат date_order подтверждён фактическими данными: epoch milliseconds. Секунды не подтверждены и отклоняются. */
export function parseTimestamp(value: unknown): { ms: number | null; format: TimestampFormat } {
  if (value === null || value === undefined || value === "") return { ms: null, format: "missing" };
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return { ms: null, format: "invalid" };
    return value >= 1e12 ? { ms: value, format: "epoch_ms" } : { ms: null, format: "invalid" };
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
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

/** Реальный адаптер: только REST и Chart API; события не содержат сырых ответов, токенов и cookies. */
export function createSupersetAdapter(events: { push: (level: "INFO" | "WARN" | "ERROR" | "SUCCESS", message: string) => void } = { push: () => {} }): SourceAdapter {
  const cfg = loadConfig();
  const meta = new SupersetClient(cfg);
  const lab = new SqlLabClient(cfg);
  let loggedIn = false;
  let retries = 0;

  async function withRetry<T>(label: string, operation: () => Promise<T>): Promise<T> {
    for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
      try { return await operation(); }
      catch (error) {
        const status = (error as SupersetHttpError).status;
        const retryable = error instanceof SupersetHttpError ? RETRYABLE_STATUS.has(status) : true;
        if (error instanceof SupersetHttpError && AUTH_STATUS.has(status)) { events.push("ERROR", `${label}: HTTP ${status} — повтор запрещён`); throw error; }
        if (!retryable || attempt === MAX_RETRY) { events.push("ERROR", `${label}: ${String((error as Error).message).slice(0, 120)} — попытки исчерпаны`); throw error; }
        retries++;
        const backoff = 1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 400);
        events.push("WARN", `${label}: HTTP ${status || "network"} — повтор ${attempt}/${MAX_RETRY}`);
        await sleep(backoff);
      }
    }
    throw new Error("unreachable");
  }

  async function ensureSession(): Promise<void> {
    if (loggedIn) return;
    events.push("INFO", "CONNECTING TO SUPERSET");
    await withRetry("login", async () => { await meta.login(); });
    await sleep(PAUSE_MS);
    await withRetry("sqllab-login", async () => { await lab.login(); });
    await sleep(PAUSE_MS);
    await withRetry("csrf", async () => { await lab.getCsrf(); });
    loggedIn = true;
    events.push("SUCCESS", "LOGIN: SUCCESS");
  }

  /** Проверка статуса обязательна: ошибка HTTP никогда не превращается в пустой успешный результат. */
  async function chartData(label: string, datasetId: number, queries: unknown[]): Promise<Array<Record<string, unknown>>> {
    await sleep(PAUSE_MS);
    return withRetry(label, async () => {
      const response = await lab.post("/api/v1/chart/data", { datasource: { id: datasetId, type: "table" }, queries, result_format: "json", result_type: "full" });
      if (response.status < 200 || response.status >= 300) throw new SupersetHttpError(response.status, label);
      const result = response?.body?.result?.[0];
      if (result?.errors && Array.isArray(result.errors) && result.errors.length > 0) throw new Error(`CHART_API_ERROR (${label})`);
      return (result?.data ?? []) as Array<Record<string, unknown>>;
    });
  }

  async function columnsOf(datasetId: number): Promise<string[]> {
    const detail = await withRetry("dataset-detail", () => meta.get(`/api/v1/dataset/${datasetId}`));
    events.push("SUCCESS", "DATASET METADATA: LOADED");
    return ((detail?.result?.columns ?? []) as Array<{ column_name: string }>).map((column) => column.column_name);
  }

  return {
    async preflight(input): Promise<PreflightReport> {
      await ensureSession();
      const columns = await columnsOf(input.datasetId);
      const missingFields = [SHOP_FIELD, TIME_FIELD, ...METRICS].filter((field) => !columns.includes(field));
      const filters = periodFilters(input);
      const totals = await chartData("preflight-totals", input.datasetId, [{ filters, metrics: [simple(SHOP_FIELD, "COUNT", "rows_total"), simple(TIME_FIELD, "COUNT_DISTINCT", "marks"), simple(TIME_FIELD, "MIN", "first_ts"), simple(TIME_FIELD, "MAX", "last_ts")], row_limit: 5 }]);
      const row = totals[0] ?? {};
      const first = parseTimestamp(row.first_ts);
      const last = parseTimestamp(row.last_ts);
      const warnings = missingFields.map((field) => `поле ${field} отсутствует в датасете`);
      if (first.format === "invalid" || last.format === "invalid") warnings.push("временные метки источника не распознаны (ожидается epoch ms или ISO)");
      return {
        shopNo: input.shopNo, datasetId: input.datasetId,
        sourceAvailable: missingFields.length === 0,
        totalRawRows: Number(row.rows_total ?? 0), uniqueTimestamps: Number(row.marks ?? 0),
        firstTs: first.ms === null ? null : new Date(first.ms).toISOString(),
        lastTs: last.ms === null ? null : new Date(last.ms).toISOString(),
        fieldsAvailable: [SHOP_FIELD, TIME_FIELD, ...METRICS].filter((field) => columns.includes(field)), warnings,
      };
    },

    async fetch(input, options): Promise<FetchResult> {
      await ensureSession();
      retries = 0;
      const filters = periodFilters(input);
      const pages: PageResult[] = [];
      const observations: FetchResult["observations"] = [];
      let foreignRecords = 0;
      let invalidTimestamps = 0;
      let missingTimestamps = 0;
      let droppedDuplicates = 0;
      let paginationComplete = false;
      const seen = new Set<string>();
      for (let page = 1; page <= options.maxPages; page++) {
        const rows = await chartData(`page-${page}`, input.datasetId, [{
          filters,
          metrics: [simple(SHOP_FIELD, "COUNT", "rows_total"), ...METRICS.map((metric) => simple(metric, "SUM", `sum_${metric}`))],
          groupby: [SHOP_FIELD, TIME_FIELD], orderby: [[TIME_FIELD, true]], row_limit: options.pageSize, row_offset: (page - 1) * options.pageSize,
        }]);
        pages.push({ page, rows: rows.length });
        options.onPage({ page, rows: rows.length });
        for (const row of rows) {
          if (String(row[SHOP_FIELD] ?? "") !== input.shopNo && row[SHOP_FIELD] !== Number(input.shopNo)) { foreignRecords++; continue; }
          const parsed = parseTimestamp(row[TIME_FIELD]);
          if (parsed.format === "missing") missingTimestamps++;
          if (parsed.format === "invalid") invalidTimestamps++;
          const metrics = Object.fromEntries(METRICS.map((metric) => { const value = row[`sum_${metric}`]; return [metric, value === null || value === undefined ? null : Number(value)]; }));
          const key = `${parsed.ms}|${row.rows_total}|${JSON.stringify(metrics)}`;
          if (seen.has(key)) { droppedDuplicates++; continue; }
          seen.add(key);
          observations.push({ tsMs: parsed.ms, tsIso: parsed.ms === null ? null : new Date(parsed.ms).toISOString(), rowsTotal: row.rows_total === null || row.rows_total === undefined ? null : Number(row.rows_total), metrics });
        }
        if (rows.length < options.pageSize) { paginationComplete = true; break; }
      }
      const rowsReceived = pages.reduce((total, entry) => total + entry.rows, 0);
      const uniqueTimestamps = new Set(observations.map((observation) => observation.tsMs)).size;
      return { pages, rowsReceived, observations, foreignRecords, retries, paginationComplete, countsConsistent: uniqueTimestamps === observations.length, uniqueTimestamps, droppedDuplicates, invalidTimestamps, missingTimestamps };
    },
  };
}

export const MULTI_SHOP_DB_DEFAULT = resolve(process.env.MULTI_SHOP_DB ?? "data/forecast/forecasting.sqlite");
