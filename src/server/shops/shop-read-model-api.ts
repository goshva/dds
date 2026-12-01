import { Hono } from "hono";

import { notAvailable, ok } from "../api";
import type { JobsStore } from "./jobs-store";
import { getMetricProfile } from "./metric-profile";
import { normalizeShopNo } from "./shop-identity";
import { forecastStatusOf, interpretQuality, metricStatusOf, reasonForQuality, type DataStatus, type HistoryStatus, type QualityStatus } from "./shop-read-model-quality";
import { parseReadModelQuery } from "./shop-read-model-validate";

const SOURCE = "multi_shop_read_model";

export interface ReadModelApiDeps {
  store: JobsStore;
}

/** Read-only Read Model фактических данных; использует тот же JobsStore, что Runner и jobs API. */
export function readModelRoutes(deps: ReadModelApiDeps): Hono {
  const app = new Hono();

  app.get("/api/multi-shop/shops/:shopNo/read-model/status", (context) => {
    const parsed = parseReadModelQuery(context.req.query(), { range: false, limit: false });
    if (!parsed.ok) return context.json(notAvailable(parsed.code, SOURCE), 400);
    const profile = getMetricProfile(parsed.value.metricProfileId);
    if (!profile) return context.json(notAvailable("METRIC_PROFILE_NOT_FOUND", SOURCE), 400);
    const shopNo = normalizeShopNo(context.req.param("shopNo"));
    if (shopNo === null) return context.json(notAvailable("INVALID_SHOPNO", SOURCE), 400);

    const result = deps.store.readShopMetricSeries({ shopNo, metricProfileId: parsed.value.metricProfileId });
    const quality = result.ok ? interpretQuality(result.series.quality) : { status: "INCOMPLETE" as QualityStatus, mandatoryChecks: null, verification: null };
    let dataStatus: DataStatus;
    let historyStatus: HistoryStatus;
    let reason: string | null;
    if (!result.ok) {
      dataStatus = result.code === "NO_DATA" ? "NO_DATA" : "NOT_READY";
      historyStatus = result.code === "NO_DATA" ? "NO_DATA" : "NOT_READY";
      reason = result.code;
    } else if (quality.status === "PASS") {
      dataStatus = "READY";
      historyStatus = "READY";
      reason = null;
    } else {
      dataStatus = quality.status === "FAIL" ? "NOT_READY" : "QUALITY_INCOMPLETE";
      historyStatus = "NOT_READY";
      reason = reasonForQuality(quality.status);
    }
    return context.json(ok({
      shopNo,
      metricProfileId: parsed.value.metricProfileId,
      sourceStatus: "NOT_CHECKED",
      dataStatus,
      metricStatus: metricStatusOf(profile.semanticsStatus),
      historyStatus,
      forecastStatus: result.ok ? forecastStatusOf(result.series) : "DISABLED",
      qualityStatus: quality.status,
      runId: result.ok ? result.series.runId : null,
      jobFinishedAt: result.ok ? result.series.jobFinishedAt : null,
      reason,
    }, SOURCE));
  });

  app.get("/api/multi-shop/shops/:shopNo/read-model/overview", (context) => {
    const parsed = parseReadModelQuery(context.req.query(), { range: false, limit: false });
    if (!parsed.ok) return context.json(notAvailable(parsed.code, SOURCE), 400);
    const profile = getMetricProfile(parsed.value.metricProfileId);
    if (!profile) return context.json(notAvailable("METRIC_PROFILE_NOT_FOUND", SOURCE), 400);
    const shopNo = normalizeShopNo(context.req.param("shopNo"));
    if (shopNo === null) return context.json(notAvailable("INVALID_SHOPNO", SOURCE), 400);

    const result = deps.store.readShopMetricSeries({ shopNo, metricProfileId: parsed.value.metricProfileId });
    if (!result.ok) return context.json(notAvailable(result.code, SOURCE));
    const series = result.series;
    const quality = interpretQuality(series.quality);
    if (quality.status !== "PASS") return context.json(notAvailable(reasonForQuality(quality.status) ?? "QUALITY_INCOMPLETE", SOURCE));
    const last = series.observations[series.observations.length - 1] ?? null;
    const limitations: string[] = [];
    if (series.semanticsStatus === "PROVISIONAL") limitations.push("metric semantics PROVISIONAL");
    if (series.timezoneStatus !== "CONFIRMED") limitations.push(`timezone ${series.timezone ?? "unknown"} is ${series.timezoneStatus}`);
    if (series.truncated) limitations.push("history truncated by limit");
    return context.json(ok({
      shopNo: series.shopNo,
      runId: series.runId,
      jobStatus: series.jobStatus,
      jobKind: series.jobKind,
      datasetId: series.datasetId,
      metricProfileId: series.metricProfileId,
      metricName: series.metricName,
      unit: series.unit,
      semanticsStatus: series.semanticsStatus,
      canonicalOperation: series.canonicalOperation,
      forecastEligible: series.forecastEligible,
      timeField: series.timeField,
      timeGrain: series.timeGrain,
      timezone: series.timezone,
      timezoneStatus: series.timezoneStatus,
      configVersion: series.configVersion,
      requestedFrom: series.requestedFrom,
      requestedTo: series.requestedTo,
      firstDate: series.firstDate,
      lastDate: series.lastDate,
      observationsCount: series.observationsCount,
      lastObservation: last ? { date: last.date, value: last.value, unit: last.unit, sourceTsMs: last.sourceTsMs, dateSource: last.dateSource } : null,
      qualityStatus: quality.status,
      quality: series.quality,
      jobFinishedAt: series.jobFinishedAt,
      provenance: { source: "shop_metric_observations", runId: series.runId, configVersion: series.configVersion, generatedAt: new Date().toISOString() },
      limitations,
    }, SOURCE));
  });

  app.get("/api/multi-shop/shops/:shopNo/read-model/history", (context) => {
    const parsed = parseReadModelQuery(context.req.query(), { range: true, limit: true });
    if (!parsed.ok) return context.json(notAvailable(parsed.code, SOURCE), 400);
    const profile = getMetricProfile(parsed.value.metricProfileId);
    if (!profile) return context.json(notAvailable("METRIC_PROFILE_NOT_FOUND", SOURCE), 400);
    const shopNo = normalizeShopNo(context.req.param("shopNo"));
    if (shopNo === null) return context.json(notAvailable("INVALID_SHOPNO", SOURCE), 400);

    const result = deps.store.readShopMetricSeries({ shopNo, metricProfileId: parsed.value.metricProfileId, from: parsed.value.from, to: parsed.value.to, limit: parsed.value.limit });
    if (!result.ok) return context.json(notAvailable(result.code, SOURCE));
    const series = result.series;
    const quality = interpretQuality(series.quality);
    if (quality.status !== "PASS") return context.json(notAvailable(reasonForQuality(quality.status) ?? "QUALITY_INCOMPLETE", SOURCE));
    return context.json(ok({
      shopNo: series.shopNo,
      runId: series.runId,
      jobStatus: series.jobStatus,
      metricProfileId: series.metricProfileId,
      metricName: series.metricName,
      unit: series.unit,
      semanticsStatus: series.semanticsStatus,
      canonicalOperation: series.canonicalOperation,
      forecastEligible: series.forecastEligible,
      timeField: series.timeField,
      timeGrain: series.timeGrain,
      timezone: series.timezone,
      timezoneStatus: series.timezoneStatus,
      configVersion: series.configVersion,
      requestedFrom: series.requestedFrom,
      requestedTo: series.requestedTo,
      observationsCount: series.observationsCount,
      observations: series.observations,
      gaps: series.gaps,
      quality: series.quality,
      qualityStatus: quality.status,
      truncated: series.truncated,
      nextFrom: series.nextFrom,
    }, SOURCE));
  });

  return app;
}
