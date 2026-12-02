import type { Database } from "bun:sqlite";

import { decodeCursor, encodeCursor, CURSOR_VERSION, type CursorPayload } from "./shop-metric-cursor";
import { isCalendarDate } from "./calendar-date";
import { addDays, pageGaps } from "./shop-metric-gaps";
import { resolveJob } from "./shop-metric-jobs";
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

const DEFAULT_LIMIT = 5000;
const MAX_LIMIT = 5000;

interface Window { from: string | null; to: string | null }
interface Position { date: string; id: number }

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function normalizeLimit(limit: number | undefined): number {
  return Number.isInteger(limit) && (limit ?? 0) > 0 ? Math.min(limit!, MAX_LIMIT) : DEFAULT_LIMIT;
}
export function mapObservationRow(row: Record<string, unknown>): MetricObservationRow {
  return {
    date: String(row.date),
    value: row.value === null || row.value === undefined ? null : Number(row.value),
    unit: String(row.unit),
    metricProfileId: String(row.metric_profile_id),
    semanticsStatus: String(row.semantics_status) as MetricObservationRow["semanticsStatus"],
    sourceTsMs: row.source_ts_ms === null || row.source_ts_ms === undefined ? null : Number(row.source_ts_ms),
    dateSource: String(row.date_source),
  };
}

export function readQuality(db: Database, runId: string): ShopMetricQualityCheck[] {
  return (db.query(`SELECT check_name, status, details FROM extraction_quality WHERE run_id = ? ORDER BY id ASC`).all(runId) as Array<Record<string, unknown>>)
    .map((row) => ({ name: String(row.check_name), status: String(row.status), details: text(row.details) }));
}

/** Одна страница наблюдений: позиция продолжения — keyset по (date, id), устойчивый к дублям дат. */
function readPage(db: Database, runId: string, shopNo: string, metricProfileIds: readonly string[], window: Window, limit: number, position: Position | null): { rows: MetricObservationRow[]; total: number; lastId: number | null; hasMore: boolean; nextDate: string | null } {
  const placeholders = metricProfileIds.map(() => "?").join(", ");
  const base = ["run_id = ?", "shop_no = ?", `metric_profile_id IN (${placeholders})`];
  const baseParams: Array<string | number> = [runId, shopNo, ...metricProfileIds];
  if (window.from) { base.push("date >= ?"); baseParams.push(window.from); }
  if (window.to) { base.push("date < ?"); baseParams.push(window.to); }
  const total = Number((db.query(`SELECT COUNT(*) AS count FROM shop_metric_observations WHERE ${base.join(" AND ")}`).get(...baseParams) as { count: number }).count);
  const conditions = [...base];
  const params = [...baseParams];
  if (position) { conditions.push("(date > ? OR (date = ? AND id > ?))"); params.push(position.date, position.date, position.id); }
  const stored = db.query(`SELECT id, date, value, unit, metric_profile_id, semantics_status, source_ts_ms, date_source FROM shop_metric_observations WHERE ${conditions.join(" AND ")} ORDER BY date ASC, id ASC LIMIT ?`).all(...params, limit + 1) as Array<Record<string, unknown>>;
  const hasMore = stored.length > limit;
  const page = hasMore ? stored.slice(0, limit) : stored;
  const nextRow = hasMore ? stored[limit]! : null;
  return {
    rows: page.map(mapObservationRow),
    total,
    lastId: page.length > 0 ? Number(page[page.length - 1]!.id) : null,
    hasMore,
    nextDate: nextRow ? String(nextRow.date) : null,
  };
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

  let cursor: CursorPayload | null = null;
  if (query.cursor !== undefined && query.cursor !== null && query.cursor !== "") {
    const decoded = decodeCursor(String(query.cursor));
    if (!decoded.ok) return { ok: false, code: "INVALID_CURSOR" };
    cursor = decoded.value;
    if (cursor.shopNo !== shopNo || cursor.runId !== runId || metricProfileIds.length !== 1 || metricProfileIds[0] !== cursor.metricProfileId) return { ok: false, code: "CURSOR_MISMATCH" };
    const requestFrom = query.from === undefined || query.from === null || query.from === "" ? null : String(query.from);
    const requestTo = query.to === undefined || query.to === null || query.to === "" ? null : String(query.to);
    if (requestFrom !== null && requestFrom !== cursor.from) return { ok: false, code: "CURSOR_MISMATCH" };
    if (requestTo !== null && requestTo !== cursor.to) return { ok: false, code: "CURSOR_MISMATCH" };
  }
  const window: Window = cursor
    ? { from: cursor.from, to: cursor.to }
    : { from: query.from ?? null, to: query.to ?? null };
  const limit = normalizeLimit(query.limit);
  const position: Position | null = cursor ? { date: cursor.lastDate, id: cursor.lastId } : null;
  const { rows, total, lastId, hasMore, nextDate } = readPage(db, runId, shopNo, metricProfileIds, window, limit, position);
  if (rows.length === 0) return { ok: false, code: "NO_DATA" };
  const dates = rows.map((row) => row.date);
  const lastDate = dates[dates.length - 1]!;
  // Курсор выпускается только для календарно корректной последней даты и ровно одной метрики:
  // иначе сервер выдал бы токен, который сам же отвергнет при продолжении.
  const nextCursor = hasMore && lastId !== null && metricProfileIds.length === 1 && isCalendarDate(lastDate)
    ? encodeCursor({ v: CURSOR_VERSION, runId, shopNo, metricProfileId: metricProfileIds[0]!, from: window.from, to: window.to, lastDate, lastId })
    : null;
  // nextFrom безопасен только если следующая строка лежит на более поздней дате:
  // иначе продолжение по дате потеряло бы строки той же даты, и клиенту нужен nextCursor.
  const nextFrom = hasMore && nextDate !== lastDate ? addDays(lastDate, 1) : null;
  const data: JobMetricObservations = {
    runId,
    shopNo,
    metricProfileIds,
    requestedFrom: window.from ?? text(jobRow.requested_from),
    requestedTo: window.to ?? text(jobRow.requested_to),
    firstDate: dates[0]!,
    lastDate,
    observationsCount: rows.length,
    pageObservationsCount: rows.length,
    totalObservations: total,
    truncated: hasMore,
    nextFrom,
    nextCursor,
    observations: rows,
    gaps: pageGaps({ dates, previousLastDate: cursor?.lastDate ?? null, to: window.to, truncated: hasMore }),
    quality: readQuality(db, runId),
  };
  return { ok: true, data };
}

