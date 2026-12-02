import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { JobsStore } from "../../src/server/shops/jobs-store";
import { createRunner, type FetchResult, type SourceAdapter } from "../../src/server/shops/jobs-runner";
import { parseDailyBucket } from "../../src/server/shops/saved-metric-adapter";
import { getMetricProfile } from "../../src/server/shops/metric-profile";
import { getActiveSourceProfile } from "../../src/server/shops/source-profile";
import { freezeSnapshot } from "../../src/server/shops/job-snapshot";
import { metricObservationHash, type MetricObservation } from "../../src/server/shops/metric-observations";

const dirs: string[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "ms2parse-"));
  dirs.push(dir);
  return join(dir, "jobs.sqlite");
}
afterAll(() => { for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* занят */ } } });

const PROFILE = getActiveSourceProfile();
const METRIC = getMetricProfile("qty_orders_delivered")!;
const PERIOD = { from: "2026-11-23", to: "2026-11-30" };
const DAY_MS = 86_400_000;
/** Известные контрольные значения 7745 (Chart API, 7 дневных наблюдений). */
const CONTROL_7745: Array<[string, number]> = [
  ["2026-11-23", 1635], ["2026-11-24", 1614], ["2026-11-25", 1485], ["2026-11-26", 1713],
  ["2026-11-27", 1529], ["2026-11-28", 1461], ["2026-11-29", 1623],
];
const CONTROL_TS_7745 = [1795392000000, 1795478400000, 1795564800000, 1795651200000, 1795737600000, 1795824000000, 1795910400000];

describe("MS2-PARSE-ONLY-01 — timestamp parsing", () => {
  test("семь известных timestamp 7745 → правильные даты и источник chart_epoch_utc_midnight", () => {
    CONTROL_TS_7745.forEach((ts, index) => {
      const bucket = parseDailyBucket(ts, PERIOD);
      expect(bucket.date).toBe(CONTROL_7745[index]![0]);
      expect(bucket.tsMs).toBe(ts);
      expect(bucket.source).toBe("chart_epoch_utc_midnight");
    });
    expect(parseDailyBucket(1795392000000, PERIOD).date).toBe("2026-11-23");
  });
  test("полночь UTC принимается, ненулевое время отклоняется", () => {
    expect(parseDailyBucket(Date.parse("2026-11-24T00:00:00Z"), PERIOD).source).toBe("chart_epoch_utc_midnight");
    expect(parseDailyBucket(Date.parse("2026-11-24T00:00:01Z"), PERIOD).source).toBe("ambiguous_time");
    expect(parseDailyBucket(Date.parse("2026-11-24T03:00:00Z"), PERIOD).source).toBe("ambiguous_time");
  });
  test("секунды вместо миллисекунд, NaN, Infinity, отрицательные и дробные отклоняются", () => {
    for (const bad of [1795392000, Number.NaN, Number.POSITIVE_INFINITY, -1795392000000, 1795392000000.5, 0]) {
      expect(parseDailyBucket(bad, PERIOD).source).toBe("invalid");
    }
  });
  test("отсутствующая метка → missing; метка вне периода → out_of_period", () => {
    expect(parseDailyBucket(null, PERIOD).source).toBe("missing");
    expect(parseDailyBucket(undefined, PERIOD).source).toBe("missing");
    expect(parseDailyBucket("", PERIOD).source).toBe("missing");
    expect(parseDailyBucket(Date.parse("2026-11-30T00:00:00Z"), PERIOD).source).toBe("out_of_period");
    expect(parseDailyBucket(Date.parse("2026-11-22T00:00:00Z"), PERIOD).source).toBe("out_of_period");
  });
  test("строковая bucket-метка обрабатывается отдельно: дата и полночь принимаются, время и зона проверяются", () => {
    expect(parseDailyBucket("2026-11-23", PERIOD)).toEqual({ date: "2026-11-23", tsMs: null, source: "bucket_label" });
    expect(parseDailyBucket("2026-11-23T00:00:00", PERIOD).source).toBe("bucket_label");
    expect(parseDailyBucket("2026-11-23T00:00:00Z", PERIOD).source).toBe("bucket_label");
    expect(parseDailyBucket("2026-11-23T05:00:00Z", PERIOD).source).toBe("ambiguous_time");
    expect(parseDailyBucket("2026-11-23T00:00:00+03:00", PERIOD).source).toBe("ambiguous_zone");
    expect(parseDailyBucket("23.11.2026", PERIOD).source).toBe("invalid");
  });
});

