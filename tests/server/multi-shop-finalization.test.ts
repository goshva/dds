import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore, type NormalizedObservation } from "../../src/server/shops/jobs-store";
import { createRunner, type SourceAdapter } from "../../src/server/shops/jobs-runner";

const dirs: string[] = [];
/** Реестр восстановлений временных подмен: снимаются в afterEach даже при падении assert. */
const restores: Array<() => void> = [];
function tempDb(): string { const dir = mkdtempSync(join(tmpdir(), "ms3f-")); dirs.push(dir); return join(dir, "t.sqlite"); }
afterEach(() => {
  while (restores.length) { try { restores.pop()!(); } catch { /* восстановление не критично */ } }
  while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* БД удерживается */ } }
});
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const TERMINAL = ["SUCCESS", "PARTIAL", "NO_DATA", "FAILED", "CANCELLED", "INTERRUPTED"];

function fixtures(count: number): NormalizedObservation[] {
  const base = 1795772773007;
  return Array.from({ length: count }, (_, index) => ({ tsMs: base + index * 1000, tsIso: new Date(base + index * 1000).toISOString(), rowsTotal: 1, metrics: { qty_collected: index, restr_orders: index, was_collected: 1, darkkitchen_ordered: 0 } }));
}
function adapter(list: NormalizedObservation[], onCall?: (stage: string) => void): SourceAdapter {
  return {
    async preflight(input) { onCall?.("preflight"); return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: list.length, uniqueTimestamps: list.length, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] }; },
    async fetch(_input, opts) {
      onCall?.("fetch");
      opts.onPage({ page: 1, rows: list.length });
      return { pages: [{ page: 1, rows: list.length }], rowsReceived: list.length, observations: list, foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: list.length, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0 };
    },
  };
}
const openRaw = (path: string): Database => new Database(path);
const summaryRows = (path: string, runId: string): number => {
  const db = openRaw(path);
  const count = Number((db.query(`SELECT COUNT(*) AS c FROM extraction_quality WHERE run_id = ? AND check_name = 'retry_summary'`).get(runId) as { c: number }).c);
  db.close();
  return count;
};
const summaryDetails = (path: string, runId: string): Record<string, unknown> | null => {
  const db = openRaw(path);
  const row = db.query(`SELECT details FROM extraction_quality WHERE run_id = ? AND check_name = 'retry_summary'`).get(runId) as { details: string } | null;
  db.close();
  return row ? JSON.parse(row.details) as Record<string, unknown> : null;
};
const blockSummaryTrigger = (path: string): void => {
  const db = openRaw(path);
  db.exec(`CREATE TRIGGER IF NOT EXISTS block_retry_summary BEFORE INSERT ON extraction_quality WHEN NEW.check_name = 'retry_summary' BEGIN SELECT RAISE(ABORT, 'RETRY_SUMMARY_BLOCKED'); END;`);
  db.close();
};

describe("ITERATION 1 — финализация: F1, F2 (аварийный путь)", () => {
  test("F1: ошибка журналирования после commit не перезаписывает SUCCESS", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    const runner = createRunner(store, adapter(fixtures(3)), { pageSize: 100, maxPages: 2 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });
    const original = store.appendEvent.bind(store);
    restores.push(() => { store.appendEvent = original; }); // гарантированное снятие мока (afterEach)
    let injected = false;
    store.appendEvent = ((runId: string, level: "INFO" | "WARN" | "ERROR" | "SUCCESS", message: string): void => {
      if (!injected && message.startsWith("RETRY SUMMARY")) { injected = true; throw new Error("EVENT_LOG_WRITE_FAILED"); }
      original(runId, level, message);
    }) as typeof store.appendEvent;
    await runner.run(id);
    store.appendEvent = original;
    expect(injected).toBe(true);
    expect(store.getJob(id)!.status).toBe("SUCCESS");
    expect(summaryRows(path, id)).toBe(1);
    store.close();
  });

  test("F2/F2a: отказ INSERT summary → нет ложного SUCCESS, нет частичных данных, статус не VERIFYING", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    blockSummaryTrigger(path);
    const runner = createRunner(store, adapter(fixtures(2)), { pageSize: 100, maxPages: 2 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });
    await runner.run(id);
    const job = store.getJob(id)!;
    expect(summaryRows(path, id)).toBe(0);
    expect(job.status).not.toBe("SUCCESS");
    expect(job.status).not.toBe("VERIFYING");
    expect(TERMINAL).toContain(job.status);
    expect(job.errorMessage ?? "").toContain("FINALIZATION_FAILED");
    expect(store.listEvents(id).some((event) => event.message.includes("FINALIZATION FAILED"))).toBe(true);
    store.close();
  });

  test("F2c: после аварийной фиксации очередь не блокируется, повторный запуск не происходит", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    blockSummaryTrigger(path);
    const calls: string[] = [];
    const runner = createRunner(store, adapter(fixtures(2), (stage) => calls.push(stage)), { pageSize: 100, maxPages: 2 });
    const first = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });
    await runner.run(first);
    expect(calls).toEqual(["preflight", "fetch"]);              // ровно одно выполнение
    const second = store.createJobExclusive({ id: "run-next", shopNo: "9108", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 100 });
    expect(second.created).toBe(true);                          // активное задание больше не блокирует очередь
    await runner.run(first);                                    // повторный запуск терминального задания
    expect(calls).toEqual(["preflight", "fetch"]);              // выполнения не повторилось
    expect(summaryRows(path, first)).toBe(0);
    store.close();
  });

  test("F2b: ошибка аварийной фиксации не скрывается и не даёт ложного SUCCESS", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    blockSummaryTrigger(path);
    const originalMark = store.markFinalizationFailed.bind(store);
    store.markFinalizationFailed = (() => ({ status: "PERSISTENCE_UNAVAILABLE", errorCode: "TEST" })) as typeof store.markFinalizationFailed;
    const runner = createRunner(store, adapter(fixtures(1)), { pageSize: 100, maxPages: 2 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });
    await runner.run(id);
    store.markFinalizationFailed = originalMark;
    const job = store.getJob(id)!;
    expect(job.status).not.toBe("SUCCESS");
    expect(summaryRows(path, id)).toBe(0);
    expect(store.listEvents(id).some((event) => event.message.includes("persisted status cannot be guaranteed"))).toBe(true);
    store.close();
  });
});

