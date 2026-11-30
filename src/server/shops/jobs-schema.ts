import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import { migrateMetricObservations } from "./metric-observations";

export const SCHEMA_VERSION = "multi-shop-3/v2";
export const OBSERVATION_METRICS = ["qty_collected", "restr_orders", "was_collected", "darkkitchen_ordered"] as const;

export interface ObservationInput {
  tsMs: number | null;
  rowsTotal: number | null;
  metrics: Record<string, number | null>;
}

const NULL_MARK = "\\N";

/** Единая нормализация наблюдения: фиксированный порядок полей, явное представление NULL (NULL ≠ 0). */
export function normalizeObservation(shopNo: string, observation: ObservationInput): string {
  const parts: string[] = [shopNo, observation.tsMs === null ? NULL_MARK : String(observation.tsMs), observation.rowsTotal === null ? NULL_MARK : String(observation.rowsTotal)];
  for (const metric of OBSERVATION_METRICS) {
    const value = observation.metrics[metric];
    parts.push(value === null || value === undefined ? NULL_MARK : String(value));
  }
  return parts.join("|");
}

/** Единственный алгоритм идентичности наблюдения — используется и Runner, и SQLite-хранилищем. */
export function observationHash(runId: string, shopNo: string, observation: ObservationInput): string {
  return createHash("sha256").update(`${runId}|${normalizeObservation(shopNo, observation)}`).digest("hex");
}

/** Аддитивная колонка: повторный вызов на существующей схеме ничего не меняет. */
function addColumnIfMissing(db: Database, table: string, column: string, definition: string): void {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((entry) => entry.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/** Идемпотентные миграции: таблицы создаются через IF NOT EXISTS, версия регистрируется в schema_migrations. */
export function migrate(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS extraction_jobs (
    id TEXT PRIMARY KEY,
    shop_no TEXT NOT NULL,
    dataset_id INTEGER NOT NULL,
    requested_from TEXT,
    requested_to TEXT,
    page_size INTEGER NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    rows_received INTEGER NOT NULL DEFAULT 0,
    observations_count INTEGER NOT NULL DEFAULT 0,
    pages_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    created_at TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS shop_observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    shop_no TEXT NOT NULL,
    ts_ms INTEGER,
    ts_iso TEXT,
    rows_total INTEGER,
    qty_collected INTEGER,
    restr_orders INTEGER,
    was_collected INTEGER,
    darkkitchen_ordered INTEGER,
    observation_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS extraction_events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, at TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS extraction_quality (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, check_name TEXT NOT NULL, status TEXT NOT NULL, expected_value TEXT, actual_value TEXT, details TEXT, created_at TEXT NOT NULL)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_observations_hash ON shop_observations(run_id, observation_hash)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_observations_shop ON shop_observations(shop_no)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_observations_run ON shop_observations(run_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_observations_ts ON shop_observations(ts_ms)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_shop ON extraction_jobs(shop_no)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_run ON extraction_events(run_id)`);
  // Stage 2B.2: аддитивные поля immutable snapshot и идемпотентности; legacy-строки остаются валидными.
  addColumnIfMissing(db, "extraction_jobs", "snapshot_json", "TEXT");
  addColumnIfMissing(db, "extraction_jobs", "idempotency_key", "TEXT");
  addColumnIfMissing(db, "extraction_jobs", "job_kind", "TEXT NOT NULL DEFAULT 'legacy_columns'");
  addColumnIfMissing(db, "extraction_jobs", "retry_of_job_id", "TEXT");
  // Идемпотентность: уникален только исходный (не-retry) ключ; повторный запуск связан через retry_of_job_id.
  db.exec(`DROP INDEX IF EXISTS idx_jobs_idempotency`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_idempotency ON extraction_jobs(idempotency_key) WHERE retry_of_job_id IS NULL`);
  migrateMetricObservations(db);
  // Legacy-совместимость: учитываем не только имя, но и объявленный тип колонки version.
  const columns = db.query("PRAGMA table_info(schema_migrations)").all() as Array<{ name: string; type: string; pk: number }>;
  const names = columns.map((column) => column.name);
  const versionColumn = columns.find((column) => column.name === "version");
  if (versionColumn) {
    const declared = (versionColumn.type ?? "").toUpperCase();
    // SQLite определяет affinity по первому совпадению: INT проверяется РАНЬШЕ TEXT.
    const textCompatible = declared.includes("INT") ? false : ["CHAR", "CLOB", "TEXT"].some((kind) => declared.includes(kind));
    if (!textCompatible) {
      // Чужая legacy-схема (например INTEGER PRIMARY KEY): строковый SCHEMA_VERSION несовместим,
      // структура и содержимое schema_migrations не изменяются, Multi-Shop-таблицы уже созданы.
      console.warn(`[multi-shop] schema_migrations.version объявлена как "${versionColumn.type}" (pk=${versionColumn.pk}); регистрация версии ${SCHEMA_VERSION} пропущена, схема таблицы не изменяется`);
      return;
    }
    const known = db.query("SELECT version FROM schema_migrations WHERE version = ?").get(SCHEMA_VERSION);
    if (!known) {
      const fields = ["version", "name", "checksum", "applied_at"].filter((field) => names.includes(field));
      const values = fields.map((field) => (field === "version" ? SCHEMA_VERSION : field === "name" ? "multi-shop-3 backend jobs" : field === "checksum" ? createHash("sha256").update(SCHEMA_VERSION).digest("hex") : new Date().toISOString()));
      db.query(`INSERT INTO schema_migrations (${fields.join(", ")}) VALUES (${fields.map(() => "?").join(", ")})`).run(...values);
    }
  }
}

export const JOB_STATUSES = ["QUEUED", "PREFLIGHT", "RUNNING", "NORMALIZING", "SAVING", "VERIFYING", "SUCCESS", "PARTIAL", "NO_DATA", "FAILED", "CANCELLED", "INTERRUPTED"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
