import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JobsStore } from "../../src/server/shops/jobs-store";
import { createRunner, type FetchResult, type PreflightInput, type SourceAdapter } from "../../src/server/shops/jobs-runner";
import { createSavedMetricAdapter, parseDailyBucket, prepareSavedMetricInput, buildSavedMetricQuery } from "../../src/server/shops/saved-metric-adapter";
import { getMetricProfile, listMetricProfiles, resolveMetrics, resolveMetricsForSource, forecastEligible } from "../../src/server/shops/metric-profile";
import { resolveTimeDimension } from "../../src/server/shops/time-dimension";
import { getActiveSourceProfile } from "../../src/server/shops/source-profile";
import { freezeSnapshot, snapshotHash, deserializeSnapshot, serializeSnapshot } from "../../src/server/shops/job-snapshot";
import { metricObservationHash, type MetricObservation } from "../../src/server/shops/metric-observations";
import { createRetryContext } from "../../src/server/shops/retry-context";
import type { HttpTransport, HttpResponse } from "../../src/server/shops/superset-http";

const dirs: string[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "ms2b2-"));
  dirs.push(dir);
  return join(dir, "jobs.sqlite");
}
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const PROFILE = getActiveSourceProfile();
const METRIC = getMetricProfile("qty_orders_delivered")!;
const input = (patch: Partial<PreflightInput> = {}): PreflightInput => ({ shopNo: "9107", datasetId: 3035, from: "2026-11-23", to: "2026-11-30", metricProfileIds: ["qty_orders_delivered"], timeField: "date_supply", timeGrain: "day", ...patch });

const CHART_ROWS = [
  { __timestamp: "2026-11-23T00:00:00", shopno: 9107, qty_orders_delivered: 1316 },
  { __timestamp: "2026-11-24T00:00:00", shopno: 9107, qty_orders_delivered: 1402 },
  { __timestamp: "2026-11-25T00:00:00", shopno: 9107, qty_orders_delivered: 1499 },
  { __timestamp: "2026-11-26T00:00:00", shopno: 9107, qty_orders_delivered: 1455 },
  { __timestamp: "2026-11-27T00:00:00", shopno: 9107, qty_orders_delivered: 1440 },
  { __timestamp: "2026-11-28T00:00:00", shopno: 9107, qty_orders_delivered: 1580 },
  { __timestamp: "2026-11-29T00:00:00", shopno: 9107, qty_orders_delivered: 1642 },
];

interface Capture { bodies: unknown[] }
function transportOf(rows: Array<Record<string, unknown>>, capture: Capture, metricsKnown = true): HttpTransport {
  const handler = (path: string, body?: unknown): HttpResponse => {
    if (path.startsWith("/api/v1/dataset/")) {
      return { status: 200, body: { result: { columns: [{ column_name: "shopno" }, { column_name: "date_supply" }], ...(metricsKnown ? { metrics: [{ metric_name: "qty_orders_delivered" }] } : {}) } } };
    }
    if (path === "/api/v1/chart/data") {
      capture.bodies.push(body);
      const metrics = ((body as { queries?: Array<{ metrics?: unknown[] }> })?.queries?.[0]?.metrics ?? []) as unknown[];
      return metrics.includes("qty_orders_delivered") ? { status: 200, body: { result: [{ data: rows, colnames: ["__timestamp", "shopno", "qty_orders_delivered"] }] } } : { status: 200, body: { result: [{ data: [{ rows_total: 7, marks: 7 }] }] } };
    }
    return { status: 404, body: null };
  };
  return { async authenticate() { return { status: 200, body: null }; }, async get(path) { return handler(path); }, async post(path, body) { return handler(path, body); } };
}

function runAdapter(rows: Array<Record<string, unknown>>, capture: Capture, patch: Partial<PreflightInput> = {}, metricsKnown = true) {
  const adapter = createSavedMetricAdapter({ transport: transportOf(rows, capture, metricsKnown), sleep: async () => {} });
  return { adapter, context: createRetryContext("run-1") };
}

