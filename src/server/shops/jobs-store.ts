import { Database } from "bun:sqlite";
import { migrate, observationHash, OBSERVATION_METRICS, type JobStatus } from "./jobs-schema";
import { finalizeJobInDb, markFinalizationFailedInDb, type FailureMarkResult, type FinalizeOutcome } from "./jobs-finalize";
import { deserializeSnapshot, serializeSnapshot, type JobConfigSnapshot } from "./job-snapshot";
import { readMetricObservations, saveMetricObservations, verifyMetricObservations, type MetricObservation, type MetricVerifyExpectation, type MetricVerifyResult } from "./metric-observations";
import { readJobMetricObservations, readShopMetricSeries } from "./shop-metric-read";
import { readShopMetricSummary } from "./shop-metric-summary";
import type { JobMetricObservationsQuery, JobMetricObservationsResult, ShopMetricSeriesQuery, ShopMetricSeriesResult, ShopMetricSummaryResult } from "./shop-metric-read-types";
import { verifyStorageInDb } from "./jobs-storage-verify";
import type { VerifyExpectation, VerifyResult } from "./jobs-verify-types";
export type { VerifyExpectation, VerifyResult } from "./jobs-verify-types";
export interface NormalizedObservation {
  tsMs: number | null;
  tsIso: string | null;
  rowsTotal: number | null;
  metrics: Record<string, number | null>;
}
export interface JobRecord {
  id: string; shopNo: string; datasetId: number; requestedFrom: string | null; requestedTo: string | null; pageSize: number;
  status: JobStatus; startedAt: string | null; finishedAt: string | null; rowsReceived: number; observationsCount: number;
  pagesCount: number; errorMessage: string | null; createdAt: string;
  snapshot: JobConfigSnapshot | null; idempotencyKey: string | null; jobKind: string; retryOfJobId: string | null;
}
export interface CreateJobInput {
  id: string; shopNo: string; datasetId: number; requestedFrom: string | null; requestedTo: string | null; pageSize: number;
  snapshot?: JobConfigSnapshot | null; idempotencyKey?: string | null; jobKind?: string; retryOfJobId?: string | null;
}
export type AdmissionOutcome = "CREATED" | "REUSED" | "ACTIVE";
const ACTIVE_JOB_STATUSES = ["QUEUED", "PREFLIGHT", "RUNNING", "NORMALIZING", "SAVING", "VERIFYING"];
const REUSABLE_JOB_STATUSES = ["SUCCESS", "PARTIAL", "NO_DATA"];
export class JobsStore {
  private readonly db: Database;
  constructor(path: string) { this.db = new Database(path, { create: true }); migrate(this.db); }
  close(): void { this.db.close(); }
  createJob(input: CreateJobInput): JobRecord {
    const createdAt = new Date().toISOString();
    this.db.query(`INSERT INTO extraction_jobs (id, shop_no, dataset_id, requested_from, requested_to, page_size, status, created_at, snapshot_json, idempotency_key, job_kind, retry_of_job_id) VALUES (?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?)`)
      .run(input.id, input.shopNo, input.datasetId, input.requestedFrom, input.requestedTo, input.pageSize, createdAt, input.snapshot ? serializeSnapshot(input.snapshot) : null, input.idempotencyKey ?? null, input.jobKind ?? "legacy_columns", input.retryOfJobId ?? null);
    return this.getJob(input.id)!;
  }
  getJob(id: string): JobRecord | null {
    const row = this.db.query(`SELECT * FROM extraction_jobs WHERE id = ?`).get(id) as Record<string, unknown> | null;
    return row ? mapJob(row) : null;
  }
  /** Поиск существующего задания по ключу идемпотентности: retry имеет тот же ключ и более позднюю дату создания. */
  findByIdempotencyKey(key: string): JobRecord | null {
    if (!key) return null;
    const row = this.db.query(`SELECT * FROM extraction_jobs WHERE idempotency_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(key) as Record<string, unknown> | null;
    return row ? mapJob(row) : null;
  }
  /**
   * Атомарная идемпотентность в одной транзакции:
   * REUSED — терминальный успешный результат уже есть; ACTIVE — задание выполняется; CREATED — новое (в т.ч. retry после сбоя).
   */
  createJobIdempotent(input: CreateJobInput): { outcome: AdmissionOutcome; job: JobRecord } {
    let outcome: AdmissionOutcome = "CREATED";
    let jobId = input.id;
    this.db.transaction(() => {
      let effective = input;
      if (input.idempotencyKey) {
        const existing = this.findByIdempotencyKey(input.idempotencyKey);
        if (existing) {
          if (REUSABLE_JOB_STATUSES.includes(existing.status)) { outcome = "REUSED"; jobId = existing.id; return; }
          if (ACTIVE_JOB_STATUSES.includes(existing.status)) { outcome = "ACTIVE"; jobId = existing.id; return; }
          // Терминальный сбой: явный повторный запуск, связанный с предыдущим заданием.
          effective = { ...input, retryOfJobId: existing.id };
        }
      }
      const placeholders = ACTIVE_JOB_STATUSES.map(() => "?").join(", ");
      const active = this.db.query(`SELECT id FROM extraction_jobs WHERE status IN (${placeholders}) ORDER BY created_at ASC LIMIT 1`).get(...ACTIVE_JOB_STATUSES) as { id: string } | null;
      if (active) { outcome = "ACTIVE"; jobId = active.id; return; }
      this.createJob(effective);
    })();
    return { outcome, job: this.getJob(jobId)! };
  }
  /** Атомарное создание без ключа идемпотентности: сохраняет контракт legacy-контура. */
  createJobExclusive(input: CreateJobInput): { created: boolean; activeJobId: string | null } {
    const result = this.createJobIdempotent({ ...input, idempotencyKey: null });
    return { created: result.outcome === "CREATED", activeJobId: result.outcome === "ACTIVE" ? result.job.id : null };
  }
  /** Штатная финализация (см. jobs-finalize.ts): атомарная проверка терминальности, summary и статус. */
  finalizeJob(input: { runId: string; status: JobStatus; errorMessage: string | null; counters: { loginRetries: number; metadataRetries: number; fetchRetries: number; totalRetries: number } }): FinalizeOutcome {
    return finalizeJobInDb(this.db, input);
  }
  /** Аварийная фиксация FAILED без фиктивной summary; результат типизирован. */
  markFinalizationFailed(runId: string, code: string): FailureMarkResult {
    const result = markFinalizationFailedInDb(this.db, runId, code);
    if (result.status === "FAILED_MARKED") { try { this.appendEvent(runId, "ERROR", `FINALIZATION FAILED: ${code}`); } catch { /* журнал недоступен */ } }
    return result;
  }
  listJobs(limit = 50): JobRecord[] {
    return (this.db.query(`SELECT * FROM extraction_jobs ORDER BY created_at DESC LIMIT ?`).all(limit) as Array<Record<string, unknown>>).map(mapJob);
  }
  updateJob(id: string, patch: Partial<{ status: JobStatus; startedAt: string | null; finishedAt: string | null; rowsReceived: number; observationsCount: number; pagesCount: number; errorMessage: string | null }>): void {
    const map: Record<string, string> = { status: "status", startedAt: "started_at", finishedAt: "finished_at", rowsReceived: "rows_received", observationsCount: "observations_count", pagesCount: "pages_count", errorMessage: "error_message" };
    const fields: string[] = []; const values: Array<string | number | null> = [];
    for (const [key, column] of Object.entries(map)) { const value = (patch as Record<string, unknown>)[key]; if (value !== undefined) { fields.push(`${column} = ?`); values.push(value as string | number | null); } }
    if (fields.length === 0) return;
    this.db.query(`UPDATE extraction_jobs SET ${fields.join(", ")} WHERE id = ?`).run(...values, id);
  }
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
  /** Запись наблюдений в одной транзакции: либо все строки, либо ни одной (частичной записи не остаётся). */
  saveObservations(runId: string, shopNo: string, observations: NormalizedObservation[]): number {
    const insert = this.db.query(`INSERT OR IGNORE INTO shop_observations (run_id, shop_no, ts_ms, ts_iso, rows_total, qty_collected, restr_orders, was_collected, darkkitchen_ordered, observation_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const createdAt = new Date().toISOString();
    let inserted = 0;
    this.db.transaction(() => {
      for (const observation of observations) {
        const values = OBSERVATION_METRICS.map((metric) => observation.metrics[metric] ?? null);
        const hash = observationHash(runId, shopNo, observation);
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
  /** Независимая сверка legacy-хранилища вынесена в jobs-storage-verify.ts. */
  verifyStorage(runId: string, shopNo: string, expected: VerifyExpectation | null): VerifyResult {
    return verifyStorageInDb(this.db, runId, shopNo, expected);
  }
  readObservations(runId: string, limit = 100): Array<Record<string, unknown>> {
    return this.db.query(`SELECT ts_iso, rows_total, qty_collected, restr_orders, was_collected, darkkitchen_ordered FROM shop_observations WHERE run_id = ? ORDER BY ts_ms ASC LIMIT ?`).all(runId, limit) as Array<Record<string, unknown>>;
  }
  /** Stage 2B.2: дневные наблюдения Saved Metric (отдельная таблица, legacy-контур не затрагивается). */
  saveMetricObservations(runId: string, shopNo: string, observations: readonly MetricObservation[]): number {
    return saveMetricObservations(this.db, runId, shopNo, observations);
  }
  verifyMetricObservations(runId: string, shopNo: string, expected: MetricVerifyExpectation | null): MetricVerifyResult {
    return verifyMetricObservations(this.db, runId, shopNo, expected);
  }
  readMetricObservations(runId: string, limit = 100): Array<Record<string, unknown>> {
    return readMetricObservations(this.db, runId, limit);
  }
  /** Stage 1: наблюдения конкретного задания (runId + shopNo + зарегистрированные метрики + окно). */
  readJobMetricObservations(query: JobMetricObservationsQuery): JobMetricObservationsResult {
    return readJobMetricObservations(this.db, query);
  }
  /** Stage 1: shop-scoped чтение последнего успешного Saved Metric задания магазина. */
  readShopMetricSeries(query: ShopMetricSeriesQuery): ShopMetricSeriesResult {
    return readShopMetricSeries(this.db, query);
  }
  /** Stage 2C: сводка всей серии выбранного запуска (COUNT/MIN/MAX + последняя запись). */
  readShopMetricSummary(query: ShopMetricSeriesQuery): ShopMetricSummaryResult {
    return readShopMetricSummary(this.db, query);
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
    snapshot: deserializeSnapshot(row.snapshot_json === null || row.snapshot_json === undefined ? null : String(row.snapshot_json)),
    idempotencyKey: row.idempotency_key === null || row.idempotency_key === undefined ? null : String(row.idempotency_key),
    jobKind: row.job_kind === null || row.job_kind === undefined ? "legacy_columns" : String(row.job_kind),
    retryOfJobId: row.retry_of_job_id === null || row.retry_of_job_id === undefined ? null : String(row.retry_of_job_id),
  };
}
