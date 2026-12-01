import type { JobsStore } from "./jobs-store";
import type { FetchResult } from "./jobs-runner";
import { metricObservationHash, type MetricObservation } from "./metric-observations";

export interface MetricStageInput {
  store: JobsStore;
  jobId: string;
  shopNo: string;
  fetched: FetchResult;
  requestedFrom: string | null;
  requestedTo: string | null;
}

export interface MetricStageOutcome {
  status: "SUCCESS" | "PARTIAL" | "FAILED" | "NO_DATA";
  verifyResult: string;
  observationsCount: number;
  inserted: number;
  failedMandatory: string[];
}

/**
 * Stage 2B.2: запись, независимая сверка и quality дневных наблюдений Saved Metric.
 * Значение сохраняется как получено — повторная агрегация запрещена (canonicalOperation = NONE).
 */
export function runMetricStages(input: MetricStageInput): MetricStageOutcome {
  const { store, jobId, shopNo, fetched } = input;
  const observations: MetricObservation[] = fetched.metricObservations ?? [];
  store.updateJob(jobId, { status: "SAVING" });
  store.appendEvent(jobId, "INFO", "SQLITE SAVE: STARTED");
  const inserted = store.saveMetricObservations(jobId, shopNo, observations);
  store.appendEvent(jobId, "SUCCESS", `SQLITE INSERTED: ${inserted}`);
  store.updateJob(jobId, { observationsCount: observations.length });
  store.updateJob(jobId, { status: "VERIFYING" });
  const uniqueHashes = new Set(observations.map((observation) => metricObservationHash(jobId, shopNo, observation)));
  const verify = store.verifyMetricObservations(jobId, shopNo, {
    rowsReceived: fetched.rowsReceived,
    foreignRecords: fetched.foreignRecords,
    invalidOrRejectedRows: fetched.invalidOrRejectedRows,
    normalized: observations.length,
    droppedDuplicates: fetched.droppedDuplicates,
    requestedFrom: input.requestedFrom,
    requestedTo: input.requestedTo,
    expectedHashes: [...uniqueHashes],
  });
  store.appendEvent(jobId, verify.result === "SQLITE_VERIFY_PASS" ? "SUCCESS" : "ERROR", `SQLITE VERIFY: ${verify.result} stored=${verify.stored} readBack=${verify.readBack} foreign=${verify.sqliteForeign} duplicates=${verify.sqliteDuplicates} balance=${verify.balanceOk} bounds=${verify.boundsWithinRange}`);
  // Обязательные проверки качества: провал любой из них запрещает SUCCESS (технический результат не маскирует дефект).
  const mandatory: Record<string, boolean> = {
    counts_match: verify.countsMatch,
    row_balance: verify.balanceOk,
    hash_set: verify.hashSetMatches,
    time_bounds: verify.boundsWithinRange,
    duplicate_dates: fetched.droppedDuplicates === 0,
    timestamps_valid: fetched.invalidTimestamps === 0 && fetched.missingTimestamps === 0,
    timestamps_in_period: (fetched.outOfPeriodTimestamps ?? 0) === 0,
    pagination_complete: fetched.paginationComplete,
  };
  const failedMandatory = Object.entries(mandatory).filter(([, passed]) => !passed).map(([name]) => name);
  store.saveQuality(jobId, [
    { name: "counts_match", status: verify.countsMatch ? "PASS" : "FAIL", expected: observations.length, actual: verify.stored },
    { name: "row_balance", status: verify.balanceOk ? "PASS" : "FAIL", expected: fetched.rowsReceived, actual: fetched.foreignRecords + fetched.invalidOrRejectedRows + observations.length + fetched.droppedDuplicates },
    { name: "hash_set", status: verify.hashSetMatches ? "PASS" : "FAIL", expected: observations.length, actual: verify.stored, details: { missingHashes: verify.missingHashes, extraHashes: verify.extraHashes, recomputedMismatches: verify.recomputedMismatches } },
    { name: "verification", status: verify.result, expected: null, actual: null, details: verify },
    { name: "time_bounds", status: verify.boundsWithinRange ? "PASS" : "FAIL", expected: `${input.requestedFrom ?? "—"}..${input.requestedTo ?? "—"}`, actual: `${verify.firstDate ?? "—"}..${verify.lastDate ?? "—"}` },
    { name: "daily_grain", status: fetched.paginationComplete ? "PASS" : "PARTIAL", expected: "date_supply/P1D", actual: `${observations.length} дневных наблюдений` },
    { name: "duplicate_dates", status: fetched.droppedDuplicates === 0 ? "PASS" : "FAIL", expected: 0, actual: fetched.droppedDuplicates },
    { name: "null_values", status: "INFO", expected: 0, actual: observations.filter((observation) => observation.value === null).length },
    { name: "pagination_complete", status: fetched.paginationComplete ? "PASS" : "PARTIAL", expected: true, actual: fetched.paginationComplete },
    { name: "mandatory_checks", status: failedMandatory.length === 0 ? "PASS" : "FAIL", expected: [], actual: failedMandatory },
    { name: "retries", status: "INFO", expected: 0, actual: fetched.retries, details: { runId: jobId } },
  ]);
  const status: MetricStageOutcome["status"] = observations.length === 0
    ? "NO_DATA"
    : failedMandatory.length > 0
      ? "FAILED"
      : "SUCCESS";
  return { status, verifyResult: verify.result, observationsCount: observations.length, inserted, failedMandatory };
}
