import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JobsStore } from "../../src/server/shops/jobs-store";
import { readShopMetricSeries } from "../../src/server/shops/shop-metric-read";
import { encodeCursor } from "../../src/server/shops/shop-metric-cursor";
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

describe("MS2-STAGE-2A - read contract hardening", () => {
  test("HARD-A1 more than 50 newer invalid-snapshot jobs do not hide an older valid run", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-valid", "7745", "SUCCESS", observations(), "2026-12-01T00:00:00.000Z");
    for (let index = 0; index < 60; index++) {
      savedMetricJob(store, `job-bad-snapshot-${index}`, "7745", "SUCCESS", observations(), `2026-12-01T01:${String(index).padStart(2, "0")}:00.000Z`, fakeSnapshot(["not_registered"]));
    }
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok && result.series.runId).toBe("job-valid");
    expect(result.ok && result.series.observationsCount).toBe(7);
    store.close();
  });

  test("HARD-A2 more than 50 newer jobs without the required metric do not hide an older valid run", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-valid", "7745", "SUCCESS", observations(), "2026-12-01T00:00:00.000Z");
    for (let index = 0; index < 60; index++) {
      savedMetricJob(store, `job-other-metric-${index}`, "7745", "SUCCESS", observations(), `2026-12-01T02:${String(index).padStart(2, "0")}:00.000Z`, fakeSnapshot(["other_metric"]));
    }
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok && result.series.runId).toBe("job-valid");
    store.close();
  });

  test("HARD-A3 identical timestamps are resolved deterministically", () => {
    const store = new JobsStore(tempDb());
    const stamp = "2026-12-01T10:00:00.000Z";
    savedMetricJob(store, "job-first", "7745", "SUCCESS", observations(DATES, [1, 2, 3, 4, 5, 6, 7]), stamp);
    savedMetricJob(store, "job-second", "7745", "SUCCESS", observations(DATES, [11, 12, 13, 14, 15, 16, 17]), stamp);
    const first = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    const second = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(first.ok && first.series.runId).toBe(second.ok && second.series.runId);
    expect(first.ok && first.series.runId).toBe("job-second");
    store.close();
  });

  test("HARD-A4 a newer unsuccessful run does not change the selected run", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745", "SUCCESS", observations(), "2026-12-01T10:00:00.000Z");
    savedMetricJob(store, "job-failed", "7745", "FAILED", observations(DATES, [9, 9, 9, 9, 9, 9, 9]), "2026-12-01T23:00:00.000Z");
    savedMetricJob(store, "job-partial", "7745", "PARTIAL", observations(DATES, [8, 8, 8, 8, 8, 8, 8]), "2026-12-01T23:30:00.000Z");
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok && result.series.runId).toBe("job-ok");
    store.close();
  });

  test("HARD-A5 empty history returns JOB_NOT_FOUND", () => {
    const store = new JobsStore(tempDb());
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" })).toEqual({ ok: false, code: "JOB_NOT_FOUND" });
    store.close();
  });

  test("HARD-B1 full history without limit has no false gaps", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745");
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok && result.series.observationsCount).toBe(7);
    expect(result.ok && result.series.truncated).toBe(false);
    expect(result.ok && result.series.nextFrom).toBeNull();
    expect(result.ok && result.series.gaps).toEqual([]);
    store.close();
  });

  test("HARD-B2 exactly limit rows is not truncated", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745");
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", limit: 7 });
    expect(result.ok && result.series.observationsCount).toBe(7);
    expect(result.ok && result.series.truncated).toBe(false);
    expect(result.ok && result.series.nextFrom).toBeNull();
    store.close();
  });

  test("HARD-B3 limit+1 rows: truncated with nextFrom and no false gaps after the page", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745");
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", limit: 6 });
    expect(result.ok && result.series.observationsCount).toBe(6);
    expect(result.ok && result.series.truncated).toBe(true);
    expect(result.ok && result.series.nextFrom).toBe("2026-11-29");
    expect(result.ok && result.series.gaps).toEqual([]);
    store.close();
  });

  test("HARD-B4 pages do not duplicate or lose dates", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745");
    const first = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", limit: 3 });
    const second = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", from: first.ok ? first.series.nextFrom : null, limit: 3 });
    const third = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", from: second.ok ? second.series.nextFrom : null, limit: 3 });
    const dates = [
      ...(first.ok ? first.series.observations : []),
      ...(second.ok ? second.series.observations : []),
      ...(third.ok ? third.series.observations : []),
    ].map((row) => row.date);
    expect(dates).toEqual(DATES);
    expect(new Set(dates).size).toBe(dates.length);
    expect(third.ok && third.series.truncated).toBe(false);
    store.close();
  });

  test("HARD-B5 real gap on a full read is not turned into false gaps by a page", () => {
    const store = new JobsStore(tempDb());
    const sparse = observations(["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-27", "2026-11-28", "2026-11-29"], [1, 2, 3, 4, 5, 6]);
    savedMetricJob(store, "job-ok", "7745", "SUCCESS", sparse);
    const full = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(full.ok && full.series.gaps).toEqual(["2026-11-26"]);
    const page = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", limit: 3 });
    expect(page.ok && page.series.observations.map((row) => row.date)).toEqual(["2026-11-23", "2026-11-24", "2026-11-25"]);
    expect(page.ok && page.series.gaps).toEqual([]);
    store.close();
  });

  test("HARD-B6 boundaries and empty window", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745");
    const boundary = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", from: "2026-11-23", to: "2026-11-24" });
    expect(boundary.ok && boundary.series.observations.map((row) => row.date)).toEqual(["2026-11-23"]);
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", from: "2026-12-01", to: "2026-12-08" })).toEqual({ ok: false, code: "NO_DATA" });
    store.close();
  });
});

