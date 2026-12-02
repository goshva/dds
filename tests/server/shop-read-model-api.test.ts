import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMultiShopApi } from "../../src/server/shops/index";
import type { JobsStore } from "../../src/server/shops/jobs-store";
import { getActiveSourceProfile } from "../../src/server/shops/source-profile";
import { getMetricProfile } from "../../src/server/shops/metric-profile";
import { freezeSnapshot, type JobConfigSnapshot } from "../../src/server/shops/job-snapshot";
import type { MetricObservation } from "../../src/server/shops/metric-observations";
import type { FetchResult, SourceAdapter } from "../../src/server/shops/jobs-runner";
import type { ShopLookupService } from "../../src/server/shops/shop-lookup";
import type { Hono } from "hono";

const dirs: string[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "ms2rm-"));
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

interface Counters { preflight: number; fetch: number; lookup: number }
const counters: Counters = { preflight: 0, fetch: 0, lookup: 0 };

const guardedAdapter: SourceAdapter = {
  async preflight(): Promise<never> { counters.preflight++; throw new Error("ADAPTER_MUST_NOT_BE_CALLED"); },
  async fetch(): Promise<FetchResult> { counters.fetch++; throw new Error("ADAPTER_MUST_NOT_BE_CALLED"); },
};
const guardedLookup: ShopLookupService = {
  async lookup(): Promise<never> { counters.lookup++; throw new Error("LOOKUP_MUST_NOT_BE_CALLED"); },
};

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
    queryParams: { rowLimit: 1000, pageSize: 1000 }, configVersion: "test-1", idempotencyKey: `k-${metricProfileIds.join("-")}`,
  } as JobConfigSnapshot;
}

type Quality = "full" | "noMandatory" | "verificationFail" | "none";
function qualityChecks(quality: Quality): Array<{ name: string; status: string; expected?: unknown; actual?: unknown }> {
  if (quality === "full") return [{ name: "mandatory_checks", status: "PASS" }, { name: "verification", status: "SQLITE_VERIFY_PASS" }];
  if (quality === "noMandatory") return [{ name: "verification", status: "SQLITE_VERIFY_PASS" }];
  if (quality === "verificationFail") return [{ name: "mandatory_checks", status: "PASS" }, { name: "verification", status: "SQLITE_VERIFY_FAIL" }];
  return [];
}

function seed(store: JobsStore, id: string, shopNo: string, options: { status?: "SUCCESS" | "FAILED" | "PARTIAL"; quality?: Quality; rows?: MetricObservation[]; finishedAt?: string; snapshot?: JobConfigSnapshot } = {}): void {
  const { status = "SUCCESS", quality = "full", rows = observations(), finishedAt = new Date().toISOString(), snapshot } = options;
  const used = snapshot ?? freezeSnapshot({ shopNo, from: FROM, to: TO, timeField: "date_supply", timeGrain: "day", idempotencyKey: `k-${id}` }, PROFILE, [METRIC], { pageSize: 1000, rowLimit: 1000 });
  store.createJob({ id, shopNo, datasetId: 3035, requestedFrom: FROM, requestedTo: TO, pageSize: 1000, snapshot: used, idempotencyKey: `k-${id}`, jobKind: "saved_metric" });
  store.saveMetricObservations(id, shopNo, rows);
  const checks = qualityChecks(quality);
  if (checks.length > 0) store.saveQuality(id, checks);
  store.updateJob(id, { status, finishedAt });
}

function seedLegacy(store: JobsStore, id: string, shopNo: string): void {
  store.createJob({ id, shopNo, datasetId: 3035, requestedFrom: FROM, requestedTo: TO, pageSize: 1000, jobKind: "legacy_columns" });
  store.updateJob(id, { status: "SUCCESS", finishedAt: new Date().toISOString() });
}

function app(dbPath: string): { routes: Hono; store: JobsStore } {
  return createMultiShopApi({ dbPath, adapter: guardedAdapter, lookup: guardedLookup, pageSize: 1000, maxPages: 2 });
}