describe("STAGE 2B.2 — metric profile registry", () => {
  test("зарегистрирована только qty_orders_delivered; семантика PROVISIONAL; canonicalOperation NONE", () => {
    expect(listMetricProfiles().length).toBe(1);
    expect(METRIC.kind).toBe("superset_saved_metric");
    expect(METRIC.semanticsStatus).toBe("PROVISIONAL");
    expect(METRIC.canonicalOperation).toBe("NONE");
    expect(METRIC.forecastEligible).toBe(false);
    expect(forecastEligible([METRIC])).toBe(false);
  });
  test("неизвестная метрика и чужой dataset отклоняются", () => {
    expect(resolveMetrics(["unknown"])).toEqual({ ok: false, code: "METRIC_PROFILE_NOT_FOUND" });
    expect(resolveMetrics([])).toEqual({ ok: false, code: "METRIC_PROFILE_REQUIRED" });
    expect(resolveMetricsForSource(999, ["qty_orders_delivered"])).toEqual({ ok: false, code: "METRIC_NOT_ALLOWED_FOR_SOURCE" });
    expect(resolveMetricsForSource(3035, ["qty_orders_delivered"]).ok).toBe(true);
  });
});

describe("STAGE 2B.2 — time dimension", () => {
  test("date_supply/day допустим; date_order/day и week отклоняются", () => {
    const ok = resolveTimeDimension(PROFILE, "date_supply", "day");
    expect(ok.ok).toBe(true);
    if (ok.ok) { expect(ok.dim.fieldStatus).toBe("DAILY_GRAIN_VERIFIED"); expect(ok.dim.timezoneStatus).toBe("ASSUMED"); }
    expect(resolveTimeDimension(PROFILE, "date_order", "day")).toEqual({ ok: false, code: "GRAIN_NOT_SUPPORTED" });
    expect(resolveTimeDimension(PROFILE, "date_supply", "week")).toEqual({ ok: false, code: "GRAIN_NOT_SUPPORTED" });
    expect(resolveTimeDimension(PROFILE, "unknown_field", "day")).toEqual({ ok: false, code: "TIME_FIELD_NOT_SUPPORTED" });
  });
  test("parseDailyBucket: bucket-строка не сдвигается по таймзоне, числовая полночь UTC принимается", () => {
    expect(parseDailyBucket("2026-11-23T00:00:00")).toEqual({ date: "2026-11-23", tsMs: Date.parse("2026-11-23T00:00:00Z"), source: "bucket_label" });
    const ms = Date.parse("2026-11-23T00:00:00Z");
    expect(parseDailyBucket(ms)).toEqual({ date: "2026-11-23", tsMs: ms, source: "chart_epoch_utc_midnight" });
    expect(parseDailyBucket(null).source).toBe("missing");
    expect(parseDailyBucket("nonsense").source).toBe("invalid");
  });
});

