import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore } from "../../src/server/shops/jobs-store";
import { createRunner, type SourceAdapter } from "../../src/server/shops/jobs-runner";
import { multiShopRoutes } from "../../src/server/shops/extraction-api";

const dirs: string[] = [];
function tempDb(): string { const dir = mkdtempSync(join(tmpdir(), "ms3c-")); dirs.push(dir); return join(dir, "t.sqlite"); }
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* БД удерживается */ } } });
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Медленный адаптер: задание остаётся активным, пока идёт preflight — окно для конкурентного запроса. */
function slowAdapter(delayMs = 80): SourceAdapter {
  return {
    async preflight(input) { await pause(delayMs); return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: 0, uniqueTimestamps: 0, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] }; },
    async fetch() { return { pages: [], rowsReceived: 0, observations: [], foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: 0, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0 }; },
  };
}
const post = (app: ReturnType<typeof multiShopRoutes>, shopNo: string) =>
  app.request("/api/multi-shop/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shopNo }) });
const activeCount = (store: JobsStore): number => store.listJobs(200).filter((job) => ["QUEUED", "PREFLIGHT", "RUNNING", "NORMALIZING", "SAVING", "VERIFYING"].includes(job.status)).length;

describe("ITERATION D — конкурентное создание заданий", () => {
  test("D1: два одновременных POST → ровно один 201 и один 409, active jobs = 1", async () => {
    const store = new JobsStore(tempDb());
    const adapter = slowAdapter();
    const runner = createRunner(store, adapter, { pageSize: 10, maxPages: 1 });
    const app = multiShopRoutes({ store, runner, adapter });

    const responses = await Promise.all([post(app, "8145"), post(app, "8145")]);
    const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);
    expect(store.listJobs(200).length).toBe(1);
    expect(activeCount(store)).toBeLessThanOrEqual(1);
    store.close();
  });

  test("D1b: гонка повторяется стабильно на 10 итерациях", async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const store = new JobsStore(tempDb());
      const adapter = slowAdapter(20);
      const runner = createRunner(store, adapter, { pageSize: 10, maxPages: 1 });
      const app = multiShopRoutes({ store, runner, adapter });
      const statuses = (await Promise.all([post(app, "8145"), post(app, "8145")])).map((response) => response.status).sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409]);
      expect(store.listJobs(200).length).toBe(1);
      store.close();
    }
  });

  test("D3: второй POST после создания первого → 409, дубликат не вставлен", async () => {
    const store = new JobsStore(tempDb());
    const adapter = slowAdapter(60);
    const runner = createRunner(store, adapter, { pageSize: 10, maxPages: 1 });
    const app = multiShopRoutes({ store, runner, adapter });
    expect((await post(app, "8145")).status).toBe(201);
    const second = await post(app, "8145");
    expect(second.status).toBe(409);
    expect(JSON.stringify(await second.json())).toContain("JOB_ALREADY_ACTIVE");
    expect(store.listJobs(200).length).toBe(1);
    store.close();
  });

  test("D4: разные магазины при глобальном concurrency=1 → второй запрос 409", async () => {
    const store = new JobsStore(tempDb());
    const adapter = slowAdapter(60);
    const runner = createRunner(store, adapter, { pageSize: 10, maxPages: 1 });
    const app = multiShopRoutes({ store, runner, adapter });
    const [first, second] = await Promise.all([post(app, "8145"), post(app, "9108")]);
    expect([first.status, second.status].sort((a, b) => a - b)).toEqual([201, 409]);
    const jobs = store.listJobs(200);
    expect(jobs.length).toBe(1);
    expect(["8145", "9108"]).toContain(jobs[0]!.shopNo);
    store.close();
  });

  test("D5: атомарная вставка на уровне хранилища — ровно одно создание", () => {
    const store = new JobsStore(tempDb());
    const first = store.createJobExclusive({ id: "run-a", shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 10 });
    const second = store.createJobExclusive({ id: "run-b", shopNo: "9108", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 10 });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.activeJobId).toBe("run-a");
    expect(store.listJobs(200).length).toBe(1);
    store.updateJob("run-a", { status: "SUCCESS" });
    const third = store.createJobExclusive({ id: "run-c", shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 10 });
    expect(third.created).toBe(true);
    store.close();
  });

  test("D6: после recoverInterrupted зависшее задание не блокирует создание", () => {
    const path = tempDb();
    const store = new JobsStore(path);
    store.createJob({ id: "run-stale", shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 10 });
    expect(store.createJobExclusive({ id: "run-blocked", shopNo: "9108", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 10 }).created).toBe(false);
    store.close();
    const reopened = new JobsStore(path);
    expect(reopened.recoverInterrupted()).toBe(1);
    expect(reopened.createJobExclusive({ id: "run-new", shopNo: "9108", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 10 }).created).toBe(true);
    reopened.close();
  });
});