async function get(routes: Hono, path: string): Promise<{ status: number; body: any }> {
  const response = await routes.request(path);
  return { status: response.status, body: await response.json() };
}

const STATUS = (shop: string, query = ""): string => `/api/multi-shop/shops/${shop}/read-model/status${query}`;
const OVERVIEW = (shop: string, query = ""): string => `/api/multi-shop/shops/${shop}/read-model/overview${query}`;
const HISTORY = (shop: string, query = ""): string => `/api/multi-shop/shops/${shop}/read-model/history${query}`;

describe("MS2-STAGE-2 — status endpoint", () => {
  test("RM-01 valid shop without saved data", async () => {
    const { routes, store } = app(tempDb());
    const { status, body } = await get(routes, STATUS("7745"));
    expect(status).toBe(200);
    expect(body.data.dataStatus).toBe("NOT_READY");
    expect(body.data.historyStatus).toBe("NOT_READY");
    expect(body.data.sourceStatus).toBe("NOT_CHECKED");
    expect(body.data.metricStatus).toBe("PROVISIONAL");
    expect(body.data.forecastStatus).toBe("DISABLED");
    expect(body.data.qualityStatus).toBe("INCOMPLETE");
    expect(body.data.runId).toBeNull();
    expect(body.data.reason).toBe("JOB_NOT_FOUND");
    store.close();
  });

  test("RM-02 invalid shopNo → 400", async () => {
    const { routes, store } = app(tempDb());
    expect((await get(routes, STATUS("12"))).status).toBe(400);
    expect((await get(routes, STATUS("abc"))).status).toBe(400);
    store.close();
  });

  test("RM-03 unknown metricProfileId → 400", async () => {
    const { routes, store } = app(tempDb());
    const response = await get(routes, STATUS("7745", "?metricProfileId=unknown_metric"));
    expect(response.status).toBe(400);
    store.close();
  });

  test("RM-04 no successful saved metric job", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-failed", "7745", { status: "FAILED" });
    const { body } = await get(routes, STATUS("7745"));
    expect(body.data.reason).toBe("JOB_NOT_FOUND");
    store.close();
  });

  test("RM-05 only legacy jobs", async () => {
    const { routes, store } = app(tempDb());
    seedLegacy(store, "legacy-1", "7745");
    const { body } = await get(routes, STATUS("7745"));
    expect(body.data.reason).toBe("JOB_NOT_FOUND");
    store.close();
  });

  test("RM-06 successful job with full PASS quality", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745", { quality: "full", finishedAt: "2026-12-01T12:00:00.000Z" });
    const { body } = await get(routes, STATUS("7745"));
    expect(body.data.dataStatus).toBe("READY");
    expect(body.data.historyStatus).toBe("READY");
    expect(body.data.qualityStatus).toBe("PASS");
    expect(body.data.runId).toBe("job-ok");
    expect(body.data.jobFinishedAt).toBe("2026-12-01T12:00:00.000Z");
    expect(body.data.reason).toBeNull();
    store.close();
  });

  test("RM-07 SUCCESS without mandatory_checks → INCOMPLETE", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745", { quality: "noMandatory" });
    const { body } = await get(routes, STATUS("7745"));
    expect(body.data.qualityStatus).toBe("INCOMPLETE");
    expect(body.data.dataStatus).toBe("QUALITY_INCOMPLETE");
    expect(body.data.historyStatus).toBe("NOT_READY");
    expect(body.data.reason).toBe("QUALITY_INCOMPLETE");
    store.close();
  });

  test("RM-08 SUCCESS with failed verification → FAIL", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745", { quality: "verificationFail" });
    const { body } = await get(routes, STATUS("7745"));
    expect(body.data.qualityStatus).toBe("FAIL");
    expect(body.data.dataStatus).toBe("NOT_READY");
    expect(body.data.reason).toBe("QUALITY_FAILED");
    store.close();
  });

  test("RM-09 only PARTIAL or FAILED jobs", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-partial", "7745", { status: "PARTIAL" });
    seed(store, "job-failed", "7745", { status: "FAILED" });
    const { body } = await get(routes, STATUS("7745"));
    expect(body.data.reason).toBe("JOB_NOT_FOUND");
    store.close();
  });

  test("RM-10 two shops never mix", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-7745", "7745", { rows: observations(DATES, [1, 2, 3, 4, 5, 6, 7]) });
    seed(store, "job-9107", "9107", { rows: observations(DATES, [101, 102, 103, 104, 105, 106, 107]) });
    const first = await get(routes, HISTORY("7745"));
    const second = await get(routes, HISTORY("9107"));
    expect(first.body.data.runId).toBe("job-7745");
    expect(second.body.data.runId).toBe("job-9107");
    expect(first.body.data.observations[0].value).toBe(1);
    expect(second.body.data.observations[0].value).toBe(101);
    store.close();
  });

  test("RM-11 newer unsuccessful run does not shadow the successful one", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745", { finishedAt: "2026-12-01T10:00:00.000Z" });
    seed(store, "job-failed", "7745", { status: "FAILED", finishedAt: "2026-12-01T12:00:00.000Z", rows: observations(DATES, [99, 99, 99, 99, 99, 99, 99]) });
    const { body } = await get(routes, OVERVIEW("7745"));
    expect(body.data.runId).toBe("job-ok");
    expect(body.data.lastObservation.value).toBe(1623);
    store.close();
  });
});