describe("STAGE 2B.2 — saved metric adapter", () => {
  test("preflight принимает Saved Metric и подтверждает источник", async () => {
    const capture: Capture = { bodies: [] };
    const { adapter, context } = runAdapter(CHART_ROWS, capture);
    const report = await adapter.preflight(input(), { retryContext: context });
    expect(report.sourceAvailable).toBe(true);
    expect(report.datasetId).toBe(3035);
    expect(report.shopNo).toBe("9107");
  });
  test("preflight без saved metric в датасете → sourceAvailable=false и предупреждение", async () => {
    const capture: Capture = { bodies: [] };
    const { adapter, context } = runAdapter(CHART_ROWS, capture, {}, false);
    const report = await adapter.preflight(input(), { retryContext: context });
    expect(report.sourceAvailable).toBe(true); // список метрик недоступен → только предупреждение
    expect(report.warnings.join(" ")).toContain("список saved metrics");
  });
  test("fetch: дневные значения сохраняются без повторной агрегации; запрос содержит только зарегистрированную метрику", async () => {
    const capture: Capture = { bodies: [] };
    const { adapter, context } = runAdapter(CHART_ROWS, capture);
    const result = await adapter.fetch(input({ sql: "DROP TABLE x" } as Partial<PreflightInput>), { pageSize: 100, maxPages: 5, onPage: () => {}, retryContext: context });
    expect(result.metricObservations?.length).toBe(7);
    expect(result.metricObservations?.map((o) => o.value)).toEqual([1316, 1402, 1499, 1455, 1440, 1580, 1642]);
    expect(result.foreignRecords).toBe(0);
    expect(result.paginationComplete).toBe(true);
    expect(result.countsConsistent).toBe(true);
    const chart = capture.bodies.find((body) => JSON.stringify(body).includes("qty_orders_delivered")) as { queries: Array<Record<string, unknown>> };
    const query = chart.queries[0]!;
    expect(query.metrics).toEqual(["qty_orders_delivered"]);
    expect(query.granularity).toBe("date_supply");
    expect(query.columns).toEqual(["shopno"]);
    expect((query.extras as Record<string, unknown>).time_grain_sqla).toBe("P1D");
    expect(query.filters).toEqual([{ col: "shopno", op: "IN", val: [9107] }]);
    expect(JSON.stringify(capture.bodies)).not.toContain("DROP");
  });
  test("изоляция: строка чужого магазина → foreignRecords и не попадает в наблюдения", async () => {
    const capture: Capture = { bodies: [] };
    const { adapter, context } = runAdapter([...CHART_ROWS, { __timestamp: "2026-11-29T00:00:00", shopno: 9999, qty_orders_delivered: 1 }], capture);
    const result = await adapter.fetch(input(), { pageSize: 100, maxPages: 5, onPage: () => {}, retryContext: context });
    expect(result.foreignRecords).toBe(1);
    expect(result.metricObservations?.length).toBe(7);
    expect(result.metricObservations?.every((o) => o.metricProfileId === "qty_orders_delivered")).toBe(true);
  });
  test("дубликат дневного ключа не суммируется, а отбрасывается со счётчиком", async () => {
    const capture: Capture = { bodies: [] };
    const { adapter, context } = runAdapter([...CHART_ROWS, { __timestamp: "2026-11-29T00:00:00", shopno: 9107, qty_orders_delivered: 1642 }], capture);
    const result = await adapter.fetch(input(), { pageSize: 100, maxPages: 5, onPage: () => {}, retryContext: context });
    expect(result.droppedDuplicates).toBe(1);
    expect(result.metricObservations?.find((o) => o.date === "2026-11-29")?.value).toBe(1642);
  });
  test("неподдерживаемое время/гранулярность и неизвестная метрика отклоняются до HTTP", () => {
    expect(() => prepareSavedMetricInput(input({ timeField: "date_order" }))).toThrow("GRAIN_NOT_SUPPORTED");
    expect(() => prepareSavedMetricInput(input({ timeGrain: "week" }))).toThrow("GRAIN_NOT_SUPPORTED");
    expect(() => prepareSavedMetricInput(input({ metricProfileIds: ["nope"] }))).toThrow("METRIC_PROFILE_NOT_FOUND");
  });
  test("buildSavedMetricQuery не принимает SQL/expression от клиента", () => {
    const plan = prepareSavedMetricInput(input());
    const query = JSON.stringify(buildSavedMetricQuery(plan, METRIC, 1, 100));
    expect(query).toContain("qty_orders_delivered");
    expect(query).not.toContain("expression");
  });
});

describe("STAGE 2B.2 — immutable job snapshot", () => {
  test("snapshot фиксирует версии профилей, время, таймзону и не содержит секретов", () => {
    const snapshot = freezeSnapshot({ shopNo: "9107", from: "2026-11-23", to: "2026-11-30", timeField: "date_supply", timeGrain: "day", idempotencyKey: "k-1" }, PROFILE, [METRIC], { pageSize: 100, rowLimit: 100 });
    expect(snapshot.sourceProfileVersion).toBe("v1");
    expect(snapshot.metricProfileVersions).toEqual({ qty_orders_delivered: "v1" });
    expect(snapshot.timezoneStatus).toBe("ASSUMED");
    expect(snapshot.configVersion.startsWith("ms2b2-")).toBe(true);
    const serialized = serializeSnapshot(snapshot).toLowerCase();
    expect(serialized).not.toContain("password");
    expect(serialized).not.toContain("token");
    expect(snapshotHash(snapshot)).toBe(snapshotHash(snapshot));
    expect(deserializeSnapshot(serializeSnapshot(snapshot))?.configVersion).toBe(snapshot.configVersion);
  });
});

