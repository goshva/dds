import { Database } from "bun:sqlite";
import { migrate, observationHash, OBSERVATION_METRICS, type JobStatus } from "./jobs-schema";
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
}
export interface VerifyExpectation {
  rowsReceived: number;
  foreignRecords: number;
  invalidOrRejectedRows: number;
  normalized: number;
  uniqueObservations: number;
  droppedDuplicates: number;
  written: number;
  requestedFrom: string | null;
  requestedTo: string | null;
  expectedHashes: string[];
}
export interface VerifyResult {
  runId: string; shopNo: string; table: string;
  rowsReceived: number; foreignRecords: number; invalidOrRejectedRows: number; normalized: number;
  uniqueObservations: number; droppedDuplicates: number; written: number; stored: number; readBack: number;
  sqliteForeign: number; sqliteDuplicates: number; sqliteUniqueHashes: number;
  missingHashes: number; extraHashes: number; expectedHashesCount: number; recomputedMismatches: number;
  firstTs: string | null; lastTs: string | null; boundsWithinRange: boolean; hashSetMatches: boolean;
  balanceOk: boolean; countsMatch: boolean;
  result: "SQLITE_VERIFY_PASS" | "SQLITE_VERIFY_FAIL" | "VERIFICATION_INCOMPLETE";
}
const dayStartMs = (date: string): number => Date.parse(`${date}T00:00:00.000Z`);
const dayEndMs = (date: string): number => Date.parse(`${date}T23:59:59.999Z`);
export class JobsStore {
  private readonly db: Database;
  constructor(path: string) { this.db = new Database(path, { create: true }); migrate(this.db); }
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
  /** Атомарное создание: в одной транзакции проверяются все активные задания (без LIMIT) и вставляется новое. */
  createJobExclusive(input: { id: string; shopNo: string; datasetId: number; requestedFrom: string | null; requestedTo: string | null; pageSize: number }): { created: boolean; activeJobId: string | null } {
    const active = ["QUEUED", "PREFLIGHT", "RUNNING", "NORMALIZING", "SAVING", "VERIFYING"];
    const placeholders = active.map(() => "?").join(", ");
    let created = false;
    let activeJobId: string | null = null;
    this.db.transaction(() => {
      const existing = this.db.query(`SELECT id FROM extraction_jobs WHERE status IN (${placeholders}) ORDER BY created_at ASC LIMIT 1`).get(...active) as { id: string } | null;
      if (existing) { activeJobId = existing.id; return; }
      this.createJob(input);
      created = true;
    })();
    return { created, activeJobId };
  }
  /** Атомарная финализация: проверка терминальности, summary и статус — в одной транзакции. */
  finalizeJob(input: { runId: string; status: JobStatus; errorMessage: string | null; counters: { loginRetries: number; metadataRetries: number; fetchRetries: number; totalRetries: number } }): "FINALIZED" | "JOB_ALREADY_FINALIZED" | "UNKNOWN_JOB" {
    const terminal = ["SUCCESS", "PARTIAL", "NO_DATA", "FAILED", "CANCELLED", "INTERRUPTED"];
    let outcome: "FINALIZED" | "JOB_ALREADY_FINALIZED" | "UNKNOWN_JOB" = "UNKNOWN_JOB";
    this.db.transaction(() => {
      const row = this.db.query(`SELECT status FROM extraction_jobs WHERE id = ?`).get(input.runId) as { status: string } | null;
      if (!row) { outcome = "UNKNOWN_JOB"; return; }
      if (terminal.includes(row.status)) { outcome = "JOB_ALREADY_FINALIZED"; return; }
      this.db.query(`DELETE FROM extraction_quality WHERE run_id = ? AND check_name = 'retry_summary'`).run(input.runId);
      this.db.query(`INSERT INTO extraction_quality (run_id, check_name, status, expected_value, actual_value, details, created_at) VALUES (?, 'retry_summary', 'INFO', NULL, ?, ?, ?)`)
        .run(input.runId, String(input.counters.totalRetries), JSON.stringify({ runId: input.runId, ...input.counters }), new Date().toISOString());
      this.db.query(`UPDATE extraction_jobs SET status = ?, finished_at = ?, error_message = ? WHERE id = ? AND status NOT IN (${terminal.map(() => "?").join(", ")})`)
        .run(input.status, new Date().toISOString(), input.errorMessage, input.runId, ...terminal);
      outcome = "FINALIZED";
    })();
    return outcome;
  }
  /** Аварийная best-effort фиксация: задание не должно зависнуть в активном статусе. Фиктивная summary не создаётся. */
  markFinalizationFailed(runId: string, code: string): boolean {
    const terminal = ["SUCCESS", "PARTIAL", "NO_DATA", "FAILED", "CANCELLED", "INTERRUPTED"];
    try {
      const result = this.db.query(`UPDATE extraction_jobs SET status = 'FAILED', finished_at = ?, error_message = ? WHERE id = ? AND status NOT IN (${terminal.map(() => "?").join(", ")})`)
        .run(new Date().toISOString(), `FINALIZATION_FAILED: ${code}`, runId, ...terminal);
      try { this.appendEvent(runId, "ERROR", `FINALIZATION FAILED: ${code}`); } catch { /* журнал недоступен */ }
      return Number(result.changes ?? 0) > 0;
    } catch {
      return false;
    }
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
  /** Независимое чтение + баланс строк + диапазон: PASS возможен только при полном наборе доказательств. */
  verifyStorage(runId: string, shopNo: string, expected: VerifyExpectation | null): VerifyResult {
    const base: VerifyResult = {
      runId, shopNo, table: "shop_observations",
      rowsReceived: expected?.rowsReceived ?? 0, foreignRecords: expected?.foreignRecords ?? 0, invalidOrRejectedRows: expected?.invalidOrRejectedRows ?? 0,
      normalized: expected?.normalized ?? 0, uniqueObservations: expected?.uniqueObservations ?? 0, droppedDuplicates: expected?.droppedDuplicates ?? 0,
      written: expected?.written ?? 0, stored: 0, readBack: 0, sqliteForeign: 0, sqliteDuplicates: 0, sqliteUniqueHashes: 0,
      missingHashes: 0, extraHashes: 0, expectedHashesCount: expected?.expectedHashes.length ?? 0, recomputedMismatches: 0,
      firstTs: null, lastTs: null, boundsWithinRange: false, hashSetMatches: false, balanceOk: false, countsMatch: false,
      result: "VERIFICATION_INCOMPLETE",
    };
    if (!expected || expected.expectedHashes.length === 0) return base; // нет ожидаемого набора — доказать нечего
    const stored = Number((this.db.query(`SELECT COUNT(*) AS count FROM shop_observations WHERE run_id = ? AND shop_no = ?`).get(runId, shopNo) as { count: number }).count);
    const readBack = Number((this.db.query(`SELECT COUNT(1) AS count FROM shop_observations WHERE shop_no = ? AND run_id = ?`).get(shopNo, runId) as { count: number }).count);
    const sqliteForeign = Number((this.db.query(`SELECT COUNT(*) AS count FROM shop_observations WHERE run_id = ? AND shop_no <> ?`).get(runId, shopNo) as { count: number }).count);
    const sqliteDuplicates = Number((this.db.query(`SELECT COUNT(*) AS count FROM (SELECT observation_hash FROM shop_observations WHERE run_id = ? GROUP BY observation_hash HAVING COUNT(*) > 1)`).get(runId) as { count: number }).count);
    const sqliteUniqueHashes = Number((this.db.query(`SELECT COUNT(DISTINCT observation_hash) AS count FROM shop_observations WHERE run_id = ?`).get(runId) as { count: number }).count);
    const bounds = this.db.query(`SELECT MIN(ts_ms) AS firstTs, MAX(ts_ms) AS lastTs FROM shop_observations WHERE run_id = ?`).get(runId) as { firstTs: number | null; lastTs: number | null };
    const firstTs = bounds.firstTs === null ? null : new Date(Number(bounds.firstTs)).toISOString();
    const lastTs = bounds.lastTs === null ? null : new Date(Number(bounds.lastTs)).toISOString();
    const actualHashes = (this.db.query(`SELECT observation_hash FROM shop_observations WHERE run_id = ? AND shop_no = ? ORDER BY observation_hash`).all(runId, shopNo) as Array<{ observation_hash: string }>).map((row) => row.observation_hash);
    // Независимый пересчёт хеша из фактически сохранённых полей: изменение метрики при неизменной колонке observation_hash обязательно обнаруживается.
    const storedRows = this.db.query(`SELECT ts_ms, rows_total, qty_collected, restr_orders, was_collected, darkkitchen_ordered, observation_hash FROM shop_observations WHERE run_id = ? AND shop_no = ?`)
      .all(runId, shopNo) as Array<{ ts_ms: number | null; rows_total: number | null; qty_collected: number | null; restr_orders: number | null; was_collected: number | null; darkkitchen_ordered: number | null; observation_hash: string }>;
    const recomputedHashes = storedRows.map((row) => observationHash(runId, shopNo, {
      tsMs: row.ts_ms === null ? null : Number(row.ts_ms),
      rowsTotal: row.rows_total === null ? null : Number(row.rows_total),
      metrics: { qty_collected: row.qty_collected === null ? null : Number(row.qty_collected), restr_orders: row.restr_orders === null ? null : Number(row.restr_orders), was_collected: row.was_collected === null ? null : Number(row.was_collected), darkkitchen_ordered: row.darkkitchen_ordered === null ? null : Number(row.darkkitchen_ordered) },
    }));
    const recomputedMismatches = storedRows.filter((row, index) => recomputedHashes[index] !== row.observation_hash).length;
    // Сравнение выполняется по ПЕРЕСЧИТАННЫМ хешам, а не по колонке: иначе повреждение данных осталось бы незамеченным.
    const actualSet = new Set(recomputedHashes);
    const expectedSet = new Set(expected.expectedHashes);
    const missingHashes = expected.expectedHashes.filter((hash) => !actualSet.has(hash)).length;
    const extraHashes = recomputedHashes.filter((hash) => !expectedSet.has(hash)).length;
    const balanceOk = expected.rowsReceived === expected.foreignRecords + expected.invalidOrRejectedRows + expected.normalized + expected.droppedDuplicates;
    const lower = expected.requestedFrom === null ? null : dayStartMs(expected.requestedFrom);
    const upper = expected.requestedTo === null ? null : dayEndMs(expected.requestedTo);
    const boundsWithinRange = expected.normalized === 0
      ? true
      : bounds.firstTs !== null && bounds.lastTs !== null && (lower === null || Number(bounds.firstTs) >= lower) && (upper === null || Number(bounds.lastTs) <= upper);
    const hashSetMatches = missingHashes === 0 && extraHashes === 0 && recomputedHashes.length === expected.expectedHashes.length && sqliteDuplicates === 0 && recomputedMismatches === 0;
    const countsMatch = balanceOk && stored === expected.normalized && readBack === stored && expected.written === expected.normalized
      && expected.uniqueObservations === expected.normalized && sqliteForeign === 0 && sqliteDuplicates === 0 && boundsWithinRange && hashSetMatches;
    return { ...base, stored, readBack, sqliteForeign, sqliteDuplicates, sqliteUniqueHashes, missingHashes, extraHashes, recomputedMismatches, firstTs, lastTs, boundsWithinRange, hashSetMatches, balanceOk, countsMatch, result: countsMatch ? "SQLITE_VERIFY_PASS" : "SQLITE_VERIFY_FAIL" };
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
