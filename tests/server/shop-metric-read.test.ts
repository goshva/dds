import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JobsStore } from "../../src/server/shops/jobs-store";
import { createMultiShopApi } from "../../src/server/shops/index";
import { getMetricProfile } from "../../src/server/shops/metric-profile";
import { getActiveSourceProfile } from "../../src/server/shops/source-profile";
import { freezeSnapshot, type JobConfigSnapshot } from "../../src/server/shops/job-snapshot";
import type { MetricObservation } from "../../src/server/shops/metric-observations";
import type { FetchResult, SourceAdapter } from "../../src/server/shops/jobs-runner";
import type { ShopLookupService } from "../../src/server/shops/shop-lookup";

const dirs: string[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "ms2read-"));
  dirs.push(dir);
  return join(dir, "jobs.sqlite");
}
afterAll(() => { for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* busy */ } } });

const PROFILE = getActiveSourceProfile();
const METRIC = getMetricProfile("qty_orders_delivered")!;
const FROM = "2026-11-23";
const TO = "2026-11-30";
const DATES = ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29"];
const VALUES = [1635, 1614, 1485, 1713, 1529, 1461, 1623];
const TERMINAL = ["SUCCESS", "PARTIAL", "NO_DATA", "FAILED", "CANCELLED", "INTERRUPTED"];

function observations(dates: string[] = DATES, values: Array<number | null> = VALUES): MetricObservation[] {
  return dates.map((date, index) => ({
    date,
    tsMs: Date.parse(`${date}T00:00:00Z`),
    metricProfileId: "qty_orders_delivered",
    value: values[index] ?? null,
    unit: "orders",
    semanticsStatus: "PROVISIONAL",
    dateSource: "chart_epoch_utc_midnight",
  }));
}

function fakeSnapshot(metricProfileIds: string[]): JobConfigSnapshot {
  return {
    shopNo: "7745", sourceProfileId: "darkstore-3035", sourceProfileVersion: "v1",
    metricProfileIds, metricProfileVersions: Object.fromEntries(metricProfileIds.map((id) => [id, "v1"])),
    datasetId: 3035, metricName: metricProfileIds[0] ?? "", timeField: "date_supply", timeGrain: "day",
    timezone: "Europe/Moscow", timezoneStatus: "ASSUMED", from: FROM, to: TO,
    queryParams: { rowLimit: 50, pageSize: 50 }, configVersion: "test-1", idempotencyKey: `k-${metricProfileIds.join("-")}`,
  } as JobConfigSnapshot;
}

function savedMetricJob(store: JobsStore, id: string, shopNo: string, status: "SUCCESS" | "FAILED" | "PARTIAL" = "SUCCESS", rows: MetricObservation[] = observations(), finishedAt = new Date().toISOString(), snapshot?: JobConfigSnapshot | null): void {
  const used = snapshot === undefined ? freezeSnapshot({ shopNo, from: FROM, to: TO, timeField: "date_supply", timeGrain: "day", idempotencyKey: `k-${id}` }, PROFILE, [METRIC], { pageSize: 50, rowLimit: 50 }) : snapshot;
  store.createJob({ id, shopNo, datasetId: 3035, requestedFrom: FROM, requestedTo: TO, pageSize: 50, snapshot: used, idempotencyKey: `k-${id}`, jobKind: "saved_metric" });
  store.saveMetricObservations(id, shopNo, rows);
  store.updateJob(id, { status, finishedAt });
}

function legacyJob(store: JobsStore, id: string, shopNo: string): void {
  store.createJob({ id, shopNo, datasetId: 3035, requestedFrom: FROM, requestedTo: TO, pageSize: 50, jobKind: "legacy_columns" });
  store.updateJob(id, { status: "SUCCESS", finishedAt: new Date().toISOString() });
}

