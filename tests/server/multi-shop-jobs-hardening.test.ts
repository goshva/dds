import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore, type NormalizedObservation } from "../../src/server/shops/jobs-store";
import { observationHash } from "../../src/server/shops/jobs-schema";
import { CancelledError, createRunner, type SourceAdapter } from "../../src/server/shops/jobs-runner";
import { multiShopRoutes, isCalendarDate, validateJobInput } from "../../src/server/shops/extraction-api";
import { SupersetHttpError, parseTimestamp, periodFilters, isRealIsoDateTime } from "../../src/server/shops/superset-adapter";
import { getProfileByDatasetId } from "../../src/server/shops/source-profile";

const dirs: string[] = [];
function tempDb(): string { const dir = mkdtempSync(join(tmpdir(), "ms3h-")); dirs.push(dir); return join(dir, "t.sqlite"); }
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* БД удерживается */ } } });
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function fixtures(count: number): NormalizedObservation[] {
  const base = 1795772773007;
  return Array.from({ length: count }, (_, index) => ({ tsMs: base + index * 1000, tsIso: new Date(base + index * 1000).toISOString(), rowsTotal: 1, metrics: { qty_collected: index, restr_orders: index, was_collected: 1, darkkitchen_ordered: 0 } }));
}
const hashesOf = (runId: string, shopNo: string, list: NormalizedObservation[]): string[] => list.map((observation) => observationHash(runId, shopNo, observation));
const expectation = (runId: string, shopNo: string, list: NormalizedObservation[], patch: Record<string, unknown> = {}) => ({
  rowsReceived: list.length, foreignRecords: 0, invalidOrRejectedRows: 0, normalized: list.length, uniqueObservations: list.length,
  droppedDuplicates: 0, written: list.length, requestedFrom: null, requestedTo: null, expectedHashes: hashesOf(runId, shopNo, list), ...patch,
});

function baseAdapter(overrides: Partial<SourceAdapter> = {}, rows = 6): SourceAdapter {
  const list = fixtures(rows);
  return {
    async preflight(input) {
      return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: rows, uniqueTimestamps: rows, firstTs: null, lastTs: null, fieldsAvailable: ["shopno", "date_order"], warnings: [] };
    },
    async fetch(_input, options) {
      options.onPage({ page: 1, rows });
      return { pages: [{ page: 1, rows }], rowsReceived: rows, observations: list, foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: rows, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0 };
    },
    ...overrides,
  };
}

describe("MULTI-SHOP-3.1 HTTP-классы и временные метки", () => {
  test("401/403 — не retry, 429/500/502/503/504 — retry", () => {
    expect(new SupersetHttpError(401, "x").retryable).toBe(false);
    expect(new SupersetHttpError(403, "x").retryable).toBe(false);
    for (const status of [429, 500, 502, 503, 504]) expect(new SupersetHttpError(status, "x").retryable).toBe(true);
    expect(new SupersetHttpError(400, "x").retryable).toBe(false);
  });

  test("формат date_order: epoch ms подтверждён, ISO поддержан, секунды отклоняются", () => {
    expect(parseTimestamp(1795133011853)).toEqual({ ms: 1795133011853, format: "epoch_ms" });
    expect(parseTimestamp("2026-11-27T00:04:48.413Z").format).toBe("iso");
    expect(parseTimestamp(1795133011).format).toBe("invalid");
    expect(parseTimestamp(null).format).toBe("missing");
    expect(parseTimestamp("").format).toBe("missing");
    expect(parseTimestamp("не дата").format).toBe("invalid");
    expect(parseTimestamp(-5).format).toBe("invalid");
  });

  test("календарная корректность ISO: невозможные даты и время отклоняются", () => {
    expect(isRealIsoDateTime("2026-02-28")).toBe(true);
    expect(isRealIsoDateTime("2026-02-31")).toBe(false);
    expect(isRealIsoDateTime("2026-13-01")).toBe(false);
    expect(isRealIsoDateTime("2026-11-27T25:00:00Z")).toBe(false);
    expect(isRealIsoDateTime("2026-11-27T10:61:00Z")).toBe(false);
    expect(parseTimestamp("2026-02-31").format).toBe("invalid");
    expect(isCalendarDate("2026-02-30")).toBe(false);
  });

  test("фильтры периода: обе даты, только начало, только конец, без ограничения", () => {
    expect(periodFilters({ from: "2026-11-27", to: "2026-11-29" }, getProfileByDatasetId(3035)!, 8145)[1]!.val).toBe("2026-11-27 : 2026-11-29");
    expect(String(periodFilters({ from: "2026-11-27", to: null }, getProfileByDatasetId(3035)!, 8145)[1]!.val)).toContain("2026-11-27 : 2999-12-31");
    expect(String(periodFilters({ from: null, to: "2026-11-29" }, getProfileByDatasetId(3035)!, 8145)[1]!.val)).toContain("1970-01-01 : 2026-11-29");
    expect(periodFilters({ from: null, to: null }, getProfileByDatasetId(3035)!, 8145).length).toBe(1);
    expect(validateJobInput({ shopNo: "8145", from: "2026-02-30" }).ok).toBe(false);
  });
});

