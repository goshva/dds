import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore, type NormalizedObservation } from "../../src/server/shops/jobs-store";
import { createRunner, type SourceAdapter } from "../../src/server/shops/jobs-runner";

const dirs: string[] = [];
function tempDb(): string { const dir = mkdtempSync(join(tmpdir(), "ms3f-")); dirs.push(dir); return join(dir, "t.sqlite"); }
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* БД удерживается */ } } });

function fixtures(count: number): NormalizedObservation[] {
  const base = 1795772773007;
  return Array.from({ length: count }, (_, index) => ({ tsMs: base + index * 1000, tsIso: new Date(base + index * 1000).toISOString(), rowsTotal: 1, metrics: { qty_collected: index, restr_orders: index, was_collected: 1, darkkitchen_ordered: 0 } }));
}
function adapter(list: NormalizedObservation[]): SourceAdapter {
  return {
    async preflight(input) { return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: list.length, uniqueTimestamps: list.length, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] }; },
    async fetch(_input, opts) {
      opts.onPage({ page: 1, rows: list.length });
      return { pages: [{ page: 1, rows: list.length }], rowsReceived: list.length, observations: list, foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: list.length, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0 };
    },
  };
}
const summaryRows = (path: string, runId: string): number => {
  const db = new Database(path, { readonly: true });
  const count = Number((db.query(`SELECT COUNT(*) AS c FROM extraction_quality WHERE run_id = ? AND check_name = 'retry_summary'`).get(runId) as { c: number }).c);
  db.close();
  return count;
};
const summaryDetails = (path: string, runId: string): Record<string, unknown> | null => {
  const db = new Database(path, { readonly: true });
  const row = db.query(`SELECT details FROM extraction_quality WHERE run_id = ? AND check_name = 'retry_summary'`).get(runId) as { details: string } | null;
  db.close();
  return row ? JSON.parse(row.details) as Record<string, unknown> : null;
};

describe("ITERATION 1 — финализация: F1–F3", () => {
  test("F1: ошибка журналирования после commit не перезаписывает SUCCESS", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    const list = fixtures(3);
    const runner = createRunner(store, adapter(list), { pageSize: 100, maxPages: 2 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });

    // Сбой только на информационном событии RETRY SUMMARY (после успешной фиксации транзакции).
    const originalAppend = store.appendEvent.bind(store);
    let injected = false;
    store.appendEvent = ((runId: string, level: "INFO" | "WARN" | "ERROR" | "SUCCESS", message: string): void => {
      if (!injected && message.startsWith("RETRY SUMMARY")) { injected = true; throw new Error("EVENT_LOG_WRITE_FAILED"); }
      originalAppend(runId, level, message);
    }) as typeof store.appendEvent;

    await runner.run(id);
    store.appendEvent = originalAppend;

    const job = store.getJob(id)!;
    expect(injected).toBe(true);
    expect(job.status).toBe("SUCCESS");
    expect(job.status).not.toBe("FAILED");
    expect(summaryRows(path, id)).toBe(1);
    expect(summaryDetails(path, id)).toMatchObject({ runId: id, loginRetries: 0, metadataRetries: 0, fetchRetries: 0, totalRetries: 0 });
    store.close();
  });

  test("F2: отказ SQLite внутри транзакции не даёт ложный SUCCESS и не оставляет частичных данных", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    const raw = new Database(path);
    raw.exec(`CREATE TRIGGER block_retry_summary BEFORE INSERT ON extraction_quality WHEN NEW.check_name = 'retry_summary' BEGIN SELECT RAISE(ABORT, 'RETRY_SUMMARY_BLOCKED'); END;`);
    raw.close();

    const list = fixtures(2);
    const runner = createRunner(store, adapter(list), { pageSize: 100, maxPages: 2 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });
    await runner.run(id);

    const job = store.getJob(id)!;
    expect(job.status).not.toBe("SUCCESS");        // ложного успеха нет
    expect(summaryRows(path, id)).toBe(0);          // частичной записи нет
    const events = store.listEvents(id).map((event) => event.message);
    expect(events.some((message) => message.startsWith("FINALIZE FAILED"))).toBe(true); // ошибка не скрыта
    store.close();
  });

  test("F3: повторная финализация одного runId не создаёт дублей и сохраняет согласованный статус", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    const list = fixtures(2);
    const runner = createRunner(store, adapter(list), { pageSize: 100, maxPages: 2 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 100 });
    await runner.run(id);
    expect(store.getJob(id)!.status).toBe("SUCCESS");

    // Повторная финализация тем же и другим статусом — запись остаётся одна, статус не дублируется.
    store.finalizeJob({ runId: id, status: "SUCCESS", errorMessage: null, counters: { loginRetries: 0, metadataRetries: 0, fetchRetries: 0, totalRetries: 0 } });
    store.finalizeJob({ runId: id, status: "PARTIAL", errorMessage: "re-finalize", counters: { loginRetries: 1, metadataRetries: 1, fetchRetries: 1, totalRetries: 3 } });
    expect(summaryRows(path, id)).toBe(1);
    expect(summaryDetails(path, id)).toMatchObject({ totalRetries: 3, loginRetries: 1, metadataRetries: 1, fetchRetries: 1 });
    store.close();
  });
});