describe("MS2-STAGE-2A - reviewer findings", () => {
  test("HARD-C1 runId pin prevents cross-page run switching", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "run-a", "7745", "SUCCESS", observations(DATES, [1, 2, 3, 4, 5, 6, 7]), "2026-12-01T10:00:00.000Z");
    const page1 = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", limit: 3 });
    expect(page1.ok && page1.series.runId).toBe("run-a");
    const nextFrom = page1.ok ? page1.series.nextFrom : null;
    savedMetricJob(store, "run-b", "7745", "SUCCESS", observations(DATES, [101, 102, 103, 104, 105, 106, 107]), "2026-12-01T12:00:00.000Z");
    const pinned = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", runId: page1.ok ? page1.series.runId : null, from: nextFrom, limit: 3 });
    expect(pinned.ok && pinned.series.runId).toBe("run-a");
    expect(pinned.ok && pinned.series.observations.map((row) => row.value)).toEqual([4, 5, 6]);
    store.close();
  });

  test("HARD-C2 without pinning a newer run is selected (hazard documented)", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "run-a", "7745", "SUCCESS", observations(DATES, [1, 2, 3, 4, 5, 6, 7]), "2026-12-01T10:00:00.000Z");
    const page1 = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", limit: 3 });
    const nextFrom = page1.ok ? page1.series.nextFrom : null;
    savedMetricJob(store, "run-b", "7745", "SUCCESS", observations(DATES, [101, 102, 103, 104, 105, 106, 107]), "2026-12-01T12:00:00.000Z");
    const unpinned = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", from: nextFrom, limit: 3 });
    expect(unpinned.ok && unpinned.series.runId).toBe("run-b");
    store.close();
  });

  test("HARD-C3 leading gaps are not declared on the first page (Stage 2C)", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-ok", "7745", "SUCCESS", observations(["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29"], [1, 2, 3, 4, 5]));
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", from: "2026-11-23", to: "2026-11-30" });
    expect(result.ok && result.series.truncated).toBe(false);
    expect(result.ok && result.series.gaps).toEqual([]);
    store.close();
  });

  test("HARD-C4 incomplete snapshot is skipped, not thrown", () => {
    const store = new JobsStore(tempDb());
    const partial = { configVersion: "ms2b2-partial" } as unknown as JobConfigSnapshot;
    savedMetricJob(store, "job-partial-snapshot", "7745", "SUCCESS", observations(), "2026-12-01T10:00:00.000Z", partial);
    savedMetricJob(store, "job-valid", "7745", "SUCCESS", observations(), "2026-12-01T00:00:00.000Z");
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok && result.series.runId).toBe("job-valid");
    store.close();
  });

  test("HARD-C5 pinned runId that belongs to another shop is rejected", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "run-9107", "9107", "SUCCESS", observations(DATES, [101, 102, 103, 104, 105, 106, 107]));
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", runId: "run-9107" })).toEqual({ ok: false, code: "JOB_NOT_FOUND" });
    store.close();
  });
});

