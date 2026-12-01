import type { Database } from "bun:sqlite";

import { deserializeSnapshot, type JobConfigSnapshot } from "./job-snapshot";
import { getMetricProfile } from "./metric-profile";
import { normalizeShopNo } from "./shop-identity";
import type {
  JobMetricObservations,
  JobMetricObservationsQuery,
  JobMetricObservationsResult,
  MetricObservationRow,
  ShopMetricQualityCheck,
  ShopMetricSeries,
  ShopMetricSeriesQuery,
  ShopMetricSeriesResult,
} from "./shop-metric-read-types";

/**
 * Shop-scoped чтение фактических дневных данных.
 * Источник — только `extraction_jobs` + `shop_metric_observations` + `extraction_quality`.
 */

const DAY_MS = 86_400_000;
const MAX_GAP_DAYS = 3660;
const DEFAULT_LIMIT = 5000;
const MAX_LIMIT = 5000;
/** Размер порции последовательного чтения кандидатов: вся история заданий в память не загружается. */
const CANDIDATE_CHUNK = 50;

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function normalizeLimit(limit: number | undefined): number {
  return Number.isInteger(limit) && (limit ?? 0) > 0 ? Math.min(limit!, MAX_LIMIT) : DEFAULT_LIMIT;
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Пропуски только внутри фактически возвращённой страницы: дни, не прочитанные из-за LIMIT
 * или лежащие за пределами покрытия выборки, отсутствующими не объявляются.
 */
function pageGaps(dates: readonly string[], from: string | null, to: string | null): string[] {
  if (dates.length === 0) return [];
  const present = new Set(dates);
  const sorted = [...dates].sort();
  const firstDate = sorted[0]!;
  const lastDate = sorted[sorted.length - 1]!;
  const lastDateExclusive = addDays(lastDate, 1);
  const start = from && from > firstDate ? from : firstDate;
  const endExclusive = to && to < lastDateExclusive ? to : lastDateExclusive;
  const startMs = Date.parse(`${start}T00:00:00Z`);
  const endMs = Date.parse(`${endExclusive}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];
  const gaps: string[] = [];
  for (let ms = startMs, day = 0; ms < endMs && day < MAX_GAP_DAYS; ms += DAY_MS, day++) {
    const date = new Date(ms).toISOString().slice(0, 10);
    if (!present.has(date)) gaps.push(date);
  }
  return gaps;
}

function readQuality(db: Database, runId: string): ShopMetricQualityCheck[] {
  return (db.query(`SELECT check_name, status, details FROM extraction_quality WHERE run_id = ? ORDER BY id ASC`).all(runId) as Array<Record<string, unknown>>)
    .map((row) => ({ name: String(row.check_name), status: String(row.status), details: text(row.details) }));
}

/** SQL-фильтр всегда содержит run_id И shop_no: чужой магазин не читается даже при неверном runId. */
function readObservations(db: Database, runId: string, shopNo: string, metricProfileIds: readonly string[], from: string | null, to: string | null, limit: number): { rows: MetricObservationRow[]; total: number } {
  const placeholders = metricProfileIds.map(() => "?").join(", ");
  const conditions = ["run_id = ?", "shop_no = ?", `metric_profile_id IN (${placeholders})`];
  const params: Array<string | number> = [runId, shopNo, ...metricProfileIds];
  if (from) { conditions.push("date >= ?"); params.push(from); }
  if (to) { conditions.push("date < ?"); params.push(to); }
  const where = conditions.join(" AND ");
  const total = Number((db.query(`SELECT COUNT(*) AS count FROM shop_metric_observations WHERE ${where}`).get(...params) as { count: number }).count);
  const stored = db.query(`SELECT date, value, unit, metric_profile_id, semantics_status, source_ts_ms, date_source FROM shop_metric_observations WHERE ${where} ORDER BY date ASC LIMIT ?`).all(...params, limit) as Array<Record<string, unknown>>;
  const rows = stored.map((row) => ({
    date: String(row.date),
    value: row.value === null || row.value === undefined ? null : Number(row.value),
    unit: String(row.unit),
    metricProfileId: String(row.metric_profile_id),
    semanticsStatus: String(row.semantics_status) as MetricObservationRow["semanticsStatus"],
    sourceTsMs: row.source_ts_ms === null || row.source_ts_ms === undefined ? null : Number(row.source_ts_ms),
    dateSource: String(row.date_source),
  }));
  return { rows, total };
}

/** Наблюдения конкретного задания: runId + shopNo + зарегистрированные метрики + окно [from, to). */
export function readJobMetricObservations(db: Database, query: JobMetricObservationsQuery): JobMetricObservationsResult {
  const shopNo = normalizeShopNo(query.shopNo);
  if (shopNo === null) return { ok: false, code: "INVALID_SHOPNO" };
  const runId = String(query.runId ?? "").trim();
  if (!runId) return { ok: false, code: "INVALID_RUN_ID" };
  const metricProfileIds = Array.isArray(query.metricProfileIds) ? query.metricProfileIds.map(String) : [];
  if (metricProfileIds.length === 0) return { ok: false, code: "METRIC_PROFILE_NOT_FOUND" };
  for (const id of metricProfileIds) if (!getMetricProfile(id)) return { ok: false, code: "METRIC_PROFILE_NOT_FOUND" };

  const jobRow = db.query(`SELECT id, requested_from, requested_to FROM extraction_jobs WHERE id = ? AND shop_no = ?`).get(runId, shopNo) as Record<string, unknown> | null;
  if (!jobRow) return { ok: false, code: "JOB_NOT_FOUND" };
  const from = query.from ?? null;
  const to = query.to ?? null;
  const { rows: observations, total } = readObservations(db, runId, shopNo, metricProfileIds, from, to, normalizeLimit(query.limit));
  if (observations.length === 0) return { ok: false, code: "NO_DATA" };
  const dates = observations.map((observation) => observation.date);
  const truncated = total > observations.length;
  const lastDate = dates[dates.length - 1]!;
  const data: JobMetricObservations = {
    runId,
    shopNo,
    metricProfileIds,
    requestedFrom: from ?? text(jobRow.requested_from),
    requestedTo: to ?? text(jobRow.requested_to),
    firstDate: dates[0]!,
    lastDate,
    observationsCount: observations.length,
    totalObservations: total,
    truncated,
    nextFrom: truncated ? addDays(lastDate, 1) : null,
    observations,
    gaps: pageGaps(dates, from, to),
    quality: readQuality(db, runId),
  };
  return { ok: true, data };
}

/** Последнее успешное Saved Metric задание магазина: последовательный поиск порциями по 50 кандидатов. */
function findLatestSuccessfulJob(db: Database, shopNo: string, metricProfileId: string): { row: Record<string, unknown>; snapshot: JobConfigSnapshot } | null {
  const sql = `SELECT id, status, job_kind, snapshot_json, requested_from, requested_to, finished_at, created_at FROM extraction_jobs WHERE shop_no = ? AND job_kind = 'saved_metric' AND status = 'SUCCESS' ORDER BY finished_at DESC, created_at DESC, rowid DESC LIMIT ? OFFSET ?`;
  for (let offset = 0; ; offset += CANDIDATE_CHUNK) {
    const chunk = db.query(sql).all(shopNo, CANDIDATE_CHUNK, offset) as Array<Record<string, unknown>>;
    if (chunk.length === 0) return null;
    for (const row of chunk) {
      const snapshot = deserializeSnapshot(text(row.snapshot_json));
      if (!snapshot) continue; // §3: задание без корректного snapshot источником не является
      if (!snapshot.metricProfileIds.includes(metricProfileId)) continue; // §3: соответствие зарегистрированным metricProfileIds
      return { row, snapshot };
    }
    if (chunk.length < CANDIDATE_CHUNK) return null;
  }
}

/** Полный контракт серии: поля задания, snapshot, наблюдения и обязательные проверки. */
export function readShopMetricSeries(db: Database, query: ShopMetricSeriesQuery): ShopMetricSeriesResult {
  const shopNo = normalizeShopNo(query.shopNo);
  if (shopNo === null) return { ok: false, code: "INVALID_SHOPNO" };
  const profile = getMetricProfile(query.metricProfileId);
  if (!profile) return { ok: false, code: "METRIC_PROFILE_NOT_FOUND" };
  const found = findLatestSuccessfulJob(db, shopNo, profile.metricProfileId);
  if (!found) return { ok: false, code: "JOB_NOT_FOUND" };
  const observed = readJobMetricObservations(db, { runId: String(found.row.id), shopNo, metricProfileIds: [profile.metricProfileId], from: query.from ?? null, to: query.to ?? null, limit: query.limit });
  if (!observed.ok) return observed;
  const data = observed.data;
  const series: ShopMetricSeries = {
    shopNo,
    runId: data.runId,
    jobStatus: String(found.row.status),
    jobKind: String(found.row.job_kind),
    datasetId: found.snapshot.datasetId,
    metricProfileId: profile.metricProfileId,
    metricName: found.snapshot.metricName ?? profile.metricName,
    unit: profile.unit,
    semanticsStatus: profile.semanticsStatus,
    canonicalOperation: profile.canonicalOperation,
    forecastEligible: profile.forecastEligible,
    timeField: found.snapshot.timeField ?? null,
    timeGrain: found.snapshot.timeGrain ?? null,
    timezone: found.snapshot.timezone ?? null,
    timezoneStatus: found.snapshot.timezoneStatus ?? "NOT_CONFIRMED",
    configVersion: found.snapshot.configVersion ?? null,
    requestedFrom: data.requestedFrom,
    requestedTo: data.requestedTo,
    firstDate: data.firstDate,
    lastDate: data.lastDate,
    observationsCount: data.observationsCount,
    observations: data.observations,
    jobFinishedAt: text(found.row.finished_at),
    truncated: data.truncated,
    nextFrom: data.nextFrom,
    gaps: data.gaps,
    quality: data.quality,
  };
  return { ok: true, series };
}