describe("MULTI-SHOP-3.1 отмена заданий", () => {
  test("отмена в очереди: задание не начинает выполнение", async () => {
    const store = new JobsStore(tempDb());
    const runner = createRunner(store, baseAdapter(), { pageSize: 1000, maxPages: 5 });
    const first = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    const second = runner.createJob({ shopNo: "8889", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    const chain = runner.run(first);
    runner.cancel(second);
    await chain; await runner.run(second);
    expect(store.getJob(second)!.status).toBe("CANCELLED");
    expect(store.listEvents(second).some((event) => event.message.includes("TASK SKIPPED"))).toBe(true);
    store.close();
  });

  test("отмена во время PREFLIGHT не запускает FETCH", async () => {
    const store = new JobsStore(tempDb());
    let fetchCalled = false;
    const adapter = baseAdapter({
      async preflight(input) { await pause(60); return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: 1, uniqueTimestamps: 1, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] }; },
      async fetch(input, options) { fetchCalled = true; return baseAdapter().fetch(input, options); },
    });
    const runner = createRunner(store, adapter, { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    const chain = runner.run(id);
    await pause(20);
    runner.cancel(id);
    await chain;
    expect(fetchCalled).toBe(false);
    expect(store.getJob(id)!.status).toBe("CANCELLED");
    store.close();
  });

  test("отмена во время FETCH: без записи данных и без возврата в рабочий статус", async () => {
    const store = new JobsStore(tempDb());
    const list = fixtures(3);
    const adapter = baseAdapter({
      async fetch(_input, options) {
        options.onPage({ page: 1, rows: 3 });
        await pause(80);
        return { pages: [{ page: 1, rows: 3 }], rowsReceived: 3, observations: list, foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: 3, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0 };
      },
    });
    const runner = createRunner(store, adapter, { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    const chain = runner.run(id);
    await pause(30);
    runner.cancel(id);
    await chain;
    expect(store.getJob(id)!.status).toBe("CANCELLED");
    expect(store.getJob(id)!.observationsCount).toBe(0);
    store.close();
  });

  test("CancelledError прекращает обработку", () => { expect(new CancelledError().message).toBe("JOB_CANCELLED"); });
});

describe("MULTI-SHOP-3.1 verification, ошибки источника и API", () => {
  test("согласованная запись → PASS, неполная → FAIL", async () => {
    const store = new JobsStore(tempDb());
    const list = fixtures(5);
    const runner = createRunner(store, baseAdapter({}, 5), { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    await runner.run(id);
    expect(store.verifyStorage(id, "8145", expectation(id, "8145", list)).result).toBe("SQLITE_VERIFY_PASS");
    expect(store.verifyStorage(id, "8145", expectation(id, "8145", list, { normalized: 9, written: 9, rowsReceived: 9, uniqueObservations: 9 })).result).toBe("SQLITE_VERIFY_FAIL");
    store.close();
  });

  test("ошибка адаптера даёт FAILED, а не NO_DATA", async () => {
    const store = new JobsStore(tempDb());
    const adapter = baseAdapter({ async fetch() { throw new SupersetHttpError(500, "page-1"); } });
    const runner = createRunner(store, adapter, { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    await runner.run(id);
    expect(store.getJob(id)!.status).toBe("FAILED");
    expect(store.getJob(id)!.errorMessage).toContain("SUPERSET_HTTP_500");
    store.close();
  });

  test("storage endpoint недоступен до завершения записи", async () => {
    const store = new JobsStore(tempDb());
    const adapter = baseAdapter({ async preflight(input) { await pause(50); return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: 1, uniqueTimestamps: 1, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] }; } }, 2);
    const runner = createRunner(store, adapter, { pageSize: 1000, maxPages: 5 });
    const app = multiShopRoutes({ store, runner, adapter });
    const created = await app.request("/api/multi-shop/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shopNo: "8145" }) });
    const id = ((await created.json()) as { data: { id: string } }).data.id;
    expect(((await (await app.request(`/api/multi-shop/jobs/${id}/storage`)).json()) as { status: string }).status).toBe("not_available");
    await pause(250);
    expect(((await (await app.request(`/api/multi-shop/jobs/${id}/storage`)).json()) as { status: string }).status).toBe("ok");
    store.close();
  });

  test("limit в списке заданий ограничен диапазоном", async () => {
    const store = new JobsStore(tempDb());
    const adapter = baseAdapter();
    const runner = createRunner(store, adapter, { pageSize: 1000, maxPages: 5 });
    const app = multiShopRoutes({ store, runner, adapter });
    const response = await app.request("/api/multi-shop/jobs?limit=99999");
    expect(((await response.json()) as { data: { limit: number } }).data.limit).toBe(200);
    store.close();
  });
});