describe("ITERATION 1.1 — F3: неизменяемость терминального статуса", () => {
  test("F3a/F3d: идентичная повторная финализация идемпотентна", () => {
    const path = tempDb();
    const store = new JobsStore(path);
    store.createJob({ id: "run-a", shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 100 });
    const counters = { loginRetries: 1, metadataRetries: 0, fetchRetries: 2, totalRetries: 3 };
    expect(store.finalizeJob({ runId: "run-a", status: "SUCCESS", errorMessage: null, counters })).toBe("FINALIZED");
    expect(store.finalizeJob({ runId: "run-a", status: "SUCCESS", errorMessage: null, counters })).toBe("JOB_ALREADY_FINALIZED");
    expect(store.getJob("run-a")!.status).toBe("SUCCESS");
    expect(summaryRows(path, "run-a")).toBe(1);
    expect(summaryDetails(path, "run-a")).toMatchObject(counters);
    store.close();
  });

  test("F3b/F3c/F3d: конфликтующие статусы не перезаписывают SUCCESS и прежние counters", () => {
    const path = tempDb();
    const store = new JobsStore(path);
    store.createJob({ id: "run-b", shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 100 });
    const counters = { loginRetries: 0, metadataRetries: 1, fetchRetries: 1, totalRetries: 2 };
    store.finalizeJob({ runId: "run-b", status: "SUCCESS", errorMessage: null, counters });
    expect(store.finalizeJob({ runId: "run-b", status: "PARTIAL", errorMessage: "conflict", counters: { loginRetries: 9, metadataRetries: 9, fetchRetries: 9, totalRetries: 27 } })).toBe("JOB_ALREADY_FINALIZED");
    expect(store.finalizeJob({ runId: "run-b", status: "FAILED", errorMessage: "conflict", counters: { loginRetries: 5, metadataRetries: 5, fetchRetries: 5, totalRetries: 15 } })).toBe("JOB_ALREADY_FINALIZED");
    const job = store.getJob("run-b")!;
    expect(job.status).toBe("SUCCESS");
    expect(job.errorMessage).toBeNull();
    expect(summaryRows(path, "run-b")).toBe(1);
    expect(summaryDetails(path, "run-b")).toMatchObject(counters);
    store.close();
  });

  test("F3e/F3f: терминальное задание не выполняется повторно, два run() дают одно выполнение", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    const calls: string[] = [];
    const slowAdapter = adapter(fixtures(2), (stage) => calls.push(stage));
    const runner = createRunner(store, slowAdapter, { pageSize: 100, maxPages: 2 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });
    await Promise.all([runner.run(id), runner.run(id)]);   // два одновременных запуска одного job
    await pause(30);
    expect(calls.filter((stage) => stage === "preflight").length).toBe(1);
    expect(calls.filter((stage) => stage === "fetch").length).toBe(1);
    expect(summaryRows(path, id)).toBe(1);
    expect(store.getJob(id)!.status).toBe("SUCCESS");
    store.close();
  });
});
