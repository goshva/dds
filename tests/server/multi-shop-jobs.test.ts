import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore, type NormalizedObservation } from "../../src/server/shops/jobs-store";
import { observationHash } from "../../src/server/shops/jobs-schema";
import { createRunner, type SourceAdapter } from "../../src/server/shops/jobs-runner";
import { multiShopRoutes, validateJobInput } from "../../src/server/shops/extraction-api";

const dirs: string[] = [];
function tempDb(): string { const dir = mkdtempSync(join(tmpdir(), "ms3j-")); dirs.push(dir); return join(dir, "t.sqlite"); }
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* БД удерживается */ } } });

/** Fixtures — независимый источник ожиданий: хеши считаются из них, а не из записей SQLite. */
function fixtures(count: number): NormalizedObservation[] {
  const base = 1795772773007;
  return Array.from({ length: count }, (_, index) => ({
    tsMs: base + index * 1000, tsIso: new Date(base + index * 1000).toISOString(), rowsTotal: 1,
    metrics: { qty_collected: index, restr_orders: index + 1, was_collected: 1, darkkitchen_ordered: 0 },
  }));
}
const hashesOf = (runId: string, shopNo: string, list: NormalizedObservation[]): string[] => list.map((observation) => observationHash(runId, shopNo, observation));
const expectation = (runId: string, shopNo: string, list: NormalizedObservation[], patch: Record<string, unknown> = {}) => ({
  rowsReceived: list.length, foreignRecords: 0, invalidOrRejectedRows: 0, normalized: list.length, uniqueObservations: list.length,
  droppedDuplicates: 0, written: list.length, requestedFrom: null, requestedTo: null, expectedHashes: hashesOf(runId, shopNo, list), ...patch,
});

function mockAdapter(list: NormalizedObservation[], options: { foreign?: number; complete?: boolean } = {}): SourceAdapter {
  return {
    async preflight(input) {
      return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: list.length, uniqueTimestamps: list.length, firstTs: null, lastTs: null, fieldsAvailable: ["shopno", "date_order"], warnings: [] };
    },
    async fetch(_input, opts) {
      opts.onPage({ page: 1, rows: list.length });
      return { pages: [{ page: 1, rows: list.length }], rowsReceived: list.length, observations: list, foreignRecords: options.foreign ?? 0, retries: 0, paginationComplete: options.complete ?? true, countsConsistent: true, uniqueTimestamps: list.length, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0 };
    },
  };
}

async function waitTerminal(getStatus: () => string, timeoutMs = 3000): Promise<string> {
  const terminal = ["SUCCESS", "PARTIAL", "NO_DATA", "FAILED", "CANCELLED", "INTERRUPTED"];
  const started = Date.now();
  let status = getStatus();
  while (!terminal.includes(status) && Date.now() - started < timeoutMs) { await new Promise((resolve) => setTimeout(resolve, 25)); status = getStatus(); }
  return status;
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
    const list = fixtures(25);
    const runner = createRunner(store, mockAdapter(list), { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    await runner.run(id);
    const job = store.getJob(id)!;
    expect(job.status).toBe("SUCCESS");
    expect(job.observationsCount).toBe(25);
    const verify = store.verifyStorage(id, "8145", expectation(id, "8145", list));
    expect(verify.result).toBe("SQLITE_VERIFY_PASS");
    expect(verify.recomputedMismatches).toBe(0);
    expect(store.listQuality(id).length).toBeGreaterThanOrEqual(5);
    expect(store.listEvents(id)[0]!.message).toContain("TASK CREATED");
    store.close();
  });

  test("повторная запись не создаёт дублей", async () => {
    const store = new JobsStore(tempDb());
    const list = fixtures(10);
    const runner = createRunner(store, mockAdapter(list), { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8889", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    await runner.run(id);
    const insertedAgain = store.saveObservations(id, "8889", [list[0]!]);
    expect(insertedAgain).toBe(0);
    expect(store.verifyStorage(id, "8889", expectation(id, "8889", list)).sqliteDuplicates).toBe(0);
    store.close();
  });

  test("чужие магазины не попадают в задание", async () => {
    const store = new JobsStore(tempDb());
    const runner = createRunner(store, mockAdapter(fixtures(5), { foreign: 3 }), { pageSize: 1000, maxPages: 5 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 1000 });
    await runner.run(id);
    expect(store.getJob(id)!.status).toBe("FAILED");
    expect(store.getJob(id)!.errorMessage).toBe("MIXED_DATA");
    store.close();
  });

  test("неполная пагинация даёт PARTIAL, а не SUCCESS", async () => {
    const store = new JobsStore(tempDb());
    const runner = createRunner(store, mockAdapter(fixtures(7), { complete: false }), { pageSize: 1000, maxPages: 5 });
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
    const list = fixtures(4);
    const adapter = mockAdapter(list);
    const runner = createRunner(store, adapter, { pageSize: 1000, maxPages: 5 });
    const app = multiShopRoutes({ store, runner, adapter });

    const invalid = await app.request("/api/multi-shop/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shopNo: "x" }) });
    expect(invalid.status).toBe(400);

    const created = await app.request("/api/multi-shop/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shopNo: "8145" }) });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { data: { id: string } }).data.id;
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
