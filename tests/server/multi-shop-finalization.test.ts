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
function spyMark(store: JobsStore): { count: () => number; restore: () => void } {
  let count = 0;
  const original = store.markFinalizationFailed.bind(store);
  const restore = (): void => { store.markFinalizationFailed = original; };
  restores.push(restore);
  store.markFinalizationFailed = ((...args: Parameters<JobsStore["markFinalizationFailed"]>) => { count++; return original(...args); }) as JobsStore["markFinalizationFailed"];
  return { count: () => count, restore };
}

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
    const spy = spyMark(store);
    store.appendEvent = ((runId: string, level: "INFO" | "WARN" | "ERROR" | "SUCCESS", message: string): void => {
      if (!injected && message.startsWith("RETRY SUMMARY")) { injected = true; throw new Error("EVENT_LOG_WRITE_FAILED"); }
      original(runId, level, message);
    }) as typeof store.appendEvent;
    await runner.run(id);
    store.appendEvent = original;
    expect(injected).toBe(true);
    expect(spy.count()).toBe(0);
    expect(store.getJob(id)!.status).toBe("SUCCESS");
    expect(summaryRows(path, id)).toBe(1);
    store.close();
  });

  test("F2/F2a: отказ INSERT summary → нет ложного SUCCESS, нет частичных данных, статус не VERIFYING", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    blockSummaryTrigger(path);
    const spy = spyMark(store);
    const runner = createRunner(store, adapter(fixtures(2)), { pageSize: 100, maxPages: 2 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });
    await runner.run(id);
    const job = store.getJob(id)!;
    expect(summaryRows(path, id)).toBe(0);
    expect(spy.count()).toBe(1);
    expect(job.status).not.toBe("SUCCESS");
    expect(job.status).not.toBe("VERIFYING");
    expect(TERMINAL).toContain(job.status);
    expect(job.errorMessage ?? "").toContain("FINALIZATION_FAILED");
    expect(store.listEvents(id).some((event) => event.message.includes("FINALIZATION FAILED"))).toBe(true);
    store.close();
  });

  test("F2c: scoped trigger на первый job не мешает второму — второй запускается через runner", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    const calls: string[] = [];
    const runner = createRunner(store, adapter(fixtures(2), (stage) => calls.push(stage)), { pageSize: 100, maxPages: 2 });
    const first = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });
    // Trigger ограничен ТОЛЬКО первым run_id: второй job должен финализироваться штатно.
    const db = new Database(path);
    db.exec(`CREATE TRIGGER IF NOT EXISTS block_first_summary BEFORE INSERT ON extraction_quality WHEN NEW.check_name = 'retry_summary' AND NEW.run_id = '${first}' BEGIN SELECT RAISE(ABORT, 'FIRST_SUMMARY_BLOCKED'); END;`);
    db.close();
    const spy = spyMark(store);
    await runner.run(first);
    expect(store.getJob(first)!.status).toBe("FAILED");     // аварийный путь первого job
    expect(summaryRows(path, first)).toBe(0);               // штатной summary у первого нет
    expect(spy.count()).toBe(1);
    const callsAfterFirst = calls.length;
    const second = store.createJobExclusive({ id: "run-next", shopNo: "9108", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 100 });
    expect(second.created).toBe(true);                      // активное задание больше не блокирует очередь
    await runner.run("run-next");                           // именно второй job, не повтор первого
    expect(store.getJob("run-next")!.status).toBe("SUCCESS");
    expect(summaryRows(path, "run-next")).toBe(1);
    expect(calls.length).toBeGreaterThan(callsAfterFirst);   // adapter реально вызван для второго job
    expect(calls.slice(callsAfterFirst)).toEqual(["preflight", "fetch"]);
    store.close();
  });

  test("F2d: повторный run терминального FAILED не трогает adapter и fallback", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    blockSummaryTrigger(path);
    const calls: string[] = [];
    const runner = createRunner(store, adapter(fixtures(1), (stage) => calls.push(stage)), { pageSize: 100, maxPages: 2 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });
    const spy = spyMark(store);
    await runner.run(id);
    expect(store.getJob(id)!.status).toBe("FAILED");        // аварийный путь через fallback
    const snapshot = { calls: calls.length, marks: spy.count() };
    expect(snapshot.calls).toBe(2);                          // preflight + fetch один раз
    expect(snapshot.marks).toBe(1);                          // fallback вызван один раз
    await runner.run(id);                                    // повторный запуск уже терминального задания
    expect(store.getJob(id)!.status).toBe("FAILED");
    expect(calls.length).toBe(snapshot.calls);               // adapter больше не вызывался
    expect(spy.count()).toBe(snapshot.marks);                // повторного fallback нет
    expect(summaryRows(path, id)).toBe(0);                   // summary не появилась
    store.close();
  });

  test("F2b: ошибка аварийной фиксации не скрывается и не даёт ложного SUCCESS", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    blockSummaryTrigger(path);
    let markCalls = 0;
    const originalMark = store.markFinalizationFailed.bind(store);
    restores.push(() => { store.markFinalizationFailed = originalMark; });
    store.markFinalizationFailed = (() => { markCalls++; return { status: "PERSISTENCE_UNAVAILABLE", errorCode: "TEST" }; }) as typeof store.markFinalizationFailed;
    const runner = createRunner(store, adapter(fixtures(1)), { pageSize: 100, maxPages: 2 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });
    await runner.run(id);
    const errors = runner.finalizationErrors();
    expect(markCalls).toBe(1);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join(" | ")).toContain("persisted status cannot be guaranteed");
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

  test("F3e/F3f: deferred gate — два run() дают одно выполнение, третий run после терминала не вызывает adapter", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    const calls: string[] = [];
    let entered!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const gatePromise = new Promise<void>((resolve) => { release = resolve; });
    let gateUsed = false;
    const gatedAdapter: SourceAdapter = {
      async preflight(input) {
        calls.push("preflight");
        if (!gateUsed) { gateUsed = true; entered(); await gatePromise; }   // явная синхронизация вместо pause
        return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: 2, uniqueTimestamps: 2, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] };
      },
      async fetch(_input, opts) {
        calls.push("fetch");
        opts.onPage({ page: 1, rows: 2 });
        return { pages: [{ page: 1, rows: 2 }], rowsReceived: 2, observations: fixtures(2), foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: 2, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0 };
      },
    };
    const runner = createRunner(store, gatedAdapter, { pageSize: 100, maxPages: 2 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });
    try {
      const first = runner.run(id);
      await enteredPromise;                                 // первый запуск вошёл в preflight и ждёт gate
      const second = runner.run(id);                        // второй запуск, пока gate закрыт
      release();
      await Promise.all([first, second]);
    } finally {
      release();                                            // защита от зависания при падении assert
    }
    expect(calls.filter((stage) => stage === "preflight").length).toBe(1);
    expect(calls.filter((stage) => stage === "fetch").length).toBe(1);
    expect(summaryRows(path, id)).toBe(1);
    expect(store.getJob(id)!.status).toBe("SUCCESS");
    await runner.run(id);                                   // третий запуск уже после терминала
    expect(calls.filter((stage) => stage === "preflight").length).toBe(1);
    expect(calls.filter((stage) => stage === "fetch").length).toBe(1);
    store.close();
  });

  test("F3g: UPDATE changes === 0 → FINALIZATION_UPDATE_NO_CHANGES и полный rollback", () => {
    const path = tempDb();
    const store = new JobsStore(path);
    const runId = "ignore-target-finalization";
    store.createJob({ id: runId, shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 100 });
    // Триггер подавляет только перевод ЭТОГО job в SUCCESS: UPDATE «проходит», но строка не меняется.
    const db = new Database(path);
    db.exec(`CREATE TRIGGER IF NOT EXISTS ignore_target_finalization BEFORE UPDATE ON extraction_jobs WHEN OLD.id = '${runId}' AND NEW.status = 'SUCCESS' BEGIN SELECT RAISE(IGNORE); END;`);
    db.close();
    let thrown: unknown = null;
    try {
      store.finalizeJob({ runId, status: "SUCCESS", errorMessage: null, counters: { loginRetries: 0, metadataRetries: 1, fetchRetries: 0, totalRetries: 1 } });
    } catch (error) {
      thrown = error;
    }
    const job = store.getJob(runId)!;
    expect(thrown).not.toBeNull();                                  // не «тихий» SUCCESS
    expect(String((thrown as Error).message)).toContain("FINALIZATION_UPDATE_NO_CHANGES");
    expect(job.status).toBe("QUEUED");                              // статус не изменился
    expect(summaryRows(path, runId)).toBe(0);                       // INSERT summary откатился
    expect(job.errorMessage ?? "").not.toContain("FINALIZED");      // ложного терминального текста нет
    store.close();
  });
});
