import type { JobsStore } from "./jobs-store";
import type { RetryCounters } from "./retry-context";
import { FinalizationError } from "./jobs-finalize";

export interface FinalizerOptions {
  store: JobsStore;
  jobId: string;
  counters: RetryCounters;
  errors: string[];
  state: { finalized: boolean };
}

/** Финализация задания: штатная транзакция, аварийный fallback, диагностика и best-effort журналирование. */
export function createFinalizer(options: FinalizerOptions): (status: "SUCCESS" | "PARTIAL" | "NO_DATA" | "FAILED" | "CANCELLED" | "INTERRUPTED", errorMessage?: string) => void {
  const { store, jobId, counters, errors, state } = options;
  return (status, errorMessage) => {
    if (state.finalized) return;
    let outcome: "FINALIZED" | "JOB_ALREADY_FINALIZED" | "UNKNOWN_JOB" = "UNKNOWN_JOB";
    try {
      outcome = store.finalizeJob({ runId: jobId, status, errorMessage: errorMessage ?? null, counters });
    } catch (error) {
      // Аварийный путь: штатная транзакция не состоялась — best-effort FAILED, фиктивная summary не создаётся.
      const mark = store.markFinalizationFailed(jobId, "RETRY_SUMMARY_PERSISTENCE_ERROR");
      if (mark.status === "FAILED_MARKED" || mark.status === "ALREADY_TERMINAL") state.finalized = true;
      const diagnostic = mark.status === "PERSISTENCE_UNAVAILABLE"
        ? `runId=${jobId} stage=${status} finalization failed: persisted status cannot be guaranteed (${mark.errorCode})`
        : `runId=${jobId} stage=${status} finalization failed: emergency=${mark.status}`;
      errors.push(diagnostic);
      try { store.appendEvent(jobId, "ERROR", diagnostic.slice(0, 240)); } catch { /* журнал недоступен */ }
      throw new FinalizationError(diagnostic);
    }
    if (outcome === "UNKNOWN_JOB") {
      const diagnostic = `runId=${jobId} stage=${status} finalization failed: UNKNOWN_JOB`;
      errors.push(diagnostic);
      throw new FinalizationError(diagnostic);
    }
    if (outcome === "JOB_ALREADY_FINALIZED") {
      // Терминальный статус неизменяем: сверяем фактическое состояние с запрошенным, ложный TASK SUCCESS запрещён.
      state.finalized = true;
      const actual = store.getJob(jobId)?.status ?? "unknown";
      if (actual !== status) {
        const conflict = `runId=${jobId} requested=${status} actual=${actual} finalization conflict: TASK SUCCESS не публикуется`;
        errors.push(conflict);
        throw new FinalizationError(conflict);
      }
      try { store.appendEvent(jobId, "WARN", `FINALIZE SKIPPED: задание уже терминально (${actual})`); } catch { /* журнал недоступен */ }
      return;
    }
    state.finalized = true;
    try {
      store.appendEvent(jobId, "INFO", `RETRY SUMMARY login=${counters.loginRetries} metadata=${counters.metadataRetries} fetch=${counters.fetchRetries} total=${counters.totalRetries}`);
    } catch (eventError) {
      try { store.appendEvent(jobId, "WARN", `RETRY SUMMARY EVENT FAILED: ${String((eventError as Error).message).slice(0, 120)}`); } catch { /* журнал недоступен */ }
    }
  };
}