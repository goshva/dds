import type { JobsStore, NormalizedObservation } from "./jobs-store";
import { normalizeObservation, observationHash } from "./jobs-schema";
/** Ошибка финализации: терминальный статус не удалось зафиксировать штатным путём. */
export class FinalizationError extends Error {
  constructor(message: string) { super(message); this.name = "FinalizationError"; }
}
import { createRetryContext, type RetryContext, type RetryEvent } from "./retry-context";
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
  droppedDuplicates: number;
  invalidTimestamps: number;
  missingTimestamps: number;
  invalidOrRejectedRows: number;
  loginRetries?: number;
  metadataRetries?: number;
  fetchRetries?: number;
}
export type { RetryEvent } from "./retry-context";
/** Адаптер источника: реальная реализация использует Superset Chart API; тесты подставляют мок. */
export interface SourceAdapter {
  preflight(input: PreflightInput, options?: { runId?: string; onRetry?: (event: RetryEvent) => void; retryContext?: RetryContext }): Promise<PreflightReport>;
  fetch(input: PreflightInput, options: { pageSize: number; maxPages: number; onPage: (page: PageResult) => void; isCancelled?: () => boolean; runId?: string; onRetry?: (event: RetryEvent) => void; retryContext?: RetryContext }): Promise<FetchResult>;
}
export interface RunOptions { pageSize: number; maxPages: number }
export interface Runner {
  createJob(input: PreflightInput & { pageSize: number }): string;
  createJobId(): string;
  run(jobId: string): Promise<void>;
  cancel(jobId: string): boolean;
  finalizationErrors(): string[];
  pending(): number;
}
const ACTIVE_STATUSES = ["QUEUED", "PREFLIGHT", "RUNNING", "NORMALIZING", "SAVING", "VERIFYING"];
export class CancelledError extends Error {
  constructor() { super("JOB_CANCELLED"); this.name = "CancelledError"; }
}
/** Последовательный исполнитель: concurrency = 1; отмена проверяется на каждой стадии и на каждой странице. */
export function createRunner(store: JobsStore, adapter: SourceAdapter, options: RunOptions): Runner {
  let chain: Promise<void> = Promise.resolve();
  let queued = 0;
  const finalizationErrors: string[] = [];
  const cancelled = new Set<string>();
  function isCancelled(jobId: string): boolean { return cancelled.has(jobId); }
  function assertActive(jobId: string, stage: string): void {
    const job = store.getJob(jobId);
    if (isCancelled(jobId) || !job || !ACTIVE_STATUSES.includes(job.status)) {
      store.appendEvent(jobId, "WARN", `TASK CANCELLED: остановка на стадии ${stage}, дальнейшая обработка и запись не выполняются`);
      throw new CancelledError();
    }
  }
  return {
    createJobId() { return `ms3-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; },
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
        try { await execute(jobId); }
        catch { /* терминальный статус уже записан */ }
        finally { queued--; }
      });
      return chain;
    },
    cancel(jobId) {
      const job = store.getJob(jobId);
      if (!job || !ACTIVE_STATUSES.includes(job.status)) return false;
      cancelled.add(jobId);
      store.appendEvent(jobId, "WARN", `CANCELLATION REQUESTED (стадия ${job.status})`);
      return true;
    },
    pending() { return queued; },
    finalizationErrors: () => [...finalizationErrors],
  };
  async function execute(jobId: string): Promise<void> {
    const job = store.getJob(jobId);
    if (!job) return;
    const context = createRetryContext(jobId, (event) => store.appendEvent(jobId, "WARN", `RETRY ${event.stage} attempt=${event.attempt}${event.status === undefined ? "" : ` status=${event.status}`}`));
    let finalized = false;
    const finalize = (status: "SUCCESS" | "PARTIAL" | "NO_DATA" | "FAILED" | "CANCELLED" | "INTERRUPTED", errorMessage?: string): void => {
      if (finalized) return;
      let outcome: "FINALIZED" | "JOB_ALREADY_FINALIZED" | "UNKNOWN_JOB" = "UNKNOWN_JOB";
      try {
        outcome = store.finalizeJob({ runId: jobId, status, errorMessage: errorMessage ?? null, counters: context.counters });
      } catch (error) {
        const mark = store.markFinalizationFailed(jobId, "RETRY_SUMMARY_PERSISTENCE_ERROR");
        if (mark.status === "FAILED_MARKED" || mark.status === "ALREADY_TERMINAL") finalized = true;
        const diagnostic = mark.status === "PERSISTENCE_UNAVAILABLE"
          ? `runId=${jobId} stage=${status} finalization failed: persisted status cannot be guaranteed (${mark.errorCode})`
          : `runId=${jobId} stage=${status} finalization failed: emergency=${mark.status}`;
        finalizationErrors.push(diagnostic);
        try { store.appendEvent(jobId, "ERROR", diagnostic.slice(0, 240)); } catch { /* журнал недоступен */ }
        throw new FinalizationError(diagnostic);
      }
      if (outcome === "UNKNOWN_JOB") {
        const diagnostic = `runId=${jobId} stage=${status} finalization failed: UNKNOWN_JOB`;
        finalizationErrors.push(diagnostic);
        throw new FinalizationError(diagnostic);
      }
      if (outcome === "JOB_ALREADY_FINALIZED") {
        finalized = true;
        try { store.appendEvent(jobId, "WARN", `FINALIZE SKIPPED: задание уже терминально (${store.getJob(jobId)?.status ?? "unknown"})`); } catch { /* журнал недоступен */ }
        return;
      }
      finalized = true;
      try {
        store.appendEvent(jobId, "INFO", `RETRY SUMMARY login=${context.counters.loginRetries} metadata=${context.counters.metadataRetries} fetch=${context.counters.fetchRetries} total=${context.counters.totalRetries}`);
      } catch (eventError) {
        try { store.appendEvent(jobId, "WARN", `RETRY SUMMARY EVENT FAILED: ${String((eventError as Error).message).slice(0, 120)}`); } catch { /* журнал недоступен */ }
      }
    };    const input: PreflightInput = { shopNo: job.shopNo, datasetId: job.datasetId, from: job.requestedFrom, to: job.requestedTo };
    if (["SUCCESS", "PARTIAL", "NO_DATA", "FAILED", "CANCELLED", "INTERRUPTED"].includes(job.status)) { store.appendEvent(jobId, "INFO", `TASK SKIPPED: уже терминально (${job.status})`); return; }
    if (isCancelled(jobId)) { store.appendEvent(jobId, "INFO", "TASK SKIPPED: отменено до начала выполнения"); finalize("CANCELLED", "cancelled before start"); return; }
    try {
      store.updateJob(jobId, { status: "PREFLIGHT", startedAt: new Date().toISOString() });
      store.appendEvent(jobId, "INFO", "PREFLIGHT: START");
      const report = await adapter.preflight(input, { retryContext: context });
      assertActive(jobId, "PREFLIGHT");
      store.appendEvent(jobId, report.sourceAvailable ? "SUCCESS" : "WARN", `PREFLIGHT: ${report.sourceAvailable ? "OK" : "SOURCE UNAVAILABLE"} totalRows=${report.totalRawRows} marks=${report.uniqueTimestamps}`);
      if (!report.sourceAvailable) { finalize("FAILED", "SOURCE_NOT_AVAILABLE"); store.appendEvent(jobId, "ERROR", "SOURCE_NOT_AVAILABLE"); return; }
      store.updateJob(jobId, { status: "RUNNING" });
      const fetched = await adapter.fetch(input, {
        pageSize: job.pageSize,
        maxPages: options.maxPages,
        retryContext: context,
        isCancelled: () => isCancelled(jobId),
        onPage: (page) => { if (isCancelled(jobId)) throw new CancelledError(); store.appendEvent(jobId, "INFO", `PAGE ${page.page}: ${page.rows} ROWS`); },
      });
      assertActive(jobId, "FETCH");
      store.appendEvent(jobId, "INFO", `RAW ROWS: ${fetched.rowsReceived}; повторов: ${fetched.retries}`);
      store.updateJob(jobId, { rowsReceived: fetched.rowsReceived, pagesCount: fetched.pages.length });
      store.updateJob(jobId, { status: "NORMALIZING" });
      store.appendEvent(jobId, fetched.foreignRecords === 0 ? "SUCCESS" : "ERROR", `ISOLATION CHECK: ${fetched.foreignRecords === 0 ? "PASS" : `FAIL (${fetched.foreignRecords})`}`);
      if (fetched.foreignRecords > 0) { finalize("FAILED", "MIXED_DATA"); return; }
      store.appendEvent(jobId, "INFO", `NORMALIZED: ${fetched.observations.length}; дублей отброшено: ${fetched.droppedDuplicates}; меток invalid/missing: ${fetched.invalidTimestamps}/${fetched.missingTimestamps}`);
      assertActive(jobId, "NORMALIZING");
      store.updateJob(jobId, { status: "SAVING" });
      store.appendEvent(jobId, "INFO", "SQLITE SAVE: STARTED");
      const inserted = store.saveObservations(jobId, job.shopNo, fetched.observations);
      store.appendEvent(jobId, "SUCCESS", `SQLITE INSERTED: ${inserted}`);
      store.updateJob(jobId, { observationsCount: fetched.observations.length });
      assertActive(jobId, "SAVING");
      store.updateJob(jobId, { status: "VERIFYING" });
      const uniqueHashes = new Set(fetched.observations.map((observation) => observationHash(jobId, job.shopNo, observation)));
      const verify = store.verifyStorage(jobId, job.shopNo, {
        rowsReceived: fetched.rowsReceived,
        foreignRecords: fetched.foreignRecords,
        invalidOrRejectedRows: fetched.invalidOrRejectedRows,
        normalized: fetched.observations.length,
        uniqueObservations: uniqueHashes.size,
        droppedDuplicates: fetched.droppedDuplicates,
        written: inserted,
        requestedFrom: job.requestedFrom,
        requestedTo: job.requestedTo,
        expectedHashes: [...uniqueHashes],
      });
      store.appendEvent(jobId, verify.result === "SQLITE_VERIFY_PASS" ? "SUCCESS" : verify.result === "VERIFICATION_INCOMPLETE" ? "WARN" : "ERROR", `SQLITE VERIFY: ${verify.result} stored=${verify.stored} readBack=${verify.readBack} foreign=${verify.sqliteForeign} duplicates=${verify.sqliteDuplicates} balance=${verify.balanceOk} bounds=${verify.boundsWithinRange}`);
      store.saveQuality(jobId, [
        { name: "counts_match", status: verify.countsMatch ? "PASS" : "FAIL", expected: fetched.observations.length, actual: verify.stored },
        { name: "row_balance", status: verify.balanceOk ? "PASS" : "FAIL", expected: fetched.rowsReceived, actual: fetched.foreignRecords + fetched.invalidOrRejectedRows + fetched.observations.length + fetched.droppedDuplicates },
        { name: "hash_set", status: verify.hashSetMatches ? "PASS" : "FAIL", expected: fetched.observations.length, actual: verify.sqliteUniqueHashes, details: { missingHashes: verify.missingHashes, extraHashes: verify.extraHashes } },
        { name: "verification", status: verify.result, expected: null, actual: null, details: verify },
        { name: "time_bounds", status: verify.boundsWithinRange ? "PASS" : "FAIL", expected: `${job.requestedFrom ?? "—"}..${job.requestedTo ?? "—"}`, actual: `${verify.firstTs ?? "—"}..${verify.lastTs ?? "—"}` },
        { name: "timestamps_valid", status: fetched.invalidTimestamps === 0 && fetched.missingTimestamps === 0 ? "PASS" : "FAIL", expected: 0, actual: fetched.invalidTimestamps + fetched.missingTimestamps },
        { name: "counts_consistent", status: fetched.countsConsistent ? "PASS" : "WARN", expected: fetched.uniqueTimestamps, actual: fetched.observations.length },
        { name: "pagination_complete", status: fetched.paginationComplete ? "PASS" : "PARTIAL", expected: true, actual: fetched.paginationComplete },
        { name: "retries", status: "INFO", expected: 0, actual: fetched.retries, details: { loginRetries: fetched.loginRetries ?? 0, metadataRetries: fetched.metadataRetries ?? 0, fetchRetries: fetched.fetchRetries ?? 0, runId: jobId } },
      ]);
      const timestampsOk = fetched.invalidTimestamps === 0 && fetched.missingTimestamps === 0;
      const status = fetched.observations.length === 0 ? "NO_DATA" : verify.result === "SQLITE_VERIFY_PASS" && fetched.countsConsistent && fetched.paginationComplete && timestampsOk ? "SUCCESS" : "PARTIAL";
      finalize(status);
      store.appendEvent(jobId, status === "SUCCESS" ? "SUCCESS" : "WARN", `TASK ${status}${status === "PARTIAL" ? ` (verify=${verify.result})` : ""}`);
    } catch (error) {
      if (error instanceof CancelledError) { finalize("CANCELLED", "cancelled during execution"); return; }
      const message = String((error as Error).message ?? error).slice(0, 300);
      finalize("FAILED", message);
      store.appendEvent(jobId, "ERROR", `TASK FAILED: ${message}`);
    }
  }
}