describe("MS2-STAGE-1 — job selection rules", () => {
  test("SEL-01 no jobs for the shop", () => {
    const store = new JobsStore(tempDb());
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" })).toEqual({ ok: false, code: "JOB_NOT_FOUND" });
    store.close();
  });

  test("SEL-02 only legacy_columns jobs", () => {
    const store = new JobsStore(tempDb());
    legacyJob(store, "legacy-1", "7745");
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" })).toEqual({ ok: false, code: "JOB_NOT_FOUND" });
    store.close();
  });

  test("SEL-03 FAILED saved_metric is not a source", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-failed", "7745", "FAILED");
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" })).toEqual({ ok: false, code: "JOB_NOT_FOUND" });
    store.close();
  });

  test("SEL-04 PARTIAL saved_metric is not a source", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-partial", "7745", "PARTIAL");
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" })).toEqual({ ok: false, code: "JOB_NOT_FOUND" });
    store.close();
  });

  test("SEL-05 successful Saved Metric job is a source", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745");
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.series.runId).toBe("job-ok");
    expect(result.series.jobStatus).toBe("SUCCESS");
    expect(result.series.jobKind).toBe("saved_metric");
    store.close();
  });

  test("SEL-06 latest successful run wins across multiple runs", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-old", "7745", "SUCCESS", observations(DATES, [1, 2, 3, 4, 5, 6, 7]), "2026-12-01T10:00:00.000Z");
    savedMetricJob(store, "job-new", "7745", "SUCCESS", observations(DATES, [11, 12, 13, 14, 15, 16, 17]), "2026-12-01T11:00:00.000Z");
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.series.runId).toBe("job-new");
    expect(result.series.observations[0]?.value).toBe(11);
    store.close();
  });

  test("SEL-07 a newer unsuccessful run does not shadow the successful one", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745", "SUCCESS", observations(), "2026-12-01T10:00:00.000Z");
    savedMetricJob(store, "job-failed", "7745", "FAILED", observations(DATES, [99, 99, 99, 99, 99, 99, 99]), "2026-12-01T12:00:00.000Z");
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.series.runId).toBe("job-ok");
    expect(result.series.observations[0]?.value).toBe(1635);
    store.close();
  });

  test("SEL-08 job without a valid snapshot is skipped", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-nosnap", "7745", "SUCCESS", observations(), new Date().toISOString(), null);
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" })).toEqual({ ok: false, code: "JOB_NOT_FOUND" });
    savedMetricJob(store, "job-valid", "7745", "SUCCESS", observations(), new Date().toISOString());
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok && result.series.runId).toBe("job-valid");
    store.close();
  });

  test("SEL-09 snapshot without the requested metric is skipped", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-other", "7745", "SUCCESS", observations(), "2026-12-01T10:00:00.000Z", fakeSnapshot(["not_registered"]));
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" })).toEqual({ ok: false, code: "JOB_NOT_FOUND" });
    store.close();
  });

  test("SEL-10 metricProfileId filter and unknown metric", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745");
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "unknown_metric" })).toEqual({ ok: false, code: "METRIC_PROFILE_NOT_FOUND" });
    expect(store.readShopMetricSeries({ shopNo: "12", metricProfileId: "qty_orders_delivered" })).toEqual({ ok: false, code: "INVALID_SHOPNO" });
    store.close();
  });
});

