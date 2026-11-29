import type { Database } from "bun:sqlite";
import type { JobStatus } from "./jobs-schema";

export const TERMINAL_STATUSES: JobStatus[] = ["SUCCESS", "PARTIAL", "NO_DATA", "FAILED", "CANCELLED", "INTERRUPTED"];

export interface RetryCountersShape { loginRetries: number; metadataRetries: number; fetchRetries: number; totalRetries: number }

export type FinalizeOutcome = "FINALIZED" | "JOB_ALREADY_FINALIZED" | "UNKNOWN_JOB";

/** Аварийная фиксация различает отсутствие задания, уже терминальный статус и недоступность хранилища. */
export type FailureMarkResult =
  | { status: "FAILED_MARKED" }
  | { status: "ALREADY_TERMINAL"; jobStatus: JobStatus }
  | { status: "UNKNOWN_JOB" }
  | { status: "PERSISTENCE_UNAVAILABLE"; errorCode: string };

/** Штатная финализация: проверка терминальности, summary и статус — в одной транзакции. */
export function finalizeJobInDb(db: Database, input: { runId: string; status: JobStatus; errorMessage: string | null; counters: RetryCountersShape }): FinalizeOutcome {
  let outcome: FinalizeOutcome = "UNKNOWN_JOB";
  try {
    db.transaction(() => {
      const row = db.query(`SELECT status FROM extraction_jobs WHERE id = ?`).get(input.runId) as { status: string } | null;
      if (!row) { outcome = "UNKNOWN_JOB"; return; }
      if (TERMINAL_STATUSES.includes(row.status as JobStatus)) { outcome = "JOB_ALREADY_FINALIZED"; return; }
      db.query(`DELETE FROM extraction_quality WHERE run_id = ? AND check_name = 'retry_summary'`).run(input.runId);
      db.query(`INSERT INTO extraction_quality (run_id, check_name, status, expected_value, actual_value, details, created_at) VALUES (?, 'retry_summary', 'INFO', NULL, ?, ?, ?)`)
        .run(input.runId, String(input.counters.totalRetries), JSON.stringify({ runId: input.runId, ...input.counters }), new Date().toISOString());
      const update = db.query(`UPDATE extraction_jobs SET status = ?, finished_at = ?, error_message = ? WHERE id = ? AND status NOT IN (${TERMINAL_STATUSES.map(() => "?").join(", ")})`)
        .run(input.status, new Date().toISOString(), input.errorMessage, input.runId, ...TERMINAL_STATUSES);
      // UPDATE обязан реально изменить строку: иначе транзакция откатывается и ложная summary не остаётся.
      if (Number(update.changes ?? 0) === 0) throw new Error("FINALIZATION_UPDATE_NO_CHANGES");
      outcome = "FINALIZED";
    })();
  } catch (error) {
    // Повторно определяем фактическое состояние: неизвестное задание, уже терминальное или активное (ошибка → fallback).
    const row = db.query(`SELECT status FROM extraction_jobs WHERE id = ?`).get(input.runId) as { status: string } | null;
    if (!row) return "UNKNOWN_JOB";
    if (TERMINAL_STATUSES.includes(row.status as JobStatus)) return "JOB_ALREADY_FINALIZED";
    throw error;
  }
  return outcome;
}

/** Аварийный путь: фиксирует FAILED без фиктивной retry_summary и защищает уже терминальные статусы. */
export function markFinalizationFailedInDb(db: Database, runId: string, code: string): FailureMarkResult {
  try {
    const row = db.query(`SELECT status FROM extraction_jobs WHERE id = ?`).get(runId) as { status: string } | null;
    if (!row) return { status: "UNKNOWN_JOB" };
    if (TERMINAL_STATUSES.includes(row.status as JobStatus)) return { status: "ALREADY_TERMINAL", jobStatus: row.status as JobStatus };
    const result = db.query(`UPDATE extraction_jobs SET status = 'FAILED', finished_at = ?, error_message = ? WHERE id = ? AND status NOT IN (${TERMINAL_STATUSES.map(() => "?").join(", ")})`)
      .run(new Date().toISOString(), `FINALIZATION_FAILED: ${code}`, runId, ...TERMINAL_STATUSES);
    return Number(result.changes ?? 0) > 0 ? { status: "FAILED_MARKED" } : { status: "PERSISTENCE_UNAVAILABLE", errorCode: code };
  } catch (error) {
    return { status: "PERSISTENCE_UNAVAILABLE", errorCode: `${code}:${String((error as Error).message).slice(0, 60)}` };
  }
}

/** Ошибка финализации: терминальный статус не удалось зафиксировать штатным путём. */
export class FinalizationError extends Error {
  constructor(message: string) { super(message); this.name = "FinalizationError"; }
}