describe("MS2-STAGE-2 — overview endpoint", () => {
  test("RM-12 overview returns the last observation without summing", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745");
    const { status, body } = await get(routes, OVERVIEW("7745"));
    expect(status).toBe(200);
    expect(body.data.lastObservation).toEqual({ date: "2026-11-29", value: 1623, unit: "orders", metricProfileId: "qty_orders_delivered", semanticsStatus: "PROVISIONAL", sourceTsMs: Date.parse("2026-11-29T00:00:00Z"), dateSource: "chart_epoch_utc_midnight" });
    expect(body.data.observationsCount).toBe(7);
    expect(body.data.canonicalOperation).toBe("NONE");
    expect(body.data.forecastEligible).toBe(false);
    expect(body.data.timezoneStatus).toBe("ASSUMED");
    expect(body.data.qualityStatus).toBe("PASS");
    expect(body.data.limitations.length).toBeGreaterThan(0);
    expect((body.data as Record<string, unknown>).sum).toBeUndefined();
    store.close();
  });

  test("RM-12b overview is not served when quality is not PASS", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745", { quality: "verificationFail" });
    const failed = await get(routes, OVERVIEW("7745"));
    expect(failed.body.status).toBe("not_available");
    expect(failed.body.meta.reason).toBe("QUALITY_FAILED");
    store.close();
  });
});

