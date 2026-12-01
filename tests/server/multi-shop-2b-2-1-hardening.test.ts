import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JobsStore } from "../../src/server/shops/jobs-store";
import { createRunner, type FetchResult, type PreflightInput, type SourceAdapter } from "../../src/server/shops/jobs-runner";
import { createSavedMetricAdapter } from "../../src/server/shops/saved-metric-adapter";
import { getMetricProfile } from "../../src/server/shops/metric-profile";
import { getActiveSourceProfile } from "../../src/server/shops/source-profile";
import { freezeSnapshot, snapshotHash, stableStringify } from "../../src/server/shops/job-snapshot";
import { createRetryContext } from "../../src/server/shops/retry-context";
import { multiShopRoutes } from "../../src/server/shops/extraction-api";
import { metricObservationHash, type MetricObservation } from "../../src/server/shops/metric-observations";
import type { HttpTransport, HttpResponse } from "../../src/server/shops/superset-http";

const dirs: string[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "ms2b21-"));
  dirs.push(dir);
  return join(dir, "jobs.sqlite");
}
afterAll(() => { for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* временный каталог может быть занят */ } } });

const PROFILE = getActiveSourceProfile();
const METRIC = getMetricProfile("qty_orders_delivered")!;
const request = (patch: Record<string, unknown> = {}) => ({ shopNo: "9107", from: "2026-11-23", to: "2026-11-30", timeField: "date_supply", timeGrain: "day" as const, idempotencyKey: "k-1", ...patch });
const DATES = ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29"];
const OBSERVATIONS: MetricObservation[] = DATES.map((date, index) => ({ date, tsMs: Date.parse(date), metricProfileId: "qty_orders_delivered", value: 1300 + index, unit: "orders", semanticsStatus: "PROVISIONAL", dateSource: "bucket_label" }));

function adapterOf(patch: Partial<FetchResult> = {}): SourceAdapter {
  return {
    async preflight() { return { shopNo: "9107", datasetId: 3035, sourceAvailable: true, totalRawRows: 7, uniqueTimestamps: 7, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] }; },
    async fetch(): Promise<FetchResult> {
      return { pages: [{ page: 1, rows: 7 }], rowsReceived: 7, observations: [], metricObservations: OBSERVATIONS, foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: 7, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0, ...patch };
    },
  };
}

describe("STAGE 2B.2.1 — DEFECT 1: snapshot immutability and hashing", () => {
  test("configVersion учитывает вложенные metricProfileVersions и queryParams", () => {
    const a = freezeSnapshot(request(), PROFILE, [METRIC], { pageSize: 100, rowLimit: 100 });
    const b = freezeSnapshot(request(), PROFILE, [METRIC], { pageSize: 200, rowLimit: 100 });
    expect(a.configVersion).not.toBe(b.configVersion);
    expect(snapshotHash(a)).not.toBe(snapshotHash(b));
  });
  test("stableStringify сортирует ключи рекурсивно", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(stableStringify({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 }));
  });
  test("snapshot глубоко заморожен: вложенные объекты и массивы изменить нельзя", () => {
    const snapshot = freezeSnapshot(request(), PROFILE, [METRIC], { pageSize: 100, rowLimit: 100 });
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.queryParams)).toBe(true);
    expect(Object.isFrozen(snapshot.metricProfileVersions)).toBe(true);
    expect(Object.isFrozen(snapshot.metricProfileIds)).toBe(true);
    expect(() => { (snapshot.queryParams as { pageSize: number }).pageSize = 999; }).toThrow();
    expect(() => { (snapshot.metricProfileIds as string[]).push("injected"); }).toThrow();
    expect(() => { (snapshot.metricProfileVersions as Record<string, string>).qty_orders_delivered = "v9"; }).toThrow();
  });
});