function observationsOf(dates: string[], offset = 0): MetricObservation[] {
  return dates.map((date, index) => ({
    date,
    tsMs: Date.parse(`${date}T00:00:00Z`) + offset,
    metricProfileId: "qty_orders_delivered",
    value: CONTROL_7745[index]?.[1] ?? 1000 + index,
    unit: "orders",
    semanticsStatus: "PROVISIONAL",
    dateSource: "chart_epoch_utc_midnight",
  }));
}

function mockAdapter(rows: MetricObservation[], patch: Partial<FetchResult> = {}): SourceAdapter {
  return {
    async preflight() { return { shopNo: "7745", datasetId: 3035, sourceAvailable: true, totalRawRows: 11596, uniqueTimestamps: 10049, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] }; },
    async fetch(): Promise<FetchResult> {
      return { pages: [{ page: 1, rows: rows.length }], rowsReceived: rows.length, observations: [], metricObservations: rows, foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: rows.length, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0, outOfPeriodTimestamps: 0, ...patch };
    },
  };
}

function seeded(shopNo: string, rows: MetricObservation[], patch: Partial<FetchResult> = {}) {
  const path = tempDb();
  const store = new JobsStore(path);
  const runner = createRunner(store, mockAdapter(rows, patch), { pageSize: 50, maxPages: 2 });
  const snapshot = freezeSnapshot({ shopNo, from: PERIOD.from, to: PERIOD.to, timeField: "date_supply", timeGrain: "day", idempotencyKey: `k-${shopNo}` }, PROFILE, [METRIC], { pageSize: 50, rowLimit: 50 });
  store.createJob({ id: `job-${shopNo}`, shopNo, datasetId: 3035, requestedFrom: PERIOD.from, requestedTo: PERIOD.to, pageSize: 50, snapshot, idempotencyKey: `k-${shopNo}`, jobKind: "saved_metric" });
  return { path, store, runner };
}

describe("MS2-PARSE-ONLY-01 — isolation", () => {
  test("чужие строки → foreignRecords и MIXED_DATA, наблюдения не сохраняются", async () => {
    const { store, runner } = seeded("7745", observationsOf(CONTROL_7745.map(([date]) => date)), { foreignRecords: 1 });
    await runner.run("job-7745");
    expect(store.getJob("job-7745")?.status).toBe("FAILED");
    expect(store.getJob("job-7745")?.errorMessage).toBe("MIXED_DATA");
    expect(store.readMetricObservations("job-7745").length).toBe(0);
    store.close();
  });
  test("параллельные задания разных магазинов не смешивают результаты", async () => {
    const { path, store, runner } = seeded("7745", observationsOf(CONTROL_7745.map(([date]) => date)));
    store.createJob({ id: "job-9107", shopNo: "9107", datasetId: 3035, requestedFrom: PERIOD.from, requestedTo: PERIOD.to, pageSize: 50, idempotencyKey: "k-9107", jobKind: "saved_metric" });
    await runner.run("job-7745");
    await runner.run("job-9107");
    const raw = new Database(path, { readonly: true });
    const rows = raw.query("SELECT shop_no, COUNT(*) AS c FROM shop_metric_observations GROUP BY shop_no ORDER BY shop_no").all() as Array<{ shop_no: string; c: number }>;
    raw.close();
    expect(rows).toEqual([{ shop_no: "7745", c: 7 }, { shop_no: "9107", c: 7 }]);
    store.close();
  });
});