/** Полный контракт серии: поля задания, snapshot, наблюдения страницы и обязательные проверки. */
export function readShopMetricSeries(db: Database, query: ShopMetricSeriesQuery): ShopMetricSeriesResult {
  const shopNo = normalizeShopNo(query.shopNo);
  if (shopNo === null) return { ok: false, code: "INVALID_SHOPNO" };
  const profile = getMetricProfile(query.metricProfileId);
  if (!profile) return { ok: false, code: "METRIC_PROFILE_NOT_FOUND" };

  let pinnedRunId = query.runId === undefined || query.runId === null || query.runId === "" ? null : String(query.runId);
  if (query.cursor !== undefined && query.cursor !== null && query.cursor !== "") {
    const decoded = decodeCursor(String(query.cursor));
    if (!decoded.ok) return { ok: false, code: "INVALID_CURSOR" };
    if (decoded.value.shopNo !== shopNo || decoded.value.metricProfileId !== profile.metricProfileId) return { ok: false, code: "CURSOR_MISMATCH" };
    if (pinnedRunId !== null && pinnedRunId !== decoded.value.runId) return { ok: false, code: "CURSOR_MISMATCH" };
    pinnedRunId = decoded.value.runId;
  }

  const found = resolveJob(db, shopNo, profile.metricProfileId, pinnedRunId);
  if (!found) return { ok: false, code: "JOB_NOT_FOUND" };
  const observed = readJobMetricObservations(db, {
    runId: String(found.row.id),
    shopNo,
    metricProfileIds: [profile.metricProfileId],
    cursor: query.cursor ?? null,
    from: query.from ?? null,
    to: query.to ?? null,
    limit: query.limit,
  });
  if (!observed.ok) return observed;
  const data = observed.data;
  const series: ShopMetricSeries = {
    shopNo,
    runId: data.runId,
    jobStatus: String(found.row.status),
    jobKind: String(found.row.job_kind),
    datasetId: typeof found.snapshot.datasetId === "number" ? found.snapshot.datasetId : null,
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
    pageObservationsCount: data.pageObservationsCount,
    totalObservations: data.totalObservations,
    observations: data.observations,
    jobFinishedAt: text(found.row.finished_at),
    truncated: data.truncated,
    nextFrom: data.nextFrom,
    nextCursor: data.nextCursor,
    gaps: data.gaps,
    quality: data.quality,
  };
  return { ok: true, series };
}
