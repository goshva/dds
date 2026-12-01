import type { Database } from "bun:sqlite";

import { deserializeSnapshot, type JobConfigSnapshot } from "./job-snapshot";

/** Выбор успешного Saved Metric задания магазина. */

export interface ResolvedJob {
  row: Record<string, unknown>;
  snapshot: JobConfigSnapshot;
}

/** Размер порции: вся история заданий магазина в память не загружается. */
const CANDIDATE_CHUNK = 50;

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** Кандидат пригоден, только если snapshot десериализуется и содержит запрошенную метрику. */
function usable(row: Record<string, unknown>, metricProfileId: string): ResolvedJob | null {
  const snapshot = deserializeSnapshot(text(row.snapshot_json));
  if (!snapshot) return null;
  if (!Array.isArray(snapshot.metricProfileIds)) return null;
  if (!snapshot.metricProfileIds.includes(metricProfileId)) return null;
  return { row, snapshot };
}

/**
 * Последнее успешное Saved Metric задание магазина.
 * Все порционные запросы выполняются внутри ОДНОЙ read-транзакции: смена статуса уже существующего
 * задания другой connection не сдвигает OFFSET и не приводит к пропуску или повторному чтению кандидата.
 */
export function findLatestSuccessfulJob(db: Database, shopNo: string, metricProfileId: string): ResolvedJob | null {
  let found: ResolvedJob | null = null;
  const scan = db.transaction(() => {
    const sql = `SELECT id, status, job_kind, snapshot_json, requested_from, requested_to, finished_at, created_at FROM extraction_jobs WHERE shop_no = ? AND job_kind = 'saved_metric' AND status = 'SUCCESS' ORDER BY finished_at DESC, created_at DESC, rowid DESC LIMIT ? OFFSET ?`;
    for (let offset = 0; found === null; offset += CANDIDATE_CHUNK) {
      const chunk = db.query(sql).all(shopNo, CANDIDATE_CHUNK, offset) as Array<Record<string, unknown>>;
      if (chunk.length === 0) return;
      for (const row of chunk) {
        const candidate = usable(row, metricProfileId);
        if (candidate) { found = candidate; return; }
      }
      if (chunk.length < CANDIDATE_CHUNK) return;
    }
  });
  scan();
  return found;
}

/** Конкретное успешное задание магазина: фиксирует запуск при постраничном чтении. */
export function findSuccessfulJobById(db: Database, shopNo: string, runId: string, metricProfileId: string): ResolvedJob | null {
  const row = db.query(`SELECT id, status, job_kind, snapshot_json, requested_from, requested_to, finished_at, created_at FROM extraction_jobs WHERE id = ? AND shop_no = ? AND job_kind = 'saved_metric' AND status = 'SUCCESS'`).get(runId, shopNo) as Record<string, unknown> | null;
  return row ? usable(row, metricProfileId) : null;
}

/** runId === null → последнее успешное задание; иначе строго указанный запуск. */
export function resolveJob(db: Database, shopNo: string, metricProfileId: string, runId: string | null): ResolvedJob | null {
  return runId === null ? findLatestSuccessfulJob(db, shopNo, metricProfileId) : findSuccessfulJobById(db, shopNo, runId, metricProfileId);
}