describe("MS2-STAGE-2 — history endpoint", () => {
  test("RM-13 history returns observations in ascending order", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745");
    const { body } = await get(routes, HISTORY("7745"));
    expect(body.data.observations.map((row: { date: string }) => row.date)).toEqual(DATES);
    expect(body.data.truncated).toBe(false);
    expect(body.data.nextFrom).toBeNull();
    store.close();
  });

  test("RM-14 history preserves NULL", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745", { rows: observations(DATES, [1635, null, 1485, 1713, 1529, 1461, 1623]) });
    const { body } = await get(routes, HISTORY("7745"));
    expect(body.data.observations[1].value).toBeNull();
    store.close();
  });

  test("RM-15 history preserves source_ts_ms and date_source", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745");
    const { body } = await get(routes, HISTORY("7745"));
    expect(body.data.observations[0].sourceTsMs).toBe(Date.parse("2026-11-23T00:00:00Z"));
    expect(body.data.observations[0].dateSource).toBe("chart_epoch_utc_midnight");
    store.close();
  });

  test("RM-16 from/to/limit validation", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745");
    expect((await get(routes, HISTORY("7745", "?from=2026-02-30"))).status).toBe(400);
    expect((await get(routes, HISTORY("7745", "?to=2026-13-01"))).status).toBe(400);
    expect((await get(routes, HISTORY("7745", "?from=2026-11-28&to=2026-11-25"))).status).toBe(400);
    expect((await get(routes, HISTORY("7745", "?limit=0"))).status).toBe(400);
    expect((await get(routes, HISTORY("7745", "?limit=5001"))).status).toBe(400);
    expect((await get(routes, HISTORY("7745", "?limit=1.5"))).status).toBe(400);
    expect((await get(routes, HISTORY("7745", "?limit=5000"))).status).toBe(200);
    store.close();
  });

  test("RM-17 half-open right boundary", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745");
    const { body } = await get(routes, HISTORY("7745", "?from=2026-11-25&to=2026-11-28"));
    expect(body.data.observations.map((row: { date: string }) => row.date)).toEqual(["2026-11-25", "2026-11-26", "2026-11-27"]);
    expect(body.data.gaps).toEqual([]);
    store.close();
  });

  test("RM-18 pagination does not create false gaps", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745");
    const page = await get(routes, HISTORY("7745", "?limit=3"));
    expect(page.body.data.observations.map((row: { date: string }) => row.date)).toEqual(["2026-11-23", "2026-11-24", "2026-11-25"]);
    expect(page.body.data.gaps).toEqual([]);
    expect(page.body.data.truncated).toBe(true);
    store.close();
  });

  test("RM-19 nextFrom starts the next page correctly", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745");
    const first = await get(routes, HISTORY("7745", "?limit=3"));
    expect(first.body.data.nextFrom).toBe("2026-11-26");
    const second = await get(routes, HISTORY("7745", `?limit=3&from=${first.body.data.nextFrom}`));
    expect(second.body.data.observations.map((row: { date: string }) => row.date)).toEqual(["2026-11-26", "2026-11-27", "2026-11-28"]);
    expect(second.body.data.nextFrom).toBe("2026-11-29");
    const third = await get(routes, HISTORY("7745", `?limit=3&from=${second.body.data.nextFrom}`));
    expect(third.body.data.observations.map((row: { date: string }) => row.date)).toEqual(["2026-11-29"]);
    expect(third.body.data.truncated).toBe(false);
    expect(third.body.data.nextFrom).toBeNull();
    store.close();
  });

  test("RM-20 more than 50 invalid newer candidates do not hide an older valid run", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-valid", "7745", { finishedAt: "2026-12-01T00:00:00.000Z" });
    for (let index = 0; index < 60; index++) {
      seed(store, `job-invalid-${index}`, "7745", { snapshot: fakeSnapshot(["not_registered"]), finishedAt: `2026-12-01T01:${String(index).padStart(2, "0")}:00.000Z` });
    }
    const { body } = await get(routes, OVERVIEW("7745"));
    expect(body.data.runId).toBe("job-valid");
    expect(body.data.lastObservation.value).toBe(1623);
    store.close();
  });
});

describe("MS2-STAGE-2 — safety and compatibility", () => {
  test("RM-21 read model never calls adapter or lookup", async () => {
    counters.preflight = 0; counters.fetch = 0; counters.lookup = 0;
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745");
    await get(routes, STATUS("7745"));
    await get(routes, OVERVIEW("7745"));
    await get(routes, HISTORY("7745"));
    await get(routes, STATUS("9999"));
    expect(counters).toEqual({ preflight: 0, fetch: 0, lookup: 0 });
    store.close();
  });

  test("RM-22 existing jobs routes keep working", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-ok", "7745");
    expect((await get(routes, "/api/multi-shop/jobs")).status).toBe(200);
    expect((await get(routes, "/api/multi-shop/jobs/job-ok")).status).toBe(200);
    expect((await get(routes, "/api/multi-shop/jobs/job-ok/results")).status).toBe(200);
    expect((await get(routes, "/api/multi-shop/jobs/unknown")).status).toBe(404);
    expect((await get(routes, STATUS("7745"))).status).toBe(200);
    store.close();
  });
});

