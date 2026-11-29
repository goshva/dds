import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore } from "../../src/server/shops/jobs-store";
import { createRunner, type SourceAdapter } from "../../src/server/shops/jobs-runner";
import { multiShopRoutes } from "../../src/server/shops/extraction-api";
import { validateJobInput } from "../../src/server/shops/extraction-api";

const dirs: string[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "ms3-"));
  dirs.push(dir);
  return join(dir, "test.sqlite");
}
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* файл БД ещё удерживается — очистка не критична для теста */ } } });

async function waitTerminal(getStatus: () => string, timeoutMs = 3000): Promise<string> {
  const terminal = ["SUCCESS", "PARTIAL", "NO_DATA", "FAILED", "CANCELLED", "INTERRUPTED"];
  const started = Date.now();
  let status = getStatus();
  while (!terminal.includes(status) && Date.now() - started < timeoutMs) { await new Promise((resolve) => setTimeout(resolve, 25)); status = getStatus(); }
  return status;
}

function mockAdapter(rows: number, options: { foreign?: number; complete?: boolean } = {}): SourceAdapter {
  return {
    async preflight(input) {
      return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: rows, uniqueTimestamps: rows, firstTs: "2026-11-27T00:00:00.000Z", lastTs: "2026-11-28T00:00:00.000Z", fieldsAvailable: ["qty_collected"], warnings: [] };
    },
    async fetch(_input, opts) {
      const observations = Array.from({ length: rows }, (_, index) => ({ tsMs: 1795772773007 + index * 1000, tsIso: new Date(1795772773007 + index * 1000).toISOString(), rowsTotal: 1, metrics: { qty_collected: index % 7 === 0 ? null : index, restr_orders: index, was_collected: 1, darkkitchen_ordered: 0 } }));
      opts.onPage({ page: 1, rows });
      return { pages: [{ page: 1, rows }], rowsReceived: rows, observations, foreignRecords: options.foreign ?? 0, retries: 0, paginationComplete: options.complete ?? true, countsConsistent: true, uniqueTimestamps: rows, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0 };
    },
  };
}

describe("MULTI-SHOP-3 валидация параметров", () => {
  test("shopNo обязателен и проверяется по шаблону", () => {
    expect(validateJobInput({ shopNo: "81" }).ok).toBe(false);
    expect(validateJobInput({ shopNo: "abc" }).ok).toBe(false);
    expect(validateJobInput({ shopNo: "8145" }).ok).toBe(true);
  });
  test("диапазон дат и размер страницы", () => {
    expect(validateJobInput({ shopNo: "8145", from: "2026-11-29", to: "2026-11-27" }).ok).toBe(false);
    expect(validateJobInput({ shopNo: "8145", from: "2026-11-27", to: "2026-11-29" }).ok).toBe(true);
    expect(validateJobInput({ shopNo: "8145", pageSize: 0 }).ok).toBe(false);
  });
});

describe("MULTI-SHOP-3 задания, SQLite и изоляция", () => {
  test("полный цикл: запись, независимое чтение, quality", async () => {
    const store = new JobsStore(tempDb());
    const runner = createRunner(store, mockAdapter(25), { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: "2026-11-27", to: "2026-11-29", pageSize: 1000 });
    await runner.run(id);
    const job = store.getJob(id)!;
    expect(job.status).toBe("SUCCESS");
    expect(job.observationsCount).toBe(25);
    const verify = store.verifyStorage(id, "8145", { rowsReceived: 25, foreignRecords: 0, invalidOrRejectedRows: 0, normalized: 25, uniqueObservations: 25, droppedDuplicates: 0, written: 25, requestedFrom: null, requestedTo: null });
    expect(verify.result).toBe("SQLITE_VERIFY_PASS");
    expect(store.listQuality(id).length).toBeGreaterThanOrEqual(5);
    expect(store.listEvents(id)[0]!.message).toContain("TASK CREATED");
    store.close();
  });

  test("повторная запись не создаёт дублей", async () => {
    const store = new JobsStore(tempDb());
    const runner = createRunner(store, mockAdapter(10), { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8889", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    await runner.run(id);
    const insertedAgain = store.saveObservations(id, "8889", [{ tsMs: 1795772773007, tsIso: "2026-11-27T00:00:00.000Z", rowsTotal: 1, metrics: { qty_collected: null, restr_orders: 0, was_collected: 1, darkkitchen_ordered: 0 } }]);
    expect(insertedAgain).toBe(0);
    expect(store.verifyStorage(id, "8889", { rowsReceived: 10, foreignRecords: 0, invalidOrRejectedRows: 0, normalized: 10, uniqueObservations: 10, droppedDuplicates: 0, written: 10, requestedFrom: null, requestedTo: null }).sqliteDuplicates).toBe(0);
    store.close();
  });

  test("чужие магазины не попадают в задание", async () => {
    const store = new JobsStore(tempDb());
    const runner = createRunner(store, mockAdapter(5, { foreign: 3 }), { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    await runner.run(id);
    expect(store.getJob(id)!.status).toBe("FAILED");
    expect(store.getJob(id)!.errorMessage).toBe("MIXED_DATA");
    store.close();
  });

  test("неполная пагинация даёт PARTIAL, а не SUCCESS", async () => {
    const store = new JobsStore(tempDb());
    const runner = createRunner(store, mockAdapter(7, { complete: false }), { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    await runner.run(id);
    expect(store.getJob(id)!.status).toBe("PARTIAL");
    store.close();
  });

  test("перезапуск backend помечает незавершённые задания INTERRUPTED без автоповтора", () => {
    const path = tempDb();
    const store = new JobsStore(path);
    store.createJob({ id: "run-1", shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 1000 });
    store.close();
    const reopened = new JobsStore(path);
    expect(reopened.recoverInterrupted()).toBe(1);
    expect(reopened.getJob("run-1")!.status).toBe("INTERRUPTED");
    reopened.close();
  });
});

describe("MULTI-SHOP-3 API", () => {
  test("создание задания, события, storage и отказ по неизвестному id", async () => {
    const store = new JobsStore(tempDb());
    const adapter = mockAdapter(4);
    const runner = createRunner(store, adapter, { pageSize: 1000, maxPages: 5 });
    const app = multiShopRoutes({ store, runner, adapter });

    const invalid = await app.request("/api/multi-shop/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shopNo: "x" }) });
    expect(invalid.status).toBe(400);

    const created = await app.request("/api/multi-shop/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shopNo: "8145" }) });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { data: { id: string } }).data.id;
    // Задание уже запущено обработчиком POST: дожидаемся терминального статуса, повторно не запускаем.
    expect(await waitTerminal(() => store.getJob(id)?.status ?? "QUEUED")).toBe("SUCCESS");

    const events = await app.request(`/api/multi-shop/jobs/${id}/events`);
    expect(((await events.json()) as { data: { events: unknown[] } }).data.events.length).toBeGreaterThan(0);
    const storage = await app.request(`/api/multi-shop/jobs/${id}/storage`);
    expect(((await storage.json()) as { data: { result: string } }).data.result).toBe("SQLITE_VERIFY_PASS");
    const quality = await app.request(`/api/multi-shop/jobs/${id}/quality`);
    expect(quality.status).toBe(200);
    expect((await app.request("/api/multi-shop/jobs/unknown-id")).status).toBe(404);
    store.close();
  });
});