describe("STAGE 2B.2.1 — DEFECT 2: atomic idempotency", () => {
  const base = { shopNo: "9107", datasetId: 3035, requestedFrom: "2026-11-23", requestedTo: "2026-11-30", pageSize: 100, jobKind: "saved_metric" };
  test("CREATED → ACTIVE → REUSED; после FAILED создаётся retry с retryOfJobId", async () => {
    const store = new JobsStore(tempDb());
    const runner = createRunner(store, adapterOf(), { pageSize: 100, maxPages: 5 });
    const first = store.createJobIdempotent({ ...base, id: "j1", idempotencyKey: "k-1" });
    expect(first.outcome).toBe("CREATED");
    expect(first.job.idempotencyKey).toBe("k-1");
    expect(store.createJobIdempotent({ ...base, id: "j2", idempotencyKey: "k-1" }).outcome).toBe("ACTIVE");
    await runner.run("j1");
    expect(store.getJob("j1")?.status).toBe("SUCCESS");
    const reused = store.createJobIdempotent({ ...base, id: "j3", idempotencyKey: "k-1" });
    expect(reused.outcome).toBe("REUSED");
    expect(reused.job.id).toBe("j1");
    store.createJob({ ...base, id: "jf", idempotencyKey: "k-fail" });
    store.updateJob("jf", { status: "FAILED" });
    const retry = store.createJobIdempotent({ ...base, id: "jr", idempotencyKey: "k-fail" });
    expect(retry.outcome).toBe("CREATED");
    expect(retry.job.retryOfJobId).toBe("jf");
    expect(store.findByIdempotencyKey("k-fail")?.id).toBe("jr");
    store.close();
  });
  test("уникальный индекс: два исходных задания с одним ключом невозможны", () => {
    const store = new JobsStore(tempDb());
    store.createJob({ ...base, id: "a", idempotencyKey: "dup" });
    expect(() => store.createJob({ ...base, id: "b", idempotencyKey: "dup" })).toThrow();
    store.close();
  });
  test("API: dataset от клиента не подменяет профиль; ключ snapshot совпадает с ключом БД", async () => {
    const store = new JobsStore(tempDb());
    const adapter = adapterOf();
    const routes = multiShopRoutes({ store, runner: createRunner(store, adapter, { pageSize: 100, maxPages: 5 }), adapter });
    const bad = await routes.request("/api/multi-shop/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shopNo: "9107", datasetId: 999, metricProfileIds: ["qty_orders_delivered"], from: "2026-11-23", to: "2026-11-30", idempotencyKey: "k-api" }) });
    expect(bad.status).toBe(400);
    const created = await routes.request("/api/multi-shop/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shopNo: "9107", metricProfileIds: ["qty_orders_delivered"], from: "2026-11-23", to: "2026-11-30", idempotencyKey: "k-api" }) });
    expect(created.status).toBe(201);
    const payload = (await created.json()) as { data: { idempotencyKey: string; snapshot: { idempotencyKey: string } } };
    expect(payload.data.idempotencyKey).toBe("k-api");
    expect(payload.data.snapshot.idempotencyKey).toBe("k-api");
    await new Promise((resolve) => setTimeout(resolve, 150)); // дать фоновому runner завершить запись
    store.close();
  });
});

describe("STAGE 2B.2.1 — DEFECT 3: mandatory quality checks gate the job status", () => {
  async function run(patch: Partial<FetchResult>) {
    const store = new JobsStore(tempDb());
    const runner = createRunner(store, adapterOf(patch), { pageSize: 100, maxPages: 5 });
    store.createJob({ shopNo: "9107", datasetId: 3035, requestedFrom: "2026-11-23", requestedTo: "2026-11-30", pageSize: 100, id: "jq", jobKind: "saved_metric" });
    await runner.run("jq");
    const job = store.getJob("jq")!;
    const checks = store.listQuality("jq");
    store.close();
    return { job, checks };
  }
  test("duplicate_dates FAIL → FAILED, не SUCCESS", async () => {
    const { job, checks } = await run({ rowsReceived: 8, droppedDuplicates: 1 });
    expect(job.status).toBe("FAILED");
    expect(checks.find((check) => check.checkName === "mandatory_checks")?.status).toBe("FAIL");
    expect(checks.find((check) => check.checkName === "duplicate_dates")?.status).toBe("FAIL");
  });
  test("неполная пагинация → FAILED (обязательная проверка), не SUCCESS", async () => {
    const { job, checks } = await run({ paginationComplete: false });
    expect(job.status).toBe("FAILED");
    expect(checks.find((check) => check.checkName === "mandatory_checks")?.status).toBe("FAIL");
  });
  test("валидный набор → SUCCESS", async () => {
    const { job } = await run({});
    expect(job.status).toBe("SUCCESS");
  });
});

describe("STAGE 2B.2.1 — DEFECT 4: ambiguous numeric timestamp fails closed", () => {
  test("числовая метка с ненулевым временем останавливает обработку с AMBIGUOUS_TIMESTAMP", async () => {
    const rows = DATES.map((date, index) => ({ __timestamp: Date.parse(date) + 3_600_000, shopno: 9107, qty_orders_delivered: 1300 + index }));
    const transport: HttpTransport = {
      async authenticate(): Promise<HttpResponse> { return { status: 200, body: null }; },
      async get(): Promise<HttpResponse> { return { status: 200, body: { result: { columns: [{ column_name: "shopno" }, { column_name: "date_supply" }], metrics: [{ metric_name: "qty_orders_delivered" }] } } }; },
      async post(): Promise<HttpResponse> { return { status: 200, body: { result: [{ data: rows }] } }; },
    };
    const adapter = createSavedMetricAdapter({ transport, sleep: async () => {} });
    const input: PreflightInput = { shopNo: "9107", datasetId: 3035, from: "2026-11-23", to: "2026-11-30", metricProfileIds: ["qty_orders_delivered"], timeField: "date_supply", timeGrain: "day" };
    await expect(adapter.fetch(input, { pageSize: 100, maxPages: 5, onPage: () => {}, retryContext: createRetryContext("r-1") })).rejects.toThrow("AMBIGUOUS_TIMESTAMP");
  });
  test("строка bucket-даты сохраняется без UTC-сдвига", async () => {
    const rows = [{ __timestamp: "2026-11-23T00:00:00", shopno: 9107, qty_orders_delivered: 1316 }];
    const transport: HttpTransport = {
      async authenticate(): Promise<HttpResponse> { return { status: 200, body: null }; },
      async get(): Promise<HttpResponse> { return { status: 200, body: { result: { columns: [{ column_name: "shopno" }, { column_name: "date_supply" }], metrics: [{ metric_name: "qty_orders_delivered" }] } } }; },
      async post(): Promise<HttpResponse> { return { status: 200, body: { result: [{ data: rows }] } }; },
    };
    const adapter = createSavedMetricAdapter({ transport, sleep: async () => {} });
    const input: PreflightInput = { shopNo: "9107", datasetId: 3035, from: "2026-11-23", to: "2026-11-30", metricProfileIds: ["qty_orders_delivered"], timeField: "date_supply", timeGrain: "day" };
    const result = await adapter.fetch(input, { pageSize: 100, maxPages: 5, onPage: () => {}, retryContext: createRetryContext("r-2") });
    expect(result.metricObservations?.[0]?.date).toBe("2026-11-23");
    expect(result.metricObservations?.[0]?.dateSource).toBe("bucket_label");
    expect(metricObservationHash("r-2", "9107", result.metricObservations![0]!)).toBe(metricObservationHash("r-2", "9107", { metricProfileId: "qty_orders_delivered", date: "2026-11-23", value: 1316 }));
  });
});
