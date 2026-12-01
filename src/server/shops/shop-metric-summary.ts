import type { Database } from "bun:sqlite";

import { resolveJob } from "./shop-metric-jobs";
import { mapObservationRow, readQuality } from "./shop-metric-read";
import { getMetricProfile } from "./metric-profile";
import { normalizeShopNo } from "./shop-identity";
import type { ShopMetricSeriesQuery, ShopMetricSummary, ShopMetricSummaryResult } from "./shop-metric-read-types";

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/**
 * Сводка всей серии выбранного запуска: COUNT/MIN/MAX и последняя запись.
 * Не зависит от page limit и не загружает историю в память; SUM/AVG не выполняются.
 */
export function readShopMetricSummary(db: Database, query: ShopMetricSeriesQuery): ShopMetricSummaryResult {
  const shopNo = normalizeShopNo(query.shopNo);
  if (shopNo === null) return { ok: false, code: "INVALID_SHOPNO" };
  const profile = getMetricProfile(query.metricProfileId);
  if (!profile) return { ok: false, code: "METRIC_PROFILE_NOT_FOUND" };
  const pinnedRunId = query.runId === undefined || query.runId === null || query.runId === "" ? null : String(query.runId);
  const found = resolveJob(db, shopNo, profile.metricProfileId, pinnedRunId);
  if (!found) return { ok: false, code: "JOB_NOT_FOUND" };
  const runId = String(found.row.id);

  const conditions = ["run_id = ?", "shop_no = ?", "metric_profile_id = ?"];
  const params: Array<string | number> = [runId, shopNo, profile.metricProfileId];
  if (query.from) { conditions.push("date >= ?"); params.push(query.from); }
  if (query.to) { conditions.push("date < ?"); params.push(query.to); }
  const where = conditions.join(" AND ");
  const aggregate = db.query(`SELECT COUNT(*) AS total, MIN(date) AS firstDate, MAX(date) AS lastDate FROM shop_metric_observations WHERE ${where}`).get(...params) as { total: number; firstDate: string | null; lastDate: string | null };
  const total = Number(aggregate.total);
  if (total === 0) return { ok: false, code: "NO_DATA" };
  const lastRow = db.query(`SELECT date, value, unit, metric_profile_id, semantics_status, source_ts_ms, date_source FROM shop_metric_observations WHERE ${where} ORDER BY date DESC, id DESC LIMIT 1`).get(...params) as Record<string, unknown> | null;

  const summary: ShopMetricSummary = {
    shopNo,
    runId,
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
    requestedFrom: query.from ?? text(found.row.requested_from),
    requestedTo: query.to ?? text(found.row.requested_to),
    firstDate: aggregate.firstDate,
    lastDate: aggregate.lastDate,
    observationsCount: total,
    totalObservations: total,
    lastObservation: lastRow ? mapObservationRow(lastRow) : null,
    jobFinishedAt: text(found.row.finished_at),
    quality: readQuality(db, runId),
  };
  return { ok: true, summary };
}
