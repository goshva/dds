import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import type { MetricSemanticsStatus } from "./metric-profile";

/** Дневное наблюдение Saved Metric: bucket-дата источника, значение без повторной агрегации. */
export interface MetricObservation {
  date: string;
  tsMs: number | null;
  metricProfileId: string;
  value: number | null;
  unit: string;
  semanticsStatus: MetricSemanticsStatus;
  /** Происхождение календарной метки: строковая bucket-дата или числовая полночь UTC Chart API. */
  dateSource: "bucket_label" | "chart_epoch_utc_midnight";
}

export interface MetricVerifyExpectation {
  rowsReceived: number;
  foreignRecords: number;
  invalidOrRejectedRows: number;
  normalized: number;
  droppedDuplicates: number;
  requestedFrom: string | null;
  requestedTo: string | null;
  expectedHashes: string[];
}

export interface MetricVerifyResult {
  runId: string; shopNo: string; table: string;
  stored: number; readBack: number; sqliteForeign: number; sqliteDuplicates: number;
  missingHashes: number; extraHashes: number; recomputedMismatches: number;
  firstDate: string | null; lastDate: string | null; boundsWithinRange: boolean;
  hashSetMatches: boolean; balanceOk: boolean; countsMatch: boolean;
  result: "SQLITE_VERIFY_PASS" | "SQLITE_VERIFY_FAIL" | "VERIFICATION_INCOMPLETE";
}

const NULL_MARK = "\\N";

/** Единый алгоритм идентичности дневного наблюдения: metricProfileId + date + value. */
export function metricObservationHash(runId: string, shopNo: string, observation: { metricProfileId: string; date: string; value: number | null }): string {
  const value = observation.value === null ? NULL_MARK : String(observation.value);
  return createHash("sha256").update(`${runId}|${shopNo}|${observation.metricProfileId}|${observation.date}|${value}`).digest("hex");
}

