import { Hono } from "hono";
import { ok, notAvailable } from "../api";
import type { JobsStore } from "./jobs-store";
import type { Runner, SourceAdapter, PreflightInput } from "./jobs-runner";
import type { ShopLookupService } from "./shop-lookup";
import { getProfileByDatasetId, getProfileById } from "./source-profile";
import { resolveMetricsForSource, type TimeGrain } from "./metric-profile";
import { resolveTimeDimension } from "./time-dimension";
import { freezeSnapshot } from "./job-snapshot";

export interface MultiShopApiDeps {
  store: JobsStore;
  runner: Runner;
  adapter: SourceAdapter;
  lookup?: ShopLookupService;
  defaultPageSize?: number;
  maxPages?: number;
}

const SHOP_RE = /^\d{3,6}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SOURCE = "multi_shop_jobs";
const ACTIVE_STATUSES = ["QUEUED", "PREFLIGHT", "RUNNING", "NORMALIZING", "SAVING", "VERIFYING"];
const REUSABLE_STATUSES = ["SUCCESS", "PARTIAL", "NO_DATA"];

export interface JobInput {
  shopNo: string;
  datasetId: number;
  from: string | null;
  to: string | null;
  pageSize: number;
  sourceProfileId: string | null;
  metricProfileIds: string[];
  timeField: string | null;
  timeGrain: string | null;
  idempotencyKey: string | null;
}

/** Календарная проверка: формат и реальность даты (2026-02-30 недопустима). */
export function isCalendarDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return date.getUTCFullYear() === Number(year) && date.getUTCMonth() === Number(month) - 1 && date.getUTCDate() === Number(day);
}

/** Валидация параметров задания: shopNo обязателен, диапазон дат проверяется на backend. */
export function validateJobInput(body: Record<string, unknown>): { ok: true; value: JobInput } | { ok: false; code: string } {
  const shopNo = String(body.shopNo ?? "").trim();
  if (!SHOP_RE.test(shopNo)) return { ok: false, code: "INVALID_SHOPNO" };
  if (body.metricProfileIds !== undefined && !Array.isArray(body.metricProfileIds)) return { ok: false, code: "INVALID_METRIC_PROFILES" };
  const metricProfileIds = (body.metricProfileIds as unknown[] | undefined)?.map((value) => String(value)) ?? [];
  const datasetId = body.datasetId === undefined ? 3035 : Number(body.datasetId);
  if (!Number.isInteger(datasetId) || datasetId <= 0) return { ok: false, code: "INVALID_DATASET" };
  const from = body.from === undefined || body.from === null || body.from === "" ? null : String(body.from);
  const to = body.to === undefined || body.to === null || body.to === "" ? null : String(body.to);
  if (from !== null && !isCalendarDate(from)) return { ok: false, code: "INVALID_FROM" };
  if (to !== null && !isCalendarDate(to)) return { ok: false, code: "INVALID_TO" };
  if (from && to && from >= to) return { ok: false, code: "INVALID_RANGE" };
  const pageSize = body.pageSize === undefined ? 1000 : Number(body.pageSize);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 5000) return { ok: false, code: "INVALID_PAGE_SIZE" };
  return {
    ok: true,
    value: {
      shopNo, datasetId, from, to, pageSize,
      sourceProfileId: body.sourceProfileId === undefined ? null : String(body.sourceProfileId),
      metricProfileIds,
      timeField: body.timeField === undefined ? null : String(body.timeField),
      timeGrain: body.timeGrain === undefined ? null : String(body.timeGrain),
      idempotencyKey: body.idempotencyKey === undefined ? null : String(body.idempotencyKey),
    },
  };
}