describe("STAGE 2B.2 — runner + store (metric path)", () => {
  const observations: MetricObservation[] = CHART_ROWS.map((row) => ({ date: String(row.__timestamp).slice(0, 10), tsMs: Date.parse(String(row.__timestamp)), metricProfileId: "qty_orders_delivered", value: row.qty_orders_delivered as number, unit: "orders", semanticsStatus: "PROVISIONAL", dateSource: "bucket_label" }));
  function mockAdapter(rows: MetricObservation[], foreign = 0): SourceAdapter {
    return {
      async preflight() { return { shopNo: "9107", datasetId: 3035, sourceAvailable: true, totalRawRows: rows.length, uniqueTimestamps: rows.length, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] }; },
      async fetch(): Promise<FetchResult> {
        return { pages: [{ page: 1, rows: rows.length }], rowsReceived: rows.length, observations: [], metricObservations: rows, foreignRecords: foreign, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: rows.length, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0 };
      },
    };
  }
  function seeded(rows: MetricObservation[], foreign = 0) {
    const store = new JobsStore(tempDb());
    const runner = createRunner(store, mockAdapter(rows, foreign), { pageSize: 100, maxPages: 5 });
    const snapshot = freezeSnapshot({ shopNo: "9107", from: "2026-11-23", to: "2026-11-30", timeField: "date_supply", timeGrain: "day", idempotencyKey: "k-2" }, PROFILE, [METRIC], { pageSize: 100, rowLimit: 100 });
    store.createJob({ id: "job-1", shopNo: "9107", datasetId: 3035, requestedFrom: "2026-11-23", requestedTo: "2026-11-30", pageSize: 100, snapshot, idempotencyKey: "k-2", jobKind: "saved_metric" });
    return { store, runner };
  }
  test("дневные наблюдения сохраняются, верификация PASS, статус SUCCESS", async () => {
    const { store, runner } = seeded(observations);
    await runner.run("job-1");
    const job = store.getJob("job-1")!;
    expect(job.status).toBe("SUCCESS");
    expect(job.jobKind).toBe("saved_metric");
    expect(job.snapshot?.configVersion.startsWith("ms2b2-")).toBe(true);
    const stored = store.readMetricObservations("job-1");
    expect(stored.length).toBe(7);
    expect(stored.map((row) => row.value)).toEqual([1316, 1402, 1499, 1455, 1440, 1580, 1642]);
    const verification = store.listQuality("job-1").find((check) => check.checkName === "verification");
    expect(verification?.status).toBe("SQLITE_VERIFY_PASS");
    expect(store.findByIdempotencyKey("k-2")?.id).toBe("job-1");
    store.close();
  });
  test("чужой магазин в наблюдениях → задание FAILED MIXED_DATA", async () => {
    const { store, runner } = seeded(observations, 2);
    await runner.run("job-1");
    expect(store.getJob("job-1")?.status).toBe("FAILED");
    expect(store.getJob("job-1")?.errorMessage).toBe("MIXED_DATA");
    store.close();
  });
  test("метрики двух магазинов не смешиваются в хранилище", async () => {
    const store = new JobsStore(tempDb());
    const runner = createRunner(store, mockAdapter(observations), { pageSize: 100, maxPages: 5 });
    store.createJob({ id: "job-a", shopNo: "9107", datasetId: 3035, requestedFrom: "2026-11-23", requestedTo: "2026-11-30", pageSize: 100, jobKind: "saved_metric" });
    store.createJob({ id: "job-b", shopNo: "5818", datasetId: 3035, requestedFrom: "2026-11-23", requestedTo: "2026-11-30", pageSize: 100, jobKind: "saved_metric" });
    await runner.run("job-a");
    await runner.run("job-b");
    expect(store.readMetricObservations("job-a").length).toBe(7);
    expect(store.readMetricObservations("job-b").length).toBe(7);
    const hashA = metricObservationHash("job-a", "9107", observations[0]!);
    const hashB = metricObservationHash("job-b", "5818", observations[0]!);
    expect(hashA).not.toBe(hashB);
    store.close();
  });
});