describe("MS2-STAGE-2A - reviewer findings (API)", () => {
  test("RM-23 history runId pin keeps pages on one run", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "run-a", "7745", { rows: observations(DATES, [1, 2, 3, 4, 5, 6, 7]), finishedAt: "2026-12-01T10:00:00.000Z" });
    const page1 = await get(routes, HISTORY("7745", "?limit=3"));
    expect(page1.body.data.runId).toBe("run-a");
    seed(store, "run-b", "7745", { rows: observations(DATES, [101, 102, 103, 104, 105, 106, 107]), finishedAt: "2026-12-01T12:00:00.000Z" });
    const pinned = await get(routes, HISTORY("7745", `?limit=3&from=${page1.body.data.nextFrom}&runId=run-a`));
    expect(pinned.body.data.runId).toBe("run-a");
    expect(pinned.body.data.observations.map((row: { value: number }) => row.value)).toEqual([4, 5, 6]);
    const unpinned = await get(routes, HISTORY("7745", `?limit=3&from=${page1.body.data.nextFrom}`));
    expect(unpinned.body.data.runId).toBe("run-b");
    store.close();
  });
});

function longSeries(count: number): MetricObservation[] {
  const rows: MetricObservation[] = [];
  const start = Date.parse("2000-01-01T00:00:00Z");
  for (let index = 0; index < count; index++) {
    const ms = start + index * 86_400_000;
    rows.push({ date: new Date(ms).toISOString().slice(0, 10), tsMs: ms, metricProfileId: "qty_orders_delivered", value: index + 1, unit: "orders", semanticsStatus: "PROVISIONAL", dateSource: "chart_epoch_utc_midnight" });
  }
  return rows;
}