export function multiShopRoutes(deps: MultiShopApiDeps): Hono {
  const app = new Hono();
  const pageSizeDefault = deps.defaultPageSize ?? 1000;

  app.get("/api/multi-shop/shops/:shopNo", async (context) => {
    if (!deps.lookup) return context.json(notAvailable("SOURCE_UNAVAILABLE", SOURCE), 503);
    try {
      const result = await deps.lookup.lookup(context.req.param("shopNo"));
      if (result.code === "SHOP_FOUND") return context.json(ok({ code: "SHOP_FOUND", shopNo: result.shopNo, datasetId: result.datasetId }, SOURCE));
      if (result.code === "UNKNOWN_SHOP") return context.json(notAvailable("UNKNOWN_SHOP", SOURCE), 404);
      if (result.code === "INVALID_SHOPNO") return context.json(notAvailable("INVALID_SHOPNO", SOURCE), 400);
      return context.json(notAvailable("SOURCE_UNAVAILABLE", SOURCE), 503);
    } catch {
      return context.json(notAvailable("SOURCE_UNAVAILABLE", SOURCE), 503);
    }
  });

  app.post("/api/multi-shop/preflight", async (context) => {
    const body = (await context.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = validateJobInput({ ...body, pageSize: body.pageSize ?? pageSizeDefault });
    if (!parsed.ok) return context.json(notAvailable(parsed.code, SOURCE), 400);
    const report = await deps.adapter.preflight(parsed.value as PreflightInput);
    return context.json(ok(report, SOURCE));
  });

  app.post("/api/multi-shop/jobs", async (context) => {
    const body = (await context.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = validateJobInput(body);
    if (!parsed.ok) return context.json(notAvailable(parsed.code, SOURCE), 400);
    const id = deps.runner.createJobId();
    const savedMetric = parsed.value.metricProfileIds.length > 0;
    // Saved Metric: dataset берётся только из доверенного профиля, произвольный dataset от клиента запрещён.
    let datasetId = parsed.value.datasetId;
    let snapshot = null as ReturnType<typeof freezeSnapshot> | null;
    let jobKind = "legacy_columns";
    if (savedMetric) {
      const source = parsed.value.sourceProfileId ? getProfileById(parsed.value.sourceProfileId) : getProfileByDatasetId(parsed.value.datasetId);
      if (!source) return context.json(notAvailable("SOURCE_PROFILE_NOT_FOUND", SOURCE), 404);
      if (body.datasetId !== undefined && Number(body.datasetId) !== source.datasetId) return context.json(notAvailable("INVALID_DATASET", SOURCE), 400);
      const metrics = resolveMetricsForSource(source.datasetId, parsed.value.metricProfileIds);
      if (!metrics.ok) return context.json(notAvailable(metrics.code, SOURCE), 400);
      const dimension = resolveTimeDimension(source, parsed.value.timeField ?? source.dailyTimeField, (parsed.value.timeGrain ?? "day") as TimeGrain);
      if (!dimension.ok) return context.json(notAvailable(dimension.code, SOURCE), 400);
      datasetId = source.datasetId;
      snapshot = freezeSnapshot({ shopNo: parsed.value.shopNo, from: parsed.value.from, to: parsed.value.to, timeField: dimension.dim.field, timeGrain: dimension.dim.grain, idempotencyKey: parsed.value.idempotencyKey ?? `auto-${id}` }, source, metrics.metrics, { pageSize: parsed.value.pageSize, rowLimit: parsed.value.pageSize });
      jobKind = "saved_metric";
    }
    if (parsed.value.idempotencyKey) {
      const existing = deps.store.findByIdempotencyKey(parsed.value.idempotencyKey);
      if (existing) {
        if (REUSABLE_STATUSES.includes(existing.status)) return context.json(ok(existing, SOURCE));
        if (ACTIVE_STATUSES.includes(existing.status)) return context.json(notAvailable("JOB_ALREADY_ACTIVE", SOURCE), 409);
      }
    }
    // Атомарная проверка «одно активное задание» выполняется в SQLite-транзакции, а не в обработчике.
    const admission = deps.store.createJobExclusive({ id, shopNo: parsed.value.shopNo, datasetId, requestedFrom: parsed.value.from, requestedTo: parsed.value.to, pageSize: parsed.value.pageSize, snapshot, idempotencyKey: parsed.value.idempotencyKey, jobKind });
    if (!admission.created) return context.json(notAvailable("JOB_ALREADY_ACTIVE", SOURCE), 409);
    deps.store.appendEvent(id, "INFO", `TASK CREATED shopno=${parsed.value.shopNo} dataset=${datasetId} kind=${jobKind}`);
    deps.store.appendEvent(id, "INFO", `PERIOD ${parsed.value.from ?? "auto"}..${parsed.value.to ?? "auto"} pageSize=${parsed.value.pageSize}`);
    if (snapshot) deps.store.appendEvent(id, "INFO", `SNAPSHOT ${snapshot.configVersion} metrics=${snapshot.metricProfileIds.join(",")} time=${snapshot.timeField}/${snapshot.timeGrain} tz=${snapshot.timezone}(${snapshot.timezoneStatus})`);
    void deps.runner.run(id);
    return context.json(ok(deps.store.getJob(id), SOURCE), 201);
  });

  app.get("/api/multi-shop/jobs", (context) => {
    const limitRaw = Number(context.req.query("limit") ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 50;
    return context.json(ok({ jobs: deps.store.listJobs(limit), limit }, SOURCE));
  });

  app.get("/api/multi-shop/jobs/:id", (context) => {
    const job = deps.store.getJob(context.req.param("id"));
    return job ? context.json(ok(job, SOURCE)) : context.json(notAvailable("UNKNOWN_JOB", SOURCE), 404);
  });

  app.get("/api/multi-shop/jobs/:id/events", (context) => {
    const job = deps.store.getJob(context.req.param("id"));
    if (!job) return context.json(notAvailable("UNKNOWN_JOB", SOURCE), 404);
    return context.json(ok({ runId: job.id, status: job.status, events: deps.store.listEvents(job.id) }, SOURCE));
  });

  app.get("/api/multi-shop/jobs/:id/results", (context) => {
    const job = deps.store.getJob(context.req.param("id"));
    if (!job) return context.json(notAvailable("UNKNOWN_JOB", SOURCE), 404);
    if (job.observationsCount === 0) return context.json(notAvailable(job.status === "NO_DATA" ? "NO_DATA" : "RESULTS_NOT_READY", SOURCE));
    const limit = Number(context.req.query("limit") ?? 100);
    const observations = job.jobKind === "saved_metric" ? deps.store.readMetricObservations(job.id, limit) : deps.store.readObservations(job.id, limit);
    return context.json(ok({ job, observations }, SOURCE));
  });

  app.get("/api/multi-shop/jobs/:id/quality", (context) => {
    const job = deps.store.getJob(context.req.param("id"));
    if (!job) return context.json(notAvailable("UNKNOWN_JOB", SOURCE), 404);
    const checks = deps.store.listQuality(job.id);
    return checks.length > 0 ? context.json(ok({ runId: job.id, checks }, SOURCE)) : context.json(notAvailable("QUALITY_NOT_READY", SOURCE));
  });

  app.get("/api/multi-shop/jobs/:id/storage", (context) => {
    const job = deps.store.getJob(context.req.param("id"));
    if (!job) return context.json(notAvailable("UNKNOWN_JOB", SOURCE), 404);
    // Storage-проверка доступна только после завершения SAVING и VERIFYING (терминальные статусы).
    const terminal = ["SUCCESS", "PARTIAL", "NO_DATA", "FAILED", "CANCELLED", "INTERRUPTED"];
    if (!terminal.includes(job.status)) return context.json(notAvailable("STORAGE_NOT_READY", SOURCE));
    const saved = deps.store.listQuality(job.id).find((check) => check.checkName === "verification");
    if (!saved || !saved.details) return context.json(notAvailable("VERIFICATION_NOT_SAVED", SOURCE));
    // Возвращается сохранённый полный результат первоначальной проверки, а не новые ожидания из observationsCount.
    return context.json(ok(JSON.parse(saved.details), SOURCE));
  });

  app.post("/api/multi-shop/jobs/:id/cancel", (context) => {
    const id = context.req.param("id");
    const job = deps.store.getJob(id);
    if (!job) return context.json(notAvailable("UNKNOWN_JOB", SOURCE), 404);
    const cancelled = deps.runner.cancel(id);
    return cancelled ? context.json(ok({ runId: id, status: "CANCELLED" }, SOURCE)) : context.json(notAvailable("CANCEL_NOT_SUPPORTED", SOURCE));
  });

  return app;
}