describe("MS2-STAGE-1 — observations contract", () => {
  test("OBS-01 rows, ordering, provenance and contract fields", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745", "SUCCESS", observations(), "2026-12-01T12:34:56.000Z");
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const series = result.series;
    expect(series.observations.map((row) => [row.date, row.value])).toEqual(DATES.map((date, index) => [date, VALUES[index]]));
    expect(series.observationsCount).toBe(7);
    expect(series.firstDate).toBe("2026-11-23");
    expect(series.lastDate).toBe("2026-11-29");
    expect(series.jobFinishedAt).toBe("2026-12-01T12:34:56.000Z");
    expect(series.datasetId).toBe(3035);
    expect(series.metricName).toBe("qty_orders_delivered");
    expect(series.unit).toBe("orders");
    expect(series.canonicalOperation).toBe("NONE");
    expect(series.forecastEligible).toBe(false);
    expect(series.semanticsStatus).toBe("PROVISIONAL");
    expect(series.timeField).toBe("date_supply");
    expect(series.timeGrain).toBe("day");
    expect(series.timezone).toBe("Europe/Moscow");
    expect(series.timezoneStatus).toBe("ASSUMED");
    expect(series.configVersion?.startsWith("ms2b2-")).toBe(true);
    store.close();
  });

  test("OBS-02 date window is half-open and gaps are reported, not filled", () => {
    const store = new JobsStore(tempDb());
    const sparse = observations(["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-27", "2026-11-28", "2026-11-29"], [1, 2, 3, 4, 5, 6]);
    savedMetricJob(store, "job-ok", "7745", "SUCCESS", sparse);
    const windowed = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", from: "2026-11-25", to: "2026-11-28" });
    expect(windowed.ok).toBe(true);
    if (!windowed.ok) return;
    expect(windowed.series.observations.map((row) => row.date)).toEqual(["2026-11-25", "2026-11-27"]);
    expect(windowed.series.gaps).toEqual(["2026-11-26"]);
    const full = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(full.ok && full.series.gaps).toEqual(["2026-11-26"]);
    store.close();
  });

  test("OBS-03 NULL, source_ts_ms and date_source are preserved", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745", "SUCCESS", observations(DATES, [1635, null, 1485, 1713, 1529, 1461, 1623]));
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.series.observations[1]?.value).toBeNull();
    expect(result.series.observations[0]?.sourceTsMs).toBe(Date.parse("2026-11-23T00:00:00Z"));
    expect(result.series.observations.every((row) => row.dateSource === "chart_epoch_utc_midnight")).toBe(true);
    store.close();
  });

  test("OBS-04 values are not re-aggregated", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745");
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.series.observations.map((row) => row.value)).toEqual(VALUES);
    expect(result.series.observations.map((row) => row.value).reduce<number>((sum, value) => sum + (value ?? 0), 0)).toBe(VALUES.reduce((sum, value) => sum + value, 0));
    store.close();
  });

  test("OBS-05 NO_DATA when the window has no rows", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745");
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", from: "2026-12-01", to: "2026-12-08" })).toEqual({ ok: false, code: "NO_DATA" });
    store.close();
  });

  test("OBS-06 limit keeps ascending order", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745");
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", limit: 3 });
    expect(result.ok && result.series.observations.map((row) => row.date)).toEqual(["2026-11-23", "2026-11-24", "2026-11-25"]);
    store.close();
  });
});

describe("MS2-STAGE-1 — job-scoped read and isolation", () => {
  test("ISO-01 readJobMetricObservations requires runId and shopNo", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-7745", "7745");
    savedMetricJob(store, "job-9107", "9107", "SUCCESS", observations(DATES, [101, 102, 103, 104, 105, 106, 107]));
    expect(store.readJobMetricObservations({ runId: "", shopNo: "7745", metricProfileIds: ["qty_orders_delivered"] })).toEqual({ ok: false, code: "INVALID_RUN_ID" });
    expect(store.readJobMetricObservations({ runId: "job-7745", shopNo: "12", metricProfileIds: ["qty_orders_delivered"] })).toEqual({ ok: false, code: "INVALID_SHOPNO" });
    expect(store.readJobMetricObservations({ runId: "job-7745", shopNo: "7745", metricProfileIds: ["unknown"] })).toEqual({ ok: false, code: "METRIC_PROFILE_NOT_FOUND" });
    const ok = store.readJobMetricObservations({ runId: "job-7745", shopNo: "7745", metricProfileIds: ["qty_orders_delivered"] });
    expect(ok.ok && ok.data.observationsCount).toBe(7);
    store.close();
  });

  test("ISO-02 wrong runId or wrong shopNo cannot read foreign observations", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-7745", "7745");
    expect(store.readJobMetricObservations({ runId: "job-7745", shopNo: "9107", metricProfileIds: ["qty_orders_delivered"] })).toEqual({ ok: false, code: "JOB_NOT_FOUND" });
    expect(store.readJobMetricObservations({ runId: "job-unknown", shopNo: "7745", metricProfileIds: ["qty_orders_delivered"] })).toEqual({ ok: false, code: "JOB_NOT_FOUND" });
    store.close();
  });

  test("ISO-03 two shops never mix", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-7745", "7745", "SUCCESS", observations(DATES, [1, 2, 3, 4, 5, 6, 7]));
    savedMetricJob(store, "job-9107", "9107", "SUCCESS", observations(DATES, [101, 102, 103, 104, 105, 106, 107]));
    const first = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    const second = store.readShopMetricSeries({ shopNo: "9107", metricProfileId: "qty_orders_delivered" });
    expect(first.ok && first.series.runId).toBe("job-7745");
    expect(second.ok && second.series.runId).toBe("job-9107");
    expect(first.ok && first.series.observations[0]?.value).toBe(1);
    expect(second.ok && second.series.observations[0]?.value).toBe(101);
    store.close();
  });

  test("ISO-04 quality checks are attached to the selected run", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745");
    store.saveQuality("job-ok", [{ name: "counts_match", status: "PASS", expected: 7, actual: 7 }]);
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok && result.series.quality.map((check) => [check.name, check.status])).toEqual([["counts_match", "PASS"]]);
    store.close();
  });
});