describe("MS2-STAGE-2A - round 2 findings", () => {
  test("HARD-D1 long window reports all gaps (no silent truncation)", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "job-long", "7745", "SUCCESS", observations(["2000-01-01"], [1]));
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", from: "2000-01-01", to: "2020-01-01" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.series.truncated).toBe(false);
    expect(result.series.gaps.length).toBe(7304);
    expect(result.series.gaps[0]).toBe("2000-01-02");
    expect(result.series.gaps[result.series.gaps.length - 1]).toBe("2019-12-31");
    store.close();
  });

  test("HARD-D2 sparse snapshot yields null datasetId without crashing", () => {
    const store = new JobsStore(tempDb());
    const sparse = { configVersion: "ms2b2-sparse", metricProfileIds: ["qty_orders_delivered"] } as unknown as JobConfigSnapshot;
    savedMetricJob(store, "job-sparse", "7745", "SUCCESS", observations(), new Date().toISOString(), sparse);
    const result = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.series.datasetId).toBeNull();
    expect(result.series.timezone).toBeNull();
    expect(result.series.timezoneStatus).toBe("NOT_CONFIRMED");
    expect(result.series.observationsCount).toBe(7);
    store.close();
  });
});

describe("MS2-STAGE-2C - cursor and snapshot consistency", () => {
  test("S2C-1 cursor continuation keeps one run and does not duplicate dates", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "run-a", "7745", "SUCCESS", observations(DATES, [1, 2, 3, 4, 5, 6, 7]), "2026-12-01T10:00:00.000Z");
    const page1 = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", limit: 3 });
    expect(page1.ok && page1.series.runId).toBe("run-a");
    expect(page1.ok && page1.series.truncated).toBe(true);
    const cursor1 = page1.ok ? page1.series.nextCursor : null;
    expect(cursor1).not.toBeNull();
    savedMetricJob(store, "run-b", "7745", "SUCCESS", observations(DATES, [101, 102, 103, 104, 105, 106, 107]), "2026-12-01T12:00:00.000Z");
    const page2 = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor: cursor1, limit: 3 });
    expect(page2.ok && page2.series.runId).toBe("run-a");
    expect(page2.ok && page2.series.observations.map((row) => row.value)).toEqual([4, 5, 6]);
    const page3 = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor: page2.ok ? page2.series.nextCursor : null, limit: 3 });
    expect(page3.ok && page3.series.observations.map((row) => row.value)).toEqual([7]);
    expect(page3.ok && page3.series.truncated).toBe(false);
    expect(page3.ok && page3.series.nextCursor).toBeNull();
    const all = [
      ...(page1.ok ? page1.series.observations : []),
      ...(page2.ok ? page2.series.observations : []),
      ...(page3.ok ? page3.series.observations : []),
    ].map((row) => row.date);
    expect(all).toEqual(DATES);
    expect(new Set(all).size).toBe(all.length);
    store.close();
  });

  test("S2C-2 cross-page gap is detected via cursor", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "run-a", "7745", "SUCCESS", observations(["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-28", "2026-11-29"], [1, 2, 3, 4, 5]));
    const page1 = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", limit: 3 });
    expect(page1.ok && page1.series.gaps).toEqual([]);
    const page2 = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor: page1.ok ? page1.series.nextCursor : null, limit: 3 });
    expect(page2.ok && page2.series.observations.map((row) => row.date)).toEqual(["2026-11-28", "2026-11-29"]);
    expect(page2.ok && page2.series.gaps).toEqual(["2026-11-26", "2026-11-27"]);
    store.close();
  });

  test("S2C-3 totalObservations does not depend on the page limit", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "run-a", "7745");
    const page = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", limit: 2 });
    expect(page.ok && page.series.pageObservationsCount).toBe(2);
    expect(page.ok && page.series.totalObservations).toBe(7);
    expect(page.ok && page.series.observationsCount).toBe(2);
    store.close();
  });

  test("S2C-4 cursor mismatches are rejected", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "run-7745", "7745");
    savedMetricJob(store, "run-9107", "9107", "SUCCESS", observations(DATES, [101, 102, 103, 104, 105, 106, 107]));
    const page = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", limit: 3 });
    const cursor = page.ok ? page.series.nextCursor! : "";
    expect(store.readShopMetricSeries({ shopNo: "9107", metricProfileId: "qty_orders_delivered", cursor })).toEqual({ ok: false, code: "CURSOR_MISMATCH" });
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor: "not-a-cursor" })).toEqual({ ok: false, code: "INVALID_CURSOR" });
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor, to: "2026-12-05" })).toEqual({ ok: false, code: "CURSOR_MISMATCH" });
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor, runId: "run-9107" })).toEqual({ ok: false, code: "CURSOR_MISMATCH" });
    store.close();
  });

  test("S2C-5 concurrent status change during the candidate scan does not skip a valid run", () => {
    const path = tempDb();
    const setup = new JobsStore(path);
    for (let index = 0; index < 50; index++) {
      savedMetricJob(setup, `inv-${index}`, "7745", "SUCCESS", observations(), `2026-12-01T01:${String(index).padStart(2, "0")}:00.000Z`, fakeSnapshot(["not_registered"]));
    }
    savedMetricJob(setup, "job-valid", "7745", "SUCCESS", observations(), "2026-12-01T00:00:00.000Z");
    setup.close();

    const reader = new Database(path);
    reader.exec("PRAGMA journal_mode=WAL");
    const writer = new Database(path);
    let mutated = false;
    let jobsQueries = 0;
    const proxy = new Proxy(reader, {
      get(target, property, receiver) {
        if (property === "query") {
          return (sql: string) => {
            if (sql.includes("FROM extraction_jobs")) {
              jobsQueries += 1;
              if (jobsQueries === 2 && !mutated) {
                mutated = true;
                writer.query("UPDATE extraction_jobs SET status = 'FAILED' WHERE id = ?").run("inv-0");
              }
            }
            return target.query(sql);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as Database;

    const result = readShopMetricSeries(proxy, { shopNo: "7745", metricProfileId: "qty_orders_delivered" });
    expect(mutated).toBe(true);
    expect(result.ok && result.series.runId).toBe("job-valid");
    expect(result.ok && result.series.observationsCount).toBe(7);
    reader.close();
    writer.close();
  });
});

describe("MS2-STAGE-2C - reviewer findings", () => {
  test("S2C-6 forged cursor dates are rejected with INVALID_CURSOR", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "run-a", "7745");
    const base = { v: 1, runId: "run-a", shopNo: "7745", metricProfileId: "qty_orders_delivered", from: null, to: null, lastDate: "2026-11-25", lastId: 1 };
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor: encodeCursor({ ...base, lastDate: "0000-99-99" }) })).toEqual({ ok: false, code: "INVALID_CURSOR" });
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor: encodeCursor({ ...base, lastDate: "2026-02-31" }) })).toEqual({ ok: false, code: "INVALID_CURSOR" });
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor: encodeCursor({ ...base, from: "zzz" }) })).toEqual({ ok: false, code: "INVALID_CURSOR" });
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor: encodeCursor({ ...base, to: "9999-13-45" }) })).toEqual({ ok: false, code: "INVALID_CURSOR" });
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor: encodeCursor({ ...base, to: "2026-11-30" }), to: "2026-11-28" })).toEqual({ ok: false, code: "CURSOR_MISMATCH" });
    expect(store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor: encodeCursor({ ...base, metricProfileId: "other_metric" }) })).toEqual({ ok: false, code: "CURSOR_MISMATCH" });
    store.close();
  });

  test("S2C-7 nextFrom is withheld when the last date has more rows (cursor required)", () => {
    const store = new JobsStore(tempDb());
    savedMetricJob(store, "run-a", "7745", "SUCCESS", observations(["2026-11-25", "2026-11-25", "2026-11-28"], [10, 20, 30]));
    const page = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", limit: 1 });
    expect(page.ok && page.series.observations.map((row) => row.value)).toEqual([10]);
    expect(page.ok && page.series.nextFrom).toBeNull();
    expect(page.ok && page.series.nextCursor).not.toBeNull();
    const page2 = store.readShopMetricSeries({ shopNo: "7745", metricProfileId: "qty_orders_delivered", cursor: page.ok ? page.series.nextCursor : null, limit: 2 });
    expect(page2.ok && page2.series.observations.map((row) => row.value)).toEqual([20, 30]);
    store.close();
  });
});
