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

    const result = deps.store.readShopMetricSummary({ shopNo, metricProfileId: parsed.value.metricProfileId, runId: parsed.value.runId });
    const quality = result.ok ? interpretQuality(result.summary.quality) : { status: "INCOMPLETE" as QualityStatus, mandatoryChecks: null, verification: null };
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
      forecastStatus: result.ok ? forecastStatusOf(result.summary) : "DISABLED",
      qualityStatus: quality.status,
      runId: result.ok ? result.summary.runId : null,
      jobFinishedAt: result.ok ? result.summary.jobFinishedAt : null,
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

    // Сводка строится отдельным агрегатным запросом и не зависит от page limit.
    const result = deps.store.readShopMetricSummary({ shopNo, metricProfileId: parsed.value.metricProfileId, runId: parsed.value.runId });
    if (!result.ok) return context.json(notAvailable(result.code, SOURCE));
    const summary = result.summary;
    const quality = interpretQuality(summary.quality);
    if (quality.status !== "PASS") return context.json(notAvailable(reasonForQuality(quality.status) ?? "QUALITY_INCOMPLETE", SOURCE));
    const limitations: string[] = [];
    if (summary.semanticsStatus === "PROVISIONAL") limitations.push("metric semantics PROVISIONAL");
    if (summary.timezoneStatus !== "CONFIRMED") limitations.push(`timezone ${summary.timezone ?? "unknown"} is ${summary.timezoneStatus}`);
    return context.json(ok({
      shopNo: summary.shopNo,
      runId: summary.runId,
      jobStatus: summary.jobStatus,
      jobKind: summary.jobKind,
      datasetId: summary.datasetId,
      metricProfileId: summary.metricProfileId,
      metricName: summary.metricName,
      unit: summary.unit,
      semanticsStatus: summary.semanticsStatus,
      canonicalOperation: summary.canonicalOperation,
      forecastEligible: summary.forecastEligible,
      timeField: summary.timeField,
      timeGrain: summary.timeGrain,
      timezone: summary.timezone,
      timezoneStatus: summary.timezoneStatus,
      configVersion: summary.configVersion,
      requestedFrom: summary.requestedFrom,
      requestedTo: summary.requestedTo,
      firstDate: summary.firstDate,
      lastDate: summary.lastDate,
      observationsCount: summary.observationsCount,
      totalObservations: summary.totalObservations,
      lastObservation: summary.lastObservation,
      qualityStatus: quality.status,
      quality: summary.quality,
      jobFinishedAt: summary.jobFinishedAt,
      provenance: { source: "shop_metric_observations", runId: summary.runId, configVersion: summary.configVersion, generatedAt: new Date().toISOString() },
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

    const result = deps.store.readShopMetricSeries({
      shopNo,
      metricProfileId: parsed.value.metricProfileId,
      runId: parsed.value.runId,
      cursor: parsed.value.cursor,
      from: parsed.value.from,
      to: parsed.value.to,
      limit: parsed.value.limit,
    });
    if (!result.ok) {
      const status = result.code === "INVALID_CURSOR" || result.code === "CURSOR_MISMATCH" ? 400 : 200;
      return context.json(notAvailable(result.code, SOURCE), status);
    }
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
      pageObservationsCount: series.pageObservationsCount,
      totalObservations: series.totalObservations,
      observations: series.observations,
      gaps: series.gaps,
      quality: series.quality,
      qualityStatus: quality.status,
      truncated: series.truncated,
      nextFrom: series.nextFrom,
      nextCursor: series.nextCursor,
    }, SOURCE));
  });

  return app;
}
