import { Database } from "bun:sqlite";
import { migrate, observationHash, type JobStatus } from "./jobs-schema";

export interface NormalizedObservation {
  tsMs: number | null;
  tsIso: string | null;
  rowsTotal: number | null;
  metrics: Record<string, number | null>;
}

export interface JobRecord {
  id: string;
  shopNo: string;
  datasetId: number;
  requestedFrom: string | null;
  requestedTo: string | null;
  pageSize: number;
  status: JobStatus;
  startedAt: string | null;
  finishedAt: string | null;
  rowsReceived: number;
  observationsCount: number;
  pagesCount: number;
  errorMessage: string | null;
  createdAt: string;
}

export class JobsStore {
  private readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    migrate(this.db);
  }

  close(): void { this.db.close(); }

  createJob(input: { id: string; shopNo: string; datasetId: number; requestedFrom: string | null; requestedTo: string | null; pageSize: number }): JobRecord {
    const createdAt = new Date().toISOString();
    this.db.query(`INSERT INTO extraction_jobs (id, shop_no, dataset_id, requested_from, requested_to, page_size, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'QUEUED', ?)`)
      .run(input.id, input.shopNo, input.datasetId, input.requestedFrom, input.requestedTo, input.pageSize, createdAt);
    return this.getJob(input.id)!;
  }

  getJob(id: string): JobRecord | null {
    const row = this.db.query(`SELECT * FROM extraction_jobs WHERE id = ?`).get(id) as Record<string, unknown> | null;
    return row ? mapJob(row) : null;
  }

  listJobs(limit = 50): JobRecord[] {
    return (this.db.query(`SELECT * FROM extraction_jobs ORDER BY created_at DESC LIMIT ?`).all(limit) as Array<Record<string, unknown>>).map(mapJob);
  }

  updateJob(id: string, patch: Partial<{ status: JobStatus; startedAt: string | null; finishedAt: string | null; rowsReceived: number; observationsCount: number; pagesCount: number; errorMessage: string | null }>): void {
    const fields: string[] = []; const values: Array<string | number | null> = [];
    const map: Record<string, string> = { status: "status", startedAt: "started_at", finishedAt: "finished_at", rowsReceived: "rows_received", observationsCount: "observations_count", pagesCount: "pages_count", errorMessage: "error_message" };
    for (const [key, column] of Object.entries(map)) {
      const value = (patch as Record<string, unknown>)[key];
      if (value !== undefined) { fields.push(`${column} = ?`); values.push(value as string | number | null); }
    }
    if (fields.length === 0) return;
    this.db.query(`UPDATE extraction_jobs SET ${fields.join(", ")} WHERE id = ?`).run(...values, id);
  }

  /** Незавершённые задания помечаются INTERRUPTED: автоматический повтор выгрузки не выполняется. */
  recoverInterrupted(): number {
    const stale = this.db.query(`SELECT id FROM extraction_jobs WHERE status IN ('QUEUED','PREFLIGHT','RUNNING','NORMALIZING','SAVING','VERIFYING')`).all() as Array<{ id: string }>;
    for (const job of stale) {
      this.updateJob(job.id, { status: "INTERRUPTED", finishedAt: new Date().toISOString(), errorMessage: "backend restarted before completion" });
      this.appendEvent(job.id, "WARN", "TASK INTERRUPTED: backend restart, автоповтор не выполняется");
    }
    return stale.length;
  }

  appendEvent(runId: string, level: "INFO" | "WARN" | "ERROR" | "SUCCESS", message: string): void {
    this.db.query(`INSERT INTO extraction_events (run_id, at, level, message) VALUES (?, ?, ?, ?)`).run(runId, new Date().toISOString(), level, message);
  }

  listEvents(runId: string, limit = 2000): Array<{ at: string; level: string; message: string }> {
    return this.db.query(`SELECT at, level, message FROM extraction_events WHERE run_id = ? ORDER BY id ASC LIMIT ?`).all(runId, limit) as Array<{ at: string; level: string; message: string }>;
  }

  /** Запись наблюдений: дубли внутри run отсекаются уникальным индексом по хешу наблюдения. */
  saveObservations(runId: string, shopNo: string, observations: NormalizedObservation[]): number {
    const insert = this.db.query(`INSERT OR IGNORE INTO shop_observations (run_id, shop_no, ts_ms, ts_iso, rows_total, qty_collected, restr_orders, was_collected, darkkitchen_ordered, observation_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const createdAt = new Date().toISOString();
    let inserted = 0;
    this.db.transaction(() => {
      for (const observation of observations) {
        const values = [observation.metrics.qty_collected ?? null, observation.metrics.restr_orders ?? null, observation.metrics.was_collected ?? null, observation.metrics.darkkitchen_ordered ?? null];
        const hash = observationHash([runId, shopNo, observation.tsMs, observation.rowsTotal, ...values]);
        const result = insert.run(runId, shopNo, observation.tsMs, observation.tsIso, observation.rowsTotal, ...values, hash, createdAt);
        inserted += Number(result.changes ?? 0);
      }
    })();
    return inserted;
  }

  saveQuality(runId: string, checks: Array<{ name: string; status: string; expected?: unknown; actual?: unknown; details?: unknown }>): void {
    const createdAt = new Date().toISOString();
    const insert = this.db.query(`INSERT INTO extraction_quality (run_id, check_name, status, expected_value, actual_value, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    this.db.transaction(() => {
      for (const check of checks) insert.run(runId, check.name, check.status, check.expected === undefined ? null : JSON.stringify(check.expected), check.actual === undefined ? null : JSON.stringify(check.actual), check.details === undefined ? null : JSON.stringify(check.details), createdAt);
    })();
  }

  listQuality(runId: string): Array<{ checkName: string; status: string; expected: string | null; actual: string | null; details: string | null }> {
    return (this.db.query(`SELECT check_name, status, expected_value, actual_value, details FROM extraction_quality WHERE run_id = ? ORDER BY id ASC`).all(runId) as Array<Record<string, string | null>>)
      .map((row) => ({ checkName: String(row.check_name), status: String(row.status), expected: row.expected_value, actual: row.actual_value, details: row.details }));
  }

  /** Независимое чтение записанных данных: PASS только при согласованности всех обязательных показателей. */
  verifyStorage(runId: string, shopNo: string, expected: { normalized: number; uniqueObservations: number; droppedDuplicates: number; written: number }): Record<string, unknown> {
    const stored = Number((this.db.query(`SELECT COUNT(*) AS count FROM shop_observations WHERE run_id = ? AND shop_no = ?`).get(runId, shopNo) as { count: number }).count);
    const readBack = Number((this.db.query(`SELECT COUNT(1) AS count FROM shop_observations WHERE shop_no = ? AND run_id = ?`).get(shopNo, runId) as { count: number }).count);
    const foreign = Number((this.db.query(`SELECT COUNT(*) AS count FROM shop_observations WHERE run_id = ? AND shop_no <> ?`).get(runId, shopNo) as { count: number }).count);
    const duplicates = Number((this.db.query(`SELECT COUNT(*) AS count FROM (SELECT observation_hash FROM shop_observations WHERE run_id = ? GROUP BY observation_hash HAVING COUNT(*) > 1)`).get(runId) as { count: number }).count);
    const bounds = this.db.query(`SELECT COUNT(DISTINCT ts_ms) AS marks, MIN(ts_ms) AS firstTs, MAX(ts_ms) AS lastTs FROM shop_observations WHERE run_id = ?`).get(runId) as { marks: number; firstTs: number | null; lastTs: number | null };
    const uniqueTimestamps = Number(bounds.marks ?? 0);
    const boundsPresent = expected.normalized === 0 || (bounds.firstTs !== null && bounds.lastTs !== null);
    const countsMatch = stored === expected.normalized && readBack === stored && expected.written === expected.normalized && foreign === 0 && duplicates === 0 && uniqueTimestamps === expected.normalized && expected.uniqueObservations === expected.normalized && boundsPresent;
    return {
      runId, shopNo, table: "shop_observations",
      normalized: expected.normalized, uniqueObservations: expected.uniqueObservations, droppedDuplicates: expected.droppedDuplicates,
      written: expected.written, stored, readBack, foreignRecords: foreign, duplicates, uniqueTimestamps,
      firstTs: bounds.firstTs === null ? null : new Date(Number(bounds.firstTs)).toISOString(),
      lastTs: bounds.lastTs === null ? null : new Date(Number(bounds.lastTs)).toISOString(),
      boundsPresent, countsMatch,
      result: countsMatch ? "SQLITE_VERIFY_PASS" : "SQLITE_VERIFY_FAIL",
    };
  }

  readObservations(runId: string, limit = 100): Array<Record<string, unknown>> {
    return this.db.query(`SELECT ts_iso, rows_total, qty_collected, restr_orders, was_collected, darkkitchen_ordered FROM shop_observations WHERE run_id = ? ORDER BY ts_ms ASC LIMIT ?`).all(runId, limit) as Array<Record<string, unknown>>;
  }
}

function mapJob(row: Record<string, unknown>): JobRecord {
  return {
    id: String(row.id), shopNo: String(row.shop_no), datasetId: Number(row.dataset_id),
    requestedFrom: row.requested_from === null ? null : String(row.requested_from), requestedTo: row.requested_to === null ? null : String(row.requested_to),
    pageSize: Number(row.page_size), status: String(row.status) as JobStatus,
    startedAt: row.started_at === null ? null : String(row.started_at), finishedAt: row.finished_at === null ? null : String(row.finished_at),
    rowsReceived: Number(row.rows_received), observationsCount: Number(row.observations_count), pagesCount: Number(row.pages_count),
    errorMessage: row.error_message === null ? null : String(row.error_message), createdAt: String(row.created_at),
  };
}