/** Аддитивная колонка: существующие записи и значения не пересчитываются. */
function addColumnIfMissing(db: Database, table: string, column: string, definition: string): void {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((entry) => entry.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export function migrateMetricObservations(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS shop_metric_observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    shop_no TEXT NOT NULL,
    metric_profile_id TEXT NOT NULL,
    date TEXT NOT NULL,
    value REAL,
    unit TEXT NOT NULL,
    semantics_status TEXT NOT NULL,
    source_ts_ms INTEGER,
    date_source TEXT NOT NULL DEFAULT 'bucket_label',
    observation_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  // Совместимость с базой, созданной до появления полей происхождения метки.
  addColumnIfMissing(db, "shop_metric_observations", "source_ts_ms", "INTEGER");
  addColumnIfMissing(db, "shop_metric_observations", "date_source", "TEXT NOT NULL DEFAULT 'bucket_label'");
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_metric_obs_hash ON shop_metric_observations(run_id, observation_hash)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_metric_obs_shop ON shop_metric_observations(shop_no)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_metric_obs_run ON shop_metric_observations(run_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_metric_obs_date ON shop_metric_observations(date)`);
}

export function saveMetricObservations(db: Database, runId: string, shopNo: string, observations: readonly MetricObservation[]): number {
  const insert = db.query(`INSERT OR IGNORE INTO shop_metric_observations (run_id, shop_no, metric_profile_id, date, value, unit, semantics_status, source_ts_ms, date_source, observation_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const createdAt = new Date().toISOString();
  let inserted = 0;
  db.transaction(() => {
    for (const observation of observations) {
      const result = insert.run(runId, shopNo, observation.metricProfileId, observation.date, observation.value, observation.unit, observation.semanticsStatus, observation.tsMs, observation.dateSource, metricObservationHash(runId, shopNo, observation), createdAt);
      inserted += Number(result.changes ?? 0);
    }
  })();
  return inserted;
}

export function readMetricObservations(db: Database, runId: string, limit = 100): Array<Record<string, unknown>> {
  return db.query(`SELECT date, metric_profile_id, value, unit, semantics_status, source_ts_ms, date_source FROM shop_metric_observations WHERE run_id = ? ORDER BY date ASC LIMIT ?`).all(runId, limit) as Array<Record<string, unknown>>;
}

/** Независимая сверка: пересчёт хешей из сохранённых полей, баланс строк, границы периода. */
export function verifyMetricObservations(db: Database, runId: string, shopNo: string, expected: MetricVerifyExpectation | null): MetricVerifyResult {
  const base: MetricVerifyResult = {
    runId, shopNo, table: "shop_metric_observations",
    stored: 0, readBack: 0, sqliteForeign: 0, sqliteDuplicates: 0,
    missingHashes: 0, extraHashes: 0, recomputedMismatches: 0,
    firstDate: null, lastDate: null, boundsWithinRange: false,
    hashSetMatches: false, balanceOk: false, countsMatch: false, result: "VERIFICATION_INCOMPLETE",
  };
  if (!expected || expected.expectedHashes.length === 0) return base;
  const count = (sql: string, ...args: Array<string>): number => Number((db.query(sql).get(...args) as { count: number }).count);
  const stored = count(`SELECT COUNT(*) AS count FROM shop_metric_observations WHERE run_id = ? AND shop_no = ?`, runId, shopNo);
  const readBack = count(`SELECT COUNT(1) AS count FROM shop_metric_observations WHERE shop_no = ? AND run_id = ?`, shopNo, runId);
  const sqliteForeign = count(`SELECT COUNT(*) AS count FROM shop_metric_observations WHERE run_id = ? AND shop_no <> ?`, runId, shopNo);
  const sqliteDuplicates = count(`SELECT COUNT(*) AS count FROM (SELECT observation_hash FROM shop_metric_observations WHERE run_id = ? GROUP BY observation_hash HAVING COUNT(*) > 1)`, runId);
  const bounds = db.query(`SELECT MIN(date) AS firstDate, MAX(date) AS lastDate FROM shop_metric_observations WHERE run_id = ?`).get(runId) as { firstDate: string | null; lastDate: string | null };
  const rows = db.query(`SELECT metric_profile_id, date, value, observation_hash FROM shop_metric_observations WHERE run_id = ? AND shop_no = ?`).all(runId, shopNo) as Array<{ metric_profile_id: string; date: string; value: number | null; observation_hash: string }>;
  const recomputed = rows.map((row) => metricObservationHash(runId, shopNo, { metricProfileId: row.metric_profile_id, date: row.date, value: row.value === null ? null : Number(row.value) }));
  const recomputedMismatches = rows.filter((row, index) => recomputed[index] !== row.observation_hash).length;
  const actualSet = new Set(recomputed);
  const expectedSet = new Set(expected.expectedHashes);
  const missingHashes = expected.expectedHashes.filter((hash) => !actualSet.has(hash)).length;
  const extraHashes = recomputed.filter((hash) => !expectedSet.has(hash)).length;
  const balanceOk = expected.rowsReceived === expected.foreignRecords + expected.invalidOrRejectedRows + expected.normalized + expected.droppedDuplicates;
  const boundsWithinRange = expected.normalized === 0
    ? true
    : bounds.firstDate !== null && bounds.lastDate !== null
      && (expected.requestedFrom === null || bounds.firstDate >= expected.requestedFrom)
      && (expected.requestedTo === null || bounds.lastDate < expected.requestedTo);
  const hashSetMatches = missingHashes === 0 && extraHashes === 0 && recomputed.length === expected.expectedHashes.length && sqliteDuplicates === 0 && recomputedMismatches === 0;
  const countsMatch = balanceOk && stored === expected.normalized && readBack === stored && sqliteForeign === 0 && sqliteDuplicates === 0 && boundsWithinRange && hashSetMatches;
  return { ...base, stored, readBack, sqliteForeign, sqliteDuplicates, missingHashes, extraHashes, recomputedMismatches, firstDate: bounds.firstDate, lastDate: bounds.lastDate, boundsWithinRange, hashSetMatches, balanceOk, countsMatch, result: countsMatch ? "SQLITE_VERIFY_PASS" : "SQLITE_VERIFY_FAIL" };
}