function integrationAdapter(rows: MetricObservation[]): SourceAdapter {
  return {
    async preflight() { return { shopNo: "7745", datasetId: 3035, sourceAvailable: true, totalRawRows: rows.length, uniqueTimestamps: rows.length, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] }; },
    async fetch(): Promise<FetchResult> {
      return { pages: [{ page: 1, rows: rows.length }], rowsReceived: rows.length, observations: [], metricObservations: rows, foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: rows.length, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0, outOfPeriodTimestamps: 0 };
    },
  };
}

const stubLookup: ShopLookupService = { async lookup(shopNo: string) { return { code: "SHOP_FOUND", shopNo, datasetId: 3035 }; } };

async function waitTerminal(store: JobsStore, id: string, timeoutMs = 5000): Promise<string> {
  const started = Date.now();
  for (;;) {
    const status = store.getJob(id)?.status ?? "UNKNOWN";
    if (TERMINAL.includes(status) || Date.now() - started > timeoutMs) return status;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("MS2-STAGE-1 — integration: API handler, Runner and SQLite", () => {
  test("INT-01 job created through the HTTP handler is run and readable from the same physical database", async () => {
    const dbPath = tempDb();
    const { routes, store } = createMultiShopApi({ dbPath, adapter: integrationAdapter(observations()), lookup: stubLookup, pageSize: 50, maxPages: 2 });
    const created = await routes.request("/api/multi-shop/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ shopNo: "7745", metricProfileIds: ["qty_orders_delivered"], from: FROM, to: TO, idempotencyKey: "integration-1" }),
    });
    expect(created.status).toBe(201);
    const payload = (await created.json()) as { data: { id: string; jobKind: string } };
    expect(payload.data.jobKind).toBe("saved_metric");

    const status = await waitTerminal(store, payload.data.id);
    expect(status).toBe("SUCCESS");

    const results = await routes.request(`/api/multi-shop/jobs/${payload.data.id}/results`);
    expect(results.status).toBe(200);

    const viaApiStore = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(viaApiStore.ok).toBe(true);
    if (!viaApiStore.ok) return;
    expect(viaApiStore.series.runId).toBe(payload.data.id);
    expect(viaApiStore.series.observationsCount).toBe(7);
    store.close();

    const reopened = new JobsStore(dbPath);
    const viaReopened = reopened.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(viaReopened.ok).toBe(true);
    if (!viaReopened.ok) return;
    expect(viaReopened.series.runId).toBe(payload.data.id);
    expect(viaReopened.series.observations.map((row) => row.value)).toEqual(VALUES);
    reopened.close();
  });
});
