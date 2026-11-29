import type { JobsStore, NormalizedObservation } from "./jobs-store";

export interface PreflightInput { shopNo: string; datasetId: number; from: string | null; to: string | null }

export interface PreflightReport {
  shopNo: string;
  datasetId: number;
  sourceAvailable: boolean;
  totalRawRows: number;
  uniqueTimestamps: number;
  firstTs: string | null;
  lastTs: string | null;
  fieldsAvailable: string[];
  warnings: string[];
}

export interface PageResult { page: number; rows: number; }

export interface FetchResult {
  pages: PageResult[];
  rowsReceived: number;
  observations: NormalizedObservation[];
  foreignRecords: number;
  retries: number;
  paginationComplete: boolean;
  countsConsistent: boolean;
  uniqueTimestamps: number;
}

/** Адаптер источника: реальная реализация использует Superset Chart API; тесты подставляют мок. */
export interface SourceAdapter {
  preflight(input: PreflightInput): Promise<PreflightReport>;
  fetch(input: PreflightInput, options: { pageSize: number; maxPages: number; onPage: (page: PageResult) => void }): Promise<FetchResult>;
}

export interface RunOptions { pageSize: number; maxPages: number }

export interface Runner {
  createJob(input: PreflightInput & { pageSize: number }): string;
  run(jobId: string): Promise<void>;
  cancel(jobId: string): boolean;
  pending(): number;
}

/** Последовательный исполнитель: concurrency = 1 (очередь промисов), длительная работа не блокирует HTTP. */
export function createRunner(store: JobsStore, adapter: SourceAdapter, options: RunOptions): Runner {
  let chain: Promise<void> = Promise.resolve();
  let queued = 0;
  const cancelled = new Set<string>();

  return {
    createJob(input) {
      const id = `ms3-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      store.createJob({ id, shopNo: input.shopNo, datasetId: input.datasetId, requestedFrom: input.from, requestedTo: input.to, pageSize: input.pageSize });
      store.appendEvent(id, "INFO", `TASK CREATED shopno=${input.shopNo} dataset=${input.datasetId}`);
      store.appendEvent(id, "INFO", `PERIOD ${input.from ?? "auto"}..${input.to ?? "auto"} pageSize=${input.pageSize}`);
      return id;
    },

    run(jobId) {
      queued++;
      chain = chain.then(async () => {
        try { await execute(jobId); } finally { queued--; }
      }).catch(() => { queued--; });
      return chain;
    },

    cancel(jobId) {
      const job = store.getJob(jobId);
      if (!job || ["SUCCESS", "PARTIAL", "FAILED", "NO_DATA", "CANCELLED", "INTERRUPTED"].includes(job.status)) return false;
      cancelled.add(jobId);
      store.updateJob(jobId, { status: "CANCELLED", finishedAt: new Date().toISOString() });
      store.appendEvent(jobId, "WARN", "TASK CANCELLED by user");
      return true;
    },

    pending() { return queued; },
  };

  async function execute(jobId: string): Promise<void> {
    const job = store.getJob(jobId);
    if (!job) return;
    const input: PreflightInput = { shopNo: job.shopNo, datasetId: job.datasetId, from: job.requestedFrom, to: job.requestedTo };
    store.updateJob(jobId, { status: "PREFLIGHT", startedAt: new Date().toISOString() });
    store.appendEvent(jobId, "INFO", "PREFLIGHT: START");
    try {
      const report = await adapter.preflight(input);
      store.appendEvent(jobId, report.sourceAvailable ? "SUCCESS" : "WARN", `PREFLIGHT: ${report.sourceAvailable ? "OK" : "SOURCE UNAVAILABLE"} totalRows=${report.totalRawRows} marks=${report.uniqueTimestamps}`);
      if (!report.sourceAvailable) { store.updateJob(jobId, { status: "FAILED", finishedAt: new Date().toISOString(), errorMessage: "SOURCE_NOT_AVAILABLE" }); store.appendEvent(jobId, "ERROR", "SOURCE_NOT_AVAILABLE"); return; }

      store.updateJob(jobId, { status: "RUNNING" });
      const fetched = await adapter.fetch(input, {
        pageSize: job.pageSize,
        maxPages: options.maxPages,
        onPage: (page) => store.appendEvent(jobId, "INFO", `PAGE ${page.page}: ${page.rows} ROWS`),
      });
      store.appendEvent(jobId, "INFO", `RAW ROWS: ${fetched.rowsReceived}`);
      store.updateJob(jobId, { rowsReceived: fetched.rowsReceived, pagesCount: fetched.pages.length });

      if (cancelled.has(jobId)) { store.appendEvent(jobId, "WARN", "TASK CANCELLED mid-run"); return; }

      store.updateJob(jobId, { status: "NORMALIZING" });
      store.appendEvent(jobId, fetched.foreignRecords === 0 ? "SUCCESS" : "ERROR", `ISOLATION CHECK: ${fetched.foreignRecords === 0 ? "PASS" : `FAIL (${fetched.foreignRecords} чужих записей)`}`);
      if (fetched.foreignRecords > 0) { store.updateJob(jobId, { status: "FAILED", finishedAt: new Date().toISOString(), errorMessage: "MIXED_DATA" }); return; }
      store.appendEvent(jobId, "INFO", `NORMALIZED: ${fetched.observations.length}`);

      store.updateJob(jobId, { status: "SAVING" });
      store.appendEvent(jobId, "INFO", "SQLITE SAVE: STARTED");
      const inserted = store.saveObservations(jobId, job.shopNo, fetched.observations);
      store.appendEvent(jobId, "SUCCESS", `SQLITE INSERTED: ${inserted}`);
      store.updateJob(jobId, { observationsCount: inserted });

      store.updateJob(jobId, { status: "VERIFYING" });
      const verify = store.verifyStorage(jobId, job.shopNo, inserted);
      store.appendEvent(jobId, verify.result === "SQLITE_VERIFY_PASS" ? "SUCCESS" : "ERROR", `SQLITE VERIFY: ${verify.result} stored=${verify.stored} foreign=${verify.foreignRecords} duplicates=${verify.duplicates}`);
      store.saveQuality(jobId, [
        { name: "counts_match", status: verify.countsMatch ? "PASS" : "FAIL", expected: inserted, actual: verify.stored },
        { name: "shop_isolation", status: verify.foreignRecords === 0 ? "PASS" : "FAIL", expected: 0, actual: verify.foreignRecords },
        { name: "no_duplicates", status: verify.duplicates === 0 ? "PASS" : "FAIL", expected: 0, actual: verify.duplicates },
        { name: "counts_consistent", status: fetched.countsConsistent ? "PASS" : "WARN", expected: fetched.uniqueTimestamps, actual: fetched.observations.length },
        { name: "pagination_complete", status: fetched.paginationComplete ? "PASS" : "PARTIAL", expected: true, actual: fetched.paginationComplete },
      ]);

      const status = inserted === 0 ? "NO_DATA" : verify.countsMatch && fetched.countsConsistent && fetched.paginationComplete ? "SUCCESS" : "PARTIAL";
      store.updateJob(jobId, { status, finishedAt: new Date().toISOString() });
      store.appendEvent(jobId, status === "SUCCESS" ? "SUCCESS" : "WARN", `TASK ${status}`);
    } catch (error) {
      const message = String((error as Error).message ?? error).slice(0, 300);
      store.updateJob(jobId, { status: "FAILED", finishedAt: new Date().toISOString(), errorMessage: message });
      store.appendEvent(jobId, "ERROR", `TASK FAILED: ${message}`);
    }
  }
}
