import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore } from "../../src/server/shops/jobs-store";
import { CancelledError, createRunner, type SourceAdapter } from "../../src/server/shops/jobs-runner";
import { multiShopRoutes, validateJobInput, isCalendarDate } from "../../src/server/shops/extraction-api";
import { SupersetHttpError, parseTimestamp, periodFilters } from "../../src/server/shops/superset-adapter";

const dirs: string[] = [];
function tempDb(): string { const dir = mkdtempSync(join(tmpdir(), "ms31-")); dirs.push(dir); return join(dir, "t.sqlite"); }
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* БД удерживается — не критично */ } } });
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function baseAdapter(overrides: Partial<SourceAdapter> = {}, rows = 6): SourceAdapter {
  return {
    async preflight(input) {
      return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: rows, uniqueTimestamps: rows, firstTs: null, lastTs: null, fieldsAvailable: ["shopno", "date_order"], warnings: [] };
    },
    async fetch(_input, options): Promise<Awaited<ReturnType<SourceAdapter["fetch"]>>> {
      options.onPage({ page: 1, rows });
      return { pages: [{ page: 1, rows }], rowsReceived: rows, observations: Array.from({ length: rows }, (_, index) => ({ tsMs: 1795772773007 + index * 1000, tsIso: new Date(1795772773007 + index * 1000).toISOString(), rowsTotal: 1, metrics: { qty_collected: null, restr_orders: index, was_collected: 1, darkkitchen_ordered: 0 } })), foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: rows, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0 };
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

  test("фильтры периода: обе даты, только начало, только конец, без ограничения", () => {
    const both = periodFilters({ shopNo: "8145", datasetId: 3035, from: "2026-11-27", to: "2026-11-29" });
    expect(both[1]!.val).toBe("2026-11-27 : 2026-11-29");
    const fromOnly = periodFilters({ shopNo: "8145", datasetId: 3035, from: "2026-11-27", to: null });
    expect(String(fromOnly[1]!.val)).toContain("2026-11-27 : 2999-12-31");
    const toOnly = periodFilters({ shopNo: "8145", datasetId: 3035, from: null, to: "2026-11-29" });
    expect(String(toOnly[1]!.val)).toContain("1970-01-01 : 2026-11-29");
    expect(periodFilters({ shopNo: "8145", datasetId: 3035, from: null, to: null }).length).toBe(1);
  });

  test("календарная корректность дат", () => {
    expect(isCalendarDate("2026-02-30")).toBe(false);
    expect(isCalendarDate("2026-02-28")).toBe(true);
    expect(isCalendarDate("2026-13-01")).toBe(false);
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
    const adapter = baseAdapter({
      async fetch(_input, options) {
        options.onPage({ page: 1, rows: 3 });
        await pause(80);
        return { pages: [{ page: 1, rows: 3 }], rowsReceived: 3, observations: [{ tsMs: 1, tsIso: null, rowsTotal: 1, metrics: { qty_collected: 1, restr_orders: 1, was_collected: 1, darkkitchen_ordered: 1 } }], foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: 1, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0 };
      },
    });
    const runner = createRunner(store, adapter, { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    const chain = runner.run(id);
    await pause(30);
    runner.cancel(id);
    await chain;
    const job = store.getJob(id)!;
    expect(job.status).toBe("CANCELLED");
    expect(job.observationsCount).toBe(0);
    store.close();
  });

  test("CancelledError прекращает обработку", () => {
    expect(new CancelledError().message).toBe("JOB_CANCELLED");
  });
});

describe("MULTI-SHOP-3.1 SQLite verification и ошибки источника", () => {
  test("неполное сохранение даёт SQLITE_VERIFY_FAIL", async () => {
    const store = new JobsStore(tempDb());
    const runner = createRunner(store, baseAdapter({}, 5), { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    await runner.run(id);
    const verify = store.verifyStorage(id, "8145", { rowsReceived: 5, foreignRecords: 0, invalidOrRejectedRows: 0, normalized: 5, uniqueObservations: 5, droppedDuplicates: 0, written: 5, requestedFrom: null, requestedTo: null });
    expect(verify.result).toBe("SQLITE_VERIFY_PASS");
    const mismatch = store.verifyStorage(id, "8145", { rowsReceived: 9, foreignRecords: 0, invalidOrRejectedRows: 0, normalized: 9, uniqueObservations: 9, droppedDuplicates: 0, written: 9, requestedFrom: null, requestedTo: null });
    expect(mismatch.result).toBe("SQLITE_VERIFY_FAIL");
    store.close();
  });

  test("ошибка адаптера даёт FAILED, а не NO_DATA", async () => {
    const store = new JobsStore(tempDb());
    const adapter = baseAdapter({ async fetch() { throw new SupersetHttpError(500, "page-1"); } });
    const runner = createRunner(store, adapter, { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    await runner.run(id);
    const job = store.getJob(id)!;
    expect(job.status).toBe("FAILED");
    expect(job.status).not.toBe("NO_DATA");
    expect(job.errorMessage).toContain("SUPERSET_HTTP_500");
    store.close();
  });

  test("storage endpoint недоступен до завершения записи", async () => {
    const store = new JobsStore(tempDb());
    const adapter = baseAdapter({ async preflight(input) { await pause(50); return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: 1, uniqueTimestamps: 1, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] }; } }, 2);
    const runner = createRunner(store, adapter, { pageSize: 1000, maxPages: 5 });
    const app = multiShopRoutes({ store, runner, adapter });
    const created = await app.request("/api/multi-shop/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shopNo: "8145" }) });
    const id = ((await created.json()) as { data: { id: string } }).data.id;
    const early = await app.request(`/api/multi-shop/jobs/${id}/storage`);
    expect(((await early.json()) as { status: string }).status).toBe("not_available");
    await pause(200);
    const later = await app.request(`/api/multi-shop/jobs/${id}/storage`);
    expect(((await later.json()) as { status: string }).status).toBe("ok");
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