describe("MS2-STAGE-2C - read model hardening (API)", () => {
  test("RM-24 cursor continuation spans three pages without duplicates and keeps runId", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "run-a", "7745", { rows: observations(DATES, [1, 2, 3, 4, 5, 6, 7]), finishedAt: "2026-12-01T10:00:00.000Z" });
    const page1 = await get(routes, HISTORY("7745", "?limit=3"));
    expect(page1.body.data.runId).toBe("run-a");
    expect(page1.body.data.nextCursor).toBeTruthy();
    seed(store, "run-b", "7745", { rows: observations(DATES, [101, 102, 103, 104, 105, 106, 107]), finishedAt: "2026-12-01T12:00:00.000Z" });
    const page2 = await get(routes, HISTORY("7745", `?limit=3&cursor=${encodeURIComponent(page1.body.data.nextCursor)}`));
    expect(page2.body.data.runId).toBe("run-a");
    const page3 = await get(routes, HISTORY("7745", `?limit=3&cursor=${encodeURIComponent(page2.body.data.nextCursor)}`));
    expect(page3.body.data.runId).toBe("run-a");
    expect(page3.body.data.truncated).toBe(false);
    expect(page3.body.data.nextCursor).toBeNull();
    const dates = [...page1.body.data.observations, ...page2.body.data.observations, ...page3.body.data.observations].map((row: { date: string }) => row.date);
    expect(dates).toEqual(DATES);
    expect(new Set(dates).size).toBe(dates.length);
    store.close();
  });

  test("RM-25 cursor mismatches and corruption are rejected with 400", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "run-7745", "7745");
    seed(store, "run-9107", "9107", { rows: observations(DATES, [101, 102, 103, 104, 105, 106, 107]) });
    const page = await get(routes, HISTORY("7745", "?limit=3"));
    const cursor = encodeURIComponent(page.body.data.nextCursor);
    expect((await get(routes, HISTORY("7745", `?limit=3&cursor=${cursor}&to=2026-12-05`))).status).toBe(400);
    expect((await get(routes, HISTORY("9107", `?limit=3&cursor=${cursor}`))).body.meta.reason).toBe("CURSOR_MISMATCH");
    expect((await get(routes, HISTORY("7745", "?limit=3&cursor=broken"))).body.meta.reason).toBe("INVALID_CURSOR");
    store.close();
  });

  test("RM-26 overview returns the true last observation for a 6000-row history", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-big", "7745", { rows: longSeries(6000) });
    const overview = await get(routes, OVERVIEW("7745"));
    expect(overview.body.data.totalObservations).toBe(6000);
    expect(overview.body.data.observationsCount).toBe(6000);
    expect(overview.body.data.lastObservation.value).toBe(6000);
    expect(overview.body.data.firstDate).toBe("2000-01-01");
    expect(overview.body.data.lastDate).toBe(new Date(Date.parse("2000-01-01T00:00:00Z") + 5999 * 86_400_000).toISOString().slice(0, 10));
    const history = await get(routes, HISTORY("7745"));
    expect(history.body.data.pageObservationsCount).toBe(1000);
    expect(history.body.data.totalObservations).toBe(6000);
    expect(history.body.data.truncated).toBe(true);
    store.close();
  });

  test("RM-27 overview returns null last value as null", async () => {
    const { routes, store } = app(tempDb());
    const rows = observations(DATES, [1, 2, 3, 4, 5, 6, null]);
    seed(store, "job-null", "7745", { rows });
    const overview = await get(routes, OVERVIEW("7745"));
    expect(overview.body.data.lastObservation.value).toBeNull();
    store.close();
  });

  test("RM-28 quality priority: mandatory FAIL without verification is FAIL", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-q", "7745", { quality: "none" });
    store.saveQuality("job-q", [{ name: "mandatory_checks", status: "FAIL" }]);
    const status = await get(routes, STATUS("7745"));
    expect(status.body.data.qualityStatus).toBe("FAIL");
    expect(status.body.data.reason).toBe("QUALITY_FAILED");
    const history = await get(routes, HISTORY("7745"));
    expect(history.body.status).toBe("not_available");
    expect(history.body.meta.reason).toBe("QUALITY_FAILED");
    store.close();
  });

  test("RM-29 quality priority: verification FAIL without mandatory is FAIL", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-q", "7745", { quality: "none" });
    store.saveQuality("job-q", [{ name: "verification", status: "SQLITE_VERIFY_FAIL" }]);
    const status = await get(routes, STATUS("7745"));
    expect(status.body.data.qualityStatus).toBe("FAIL");
    store.close();
  });

  test("RM-30 quality priority: unknown verification status is INCOMPLETE", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "job-q", "7745", { quality: "none" });
    store.saveQuality("job-q", [{ name: "mandatory_checks", status: "PASS" }, { name: "verification", status: "VERIFICATION_INCOMPLETE" }]);
    const status = await get(routes, STATUS("7745"));
    expect(status.body.data.qualityStatus).toBe("INCOMPLETE");
    store.close();
  });
});

describe("MS2-STAGE-2C - reviewer findings (API)", () => {
  test("RM-31 forged cursor dates return 400 INVALID_CURSOR", async () => {
    const { routes, store } = app(tempDb());
    seed(store, "run-a", "7745");
    const page = await get(routes, HISTORY("7745", "?limit=3"));
    const raw = page.body.data.nextCursor as string;
    const payload = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
    const forged = Buffer.from(JSON.stringify({ ...payload, lastDate: "0000-99-99" }), "utf8").toString("base64url");
    const response = await get(routes, HISTORY("7745", `?limit=3&cursor=${encodeURIComponent(forged)}`));
    expect(response.status).toBe(400);
    expect(response.body.meta.reason).toBe("INVALID_CURSOR");
    store.close();
  });
});