describe("MS2-PARSE-ONLY-01 — persistence", () => {
  test("наблюдения сохраняются с shop_no, source_ts_ms и date_source", async () => {
    const { path, store, runner } = seeded("7745", observationsOf(CONTROL_7745.map(([date]) => date)));
    await runner.run("job-7745");
    expect(store.getJob("job-7745")?.status).toBe("SUCCESS");
    const rows = store.readMetricObservations("job-7745") as Array<Record<string, unknown>>;
    expect(rows.length).toBe(7);
    expect(rows.map((row) => [row.date, row.value])).toEqual(CONTROL_7745);
    expect(rows.every((row) => row.date_source === "chart_epoch_utc_midnight")).toBe(true);
    expect(rows.map((row) => row.source_ts_ms)).toEqual(CONTROL_TS_7745);
    const raw = new Database(path, { readonly: true });
    const stored = raw.query("SELECT shop_no FROM shop_metric_observations WHERE run_id = ?").all("job-7745") as Array<{ shop_no: string }>;
    raw.close();
    expect(stored.every((row) => row.shop_no === "7745")).toBe(true);
    const verification = store.listQuality("job-7745").find((check) => check.checkName === "verification");
    expect(verification?.status).toBe("SQLITE_VERIFY_PASS");
    store.close();
  });
  test("NULL сохраняется как NULL, не заменяется нулём", async () => {
    const rows = observationsOf(["2026-11-23"]);
    rows[0]!.value = null;
    const { store, runner } = seeded("7745", rows);
    await runner.run("job-7745");
    const stored = store.readMetricObservations("job-7745") as Array<Record<string, unknown>>;
    expect(stored[0]?.value).toBeNull();
    store.close();
  });
  test("повторный запуск не создаёт дубли; hash set проходит", async () => {
    const rows = observationsOf(CONTROL_7745.map(([date]) => date));
    const { store, runner } = seeded("7745", rows);
    await runner.run("job-7745");
    const before = store.readMetricObservations("job-7745").length;
    store.saveMetricObservations("job-7745", "7745", rows);
    expect(store.readMetricObservations("job-7745").length).toBe(before);
    expect(metricObservationHash("job-7745", "7745", rows[0]!)).toBe(metricObservationHash("job-7745", "7745", { metricProfileId: "qty_orders_delivered", date: "2026-11-23", value: 1635 }));
    store.close();
  });
  test("метка вне периода → обязательная проверка FAIL и статус FAILED", async () => {
    const { store, runner } = seeded("7745", observationsOf(["2026-11-23"]), { outOfPeriodTimestamps: 1, invalidOrRejectedRows: 1, rowsReceived: 2 });
    await runner.run("job-7745");
    expect(store.getJob("job-7745")?.status).toBe("FAILED");
    const mandatory = store.listQuality("job-7745").find((check) => check.checkName === "mandatory_checks");
    expect(mandatory?.status).toBe("FAIL");
    store.close();
  });
  test("нет наблюдений → NO_DATA; валидный набор → SUCCESS", async () => {
    const empty = seeded("7745", []);
    await empty.runner.run("job-7745");
    expect(empty.store.getJob("job-7745")?.status).toBe("NO_DATA");
    empty.store.close();
    const valid = seeded("9107", observationsOf(CONTROL_7745.map(([date]) => date)));
    await valid.runner.run("job-9107");
    expect(valid.store.getJob("job-9107")?.status).toBe("SUCCESS");
    valid.store.close();
  });
  test("границы дат: наблюдения вне запрошенного периода не сохраняются", async () => {
    const { store, runner } = seeded("7745", observationsOf(["2026-11-23", "2026-11-29"]));
    await runner.run("job-7745");
    const rows = store.readMetricObservations("job-7745") as Array<Record<string, unknown>>;
    expect(rows[0]?.date).toBe("2026-11-23");
    expect(rows[rows.length - 1]?.date).toBe("2026-11-29");
    expect(rows.every((row) => String(row.date) >= PERIOD.from && String(row.date) < PERIOD.to)).toBe(true);
    store.close();
  });
});

describe("MS2-STAGE-2C - bucket label calendar validation", () => {
  test("parseDailyBucket rejects non-calendar dates", () => {
    expect(parseDailyBucket("2026-13-45").source).toBe("invalid");
    expect(parseDailyBucket("2026-02-31").source).toBe("invalid");
    expect(parseDailyBucket("2026-00-00").source).toBe("invalid");
    expect(parseDailyBucket("2026-02-28").source).toBe("bucket_label");
    expect(parseDailyBucket("2026-02-28T00:00:00").source).toBe("bucket_label");
  });
});
