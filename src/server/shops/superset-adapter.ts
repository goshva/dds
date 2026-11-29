import { resolve } from "node:path";
import { loadConfig } from "../../config";
import { SupersetClient } from "../../superset";
import { SqlLabClient } from "../../phase1-6/client";
import type { FetchResult, PageResult, PreflightInput, PreflightReport, SourceAdapter } from "./jobs-runner";

const TIME_FIELD = "date_order";
const METRICS = ["qty_collected", "restr_orders", "was_collected", "darkkitchen_ordered"];
const PAUSE_MS = 2000;
const MAX_RETRY = 3;
const RETRYABLE = /HTTP (429|500|502|503|504)|fetch failed|socket|ECONNRESET|timeout/i;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const simple = (column: string, aggregate: string, label: string) => ({ expressionType: "SIMPLE", column: { column_name: column }, aggregate, label });

/** Реальный адаптер Superset: только REST и Chart API, concurrency 1, пауза >= 2 c, retry только для временных ошибок. */
export function createSupersetAdapter(events: { push: (level: "INFO" | "WARN" | "ERROR" | "SUCCESS", message: string) => void } = { push: () => {} }): SourceAdapter {
  const cfg = loadConfig();
  const meta = new SupersetClient(cfg);
  const lab = new SqlLabClient(cfg);
  let loggedIn = false;

  async function retry<T>(label: string, operation: () => Promise<T>): Promise<T> {
    for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
      try { return await operation(); }
      catch (error) {
        const message = String((error as Error).message ?? error);
        const retryable = RETRYABLE.test(message);
        events.push("WARN", `${label}: ${message}${retryable ? ` — повтор ${attempt}/${MAX_RETRY}` : " — повтор запрещён"}`);
        if (!retryable || attempt === MAX_RETRY) throw error;
        await sleep(1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 400));
      }
    }
    throw new Error("unreachable");
  }

  async function ensureSession(): Promise<void> {
    if (loggedIn) return;
    events.push("INFO", "CONNECTING TO SUPERSET");
    await retry("login", async () => { await meta.login(); });
    await sleep(PAUSE_MS);
    await retry("sqllab-login", async () => { await lab.login(); });
    await sleep(PAUSE_MS);
    await retry("csrf", async () => { await lab.getCsrf(); });
    loggedIn = true;
    events.push("SUCCESS", "LOGIN: SUCCESS");
  }

  async function chartData(label: string, datasetId: number, queries: unknown[]): Promise<Array<Record<string, unknown>>> {
    await sleep(PAUSE_MS);
    const response = await retry(label, () => lab.post("/api/v1/chart/data", { datasource: { id: datasetId, type: "table" }, queries, result_format: "json", result_type: "full" }));
    return (response?.body?.result?.[0]?.data ?? []) as Array<Record<string, unknown>>;
  }

  const filtersFor = (input: PreflightInput): Array<Record<string, unknown>> => {
    const filters: Array<Record<string, unknown>> = [{ col: "shopno", op: "IN", val: [input.shopNo] }];
    if (input.from && input.to) filters.push({ col: TIME_FIELD, op: "TEMPORAL_RANGE", val: `${input.from} : ${input.to}` });
    return filters;
  };

  return {
    async preflight(input): Promise<PreflightReport> {
      await ensureSession();
      const detail = await retry("dataset-detail", () => meta.get(`/api/v1/dataset/${input.datasetId}`));
      events.push("SUCCESS", "DATASET METADATA: LOADED");
      const columns = ((detail?.result?.columns ?? []) as Array<{ column_name: string }>).map((column) => column.column_name);
      const filters = filtersFor(input);
      const totals = await chartData("preflight-totals", input.datasetId, [{ filters, metrics: [simple("shopno", "COUNT", "rows_total"), simple(TIME_FIELD, "COUNT_DISTINCT", "marks"), simple(TIME_FIELD, "MIN", "first_ts"), simple(TIME_FIELD, "MAX", "last_ts")], row_limit: 5 }]);
      const row = totals[0] ?? {};
      const warnings = METRICS.filter((metric) => !columns.includes(metric)).map((metric) => `поле ${metric} отсутствует в датасете`);
      if (!columns.includes("shopno")) warnings.push("поле shopno отсутствует в датасете");
      return {
        shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: columns.includes("shopno"),
        totalRawRows: Number(row.rows_total ?? 0), uniqueTimestamps: Number(row.marks ?? 0),
        firstTs: row.first_ts ? new Date(Number(row.first_ts)).toISOString() : null,
        lastTs: row.last_ts ? new Date(Number(row.last_ts)).toISOString() : null,
        fieldsAvailable: METRICS.filter((metric) => columns.includes(metric)), warnings,
      };
    },

    async fetch(input, options): Promise<FetchResult> {
      await ensureSession();
      const filters = filtersFor(input);
      const pages: PageResult[] = [];
      const observations: FetchResult["observations"] = [];
      let offset = 0;
      let foreignRecords = 0;
      let paginationComplete = false;
      for (let page = 1; page <= options.maxPages; page++) {
        const rows = await chartData(`page-${page}`, input.datasetId, [{
          filters,
          metrics: [simple("shopno", "COUNT", "rows_total"), simple("qty_collected", "SUM", "sum_qty_collected"), simple("restr_orders", "SUM", "sum_restr_orders"), simple("was_collected", "SUM", "sum_was_collected"), simple("darkkitchen_ordered", "SUM", "sum_darkkitchen_ordered")],
          groupby: ["shopno", TIME_FIELD], orderby: [[TIME_FIELD, true]], row_limit: options.pageSize, row_offset: offset,
        }]);
        pages.push({ page, rows: rows.length });
        options.onPage({ page, rows: rows.length });
        for (const row of rows) {
          if (String(row.shopno ?? "") !== input.shopNo && row.shopno !== Number(input.shopNo)) { foreignRecords++; continue; }
          const tsRaw = row[TIME_FIELD];
          const tsMs = tsRaw === null || tsRaw === undefined ? null : Number(tsRaw);
          observations.push({
            tsMs, tsIso: tsMs === null ? null : new Date(tsMs).toISOString(),
            rowsTotal: row.rows_total === null || row.rows_total === undefined ? null : Number(row.rows_total),
            metrics: Object.fromEntries(METRICS.map((metric) => { const value = row[`sum_${metric}`]; return [metric, value === null || value === undefined ? null : Number(value)]; })),
          });
        }
        if (rows.length < options.pageSize) { paginationComplete = true; break; }
        offset += options.pageSize;
      }
      const rowsReceived = pages.reduce((total, entry) => total + entry.rows, 0);
      const uniqueTimestamps = new Set(observations.map((observation) => observation.tsMs)).size;
      return { pages, rowsReceived, observations, foreignRecords, retries: 0, paginationComplete, countsConsistent: uniqueTimestamps === observations.length, uniqueTimestamps };
    },
  };
}

export const MULTI_SHOP_DB_DEFAULT = resolve(process.env.MULTI_SHOP_DB ?? "data/forecast/forecasting.sqlite");
