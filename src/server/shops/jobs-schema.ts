import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

export const SCHEMA_VERSION = "multi-shop-3/v1";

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
  db.exec(`CREATE TABLE IF NOT EXISTS extraction_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    at TEXT NOT NULL,
    level TEXT NOT NULL,
    message TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS extraction_quality (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    check_name TEXT NOT NULL,
    status TEXT NOT NULL,
    expected_value TEXT,
    actual_value TEXT,
    details TEXT,
    created_at TEXT NOT NULL
  )`);
  // Ключ дублей строится по хешу нормализованного наблюдения, а не по (run_id, shop_no, timestamp):
  // гранулярность метки времени в источнике заранее не предполагается.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_observations_hash ON shop_observations(run_id, observation_hash)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_observations_shop ON shop_observations(shop_no)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_observations_run ON shop_observations(run_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_observations_ts ON shop_observations(ts_ms)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_shop ON extraction_jobs(shop_no)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_run ON extraction_events(run_id)`);
  const columns = (db.query("PRAGMA table_info(schema_migrations)").all() as Array<{ name: string }>).map((column) => column.name);
  if (columns.includes("version")) {
    const known = db.query("SELECT version FROM schema_migrations WHERE version = ?").get(SCHEMA_VERSION);
    if (!known) {
      try {
        const fields = ["version", "name", "checksum", "applied_at"].filter((field) => columns.includes(field));
        const values = fields.map((field) => (field === "version" ? SCHEMA_VERSION : field === "name" ? "multi-shop-3 backend jobs" : field === "checksum" ? createHash("sha256").update(SCHEMA_VERSION).digest("hex") : new Date().toISOString()));
        db.query(`INSERT INTO schema_migrations (${fields.join(", ")}) VALUES (${fields.map(() => "?").join(", ")})`).run(...values);
      } catch {
        // Регистрация версии не должна блокировать работу: таблицы уже созданы идемпотентно.
      }
    }
  }
}

export function observationHash(parts: Array<string | number | null>): string {
  return createHash("sha256").update(parts.map((part) => (part === null ? "\\N" : String(part))).join("|")).digest("hex");
}

export const JOB_STATUSES = ["QUEUED", "PREFLIGHT", "RUNNING", "NORMALIZING", "SAVING", "VERIFYING", "SUCCESS", "PARTIAL", "NO_DATA", "FAILED", "CANCELLED", "INTERRUPTED"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
