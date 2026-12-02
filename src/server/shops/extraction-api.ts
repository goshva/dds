import { Hono } from "hono";
import { ok, notAvailable } from "../api";
import type { JobsStore } from "./jobs-store";
import type { Runner, SourceAdapter, PreflightInput } from "./jobs-runner";
import type { ShopLookupService } from "./shop-lookup";
import { getActiveSourceProfile, getProfileById } from "./source-profile";
import { resolveMetricsForSource, type TimeGrain } from "./metric-profile";
import { resolveTimeDimension } from "./time-dimension";
import { freezeSnapshot } from "./job-snapshot";
import { isCalendarDate } from "./calendar-date";
import { buildDryRunReport, type BenchmarkPreflightService } from "./benchmark-preflight";
export { isCalendarDate } from "./calendar-date";

export interface MultiShopApiDeps {
  store: JobsStore;
  runner: Runner;
  adapter: SourceAdapter;
  lookup?: ShopLookupService;
  /** MS3-01: пакетный preflight эталонных магазинов; без зависимости endpoint отвечает 503. */
  benchmarks?: BenchmarkPreflightService;
  defaultPageSize?: number;
  maxPages?: number;
}

const SHOP_RE = /^\d{3,6}$/;
const SOURCE = "multi_shop_jobs";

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

  // MS3-01: read-only пакетная проверка эталонных магазинов. Job не создаётся, данные не изменяются.
  app.post("/api/multi-shop/benchmarks/preflight", async (context) => {
    if (!deps.benchmarks) return context.json(notAvailable("SOURCE_UNAVAILABLE", SOURCE), 503);
    const body = (await context.req.json().catch(() => ({}))) as Record<string, unknown>;
    const dryRun = body.dryRun === true;
    if (dryRun) return context.json(ok(buildDryRunReport(), SOURCE));
    if (body.shops !== undefined && !Array.isArray(body.shops)) return context.json(notAvailable("INVALID_SHOPS", SOURCE), 400);
    const shops = (body.shops as unknown[] | undefined)?.map((value) => String(value));
    if (shops && shops.some((shop) => !SHOP_RE.test(shop.trim()))) return context.json(notAvailable("INVALID_SHOPNO", SOURCE), 400);
    try {
      const report = await deps.benchmarks.run(shops && shops.length > 0 ? { shops } : undefined);
      return context.json(ok(report, SOURCE));
    } catch {
      // Внутренние детали не раскрываются: стабильный код, без message источника.
      return context.json(notAvailable("SOURCE_UNAVAILABLE", SOURCE), 503);
    }
  });

  app.post("/api/multi-shop/jobs", async (context) => {
    const body = (await context.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = validateJobInput(body);
    if (!parsed.ok) return context.json(notAvailable(parsed.code, SOURCE), 400);
    const id = deps.runner.createJobId();
    const savedMetric = parsed.value.metricProfileIds.length > 0;
    // Ключ идемпотентности: один и тот же в snapshot и в БД (не NULL при автоматической генерации).
    const idempotencyKey = savedMetric ? (parsed.value.idempotencyKey ?? `auto-${id}`) : null;
    // Saved Metric: dataset берётся только из доверенного профиля, произвольный dataset от клиента запрещён.
    let datasetId = parsed.value.datasetId;
    let snapshot = null as ReturnType<typeof freezeSnapshot> | null;
    let jobKind = "legacy_columns";
    if (savedMetric) {
      // dataset НИКОГДА не берётся из тела запроса: только из доверенного профиля.
      const source = parsed.value.sourceProfileId ? getProfileById(parsed.value.sourceProfileId) : getActiveSourceProfile();
      if (!source) return context.json(notAvailable("SOURCE_PROFILE_NOT_FOUND", SOURCE), 404);
      if (body.datasetId !== undefined && Number(body.datasetId) !== source.datasetId) return context.json(notAvailable("INVALID_DATASET", SOURCE), 400);
      const metrics = resolveMetricsForSource(source.datasetId, parsed.value.metricProfileIds);
      if (!metrics.ok) return context.json(notAvailable(metrics.code, SOURCE), 400);
      const dimension = resolveTimeDimension(source, parsed.value.timeField ?? source.dailyTimeField, (parsed.value.timeGrain ?? "day") as TimeGrain);
      if (!dimension.ok) return context.json(notAvailable(dimension.code, SOURCE), 400);
      datasetId = source.datasetId;
      snapshot = freezeSnapshot({ shopNo: parsed.value.shopNo, from: parsed.value.from, to: parsed.value.to, timeField: dimension.dim.field, timeGrain: dimension.dim.grain, idempotencyKey: idempotencyKey! }, source, metrics.metrics, { pageSize: parsed.value.pageSize, rowLimit: parsed.value.pageSize });
      jobKind = "saved_metric";
    }
    // Атомарное решение CREATED / REUSED / ACTIVE принимается в одной SQLite-транзакции.
    const admission = deps.store.createJobIdempotent({ id, shopNo: parsed.value.shopNo, datasetId, requestedFrom: parsed.value.from, requestedTo: parsed.value.to, pageSize: parsed.value.pageSize, snapshot, idempotencyKey, jobKind });
    if (admission.outcome === "REUSED") return context.json(ok(admission.job, SOURCE));
    if (admission.outcome === "ACTIVE") return context.json(notAvailable("JOB_ALREADY_ACTIVE", SOURCE), 409);
    const runId = admission.job.id;
    deps.store.appendEvent(runId, "INFO", `TASK CREATED shopno=${parsed.value.shopNo} dataset=${datasetId} kind=${jobKind}${admission.job.retryOfJobId ? ` retryOf=${admission.job.retryOfJobId}` : ""}`);
    deps.store.appendEvent(runId, "INFO", `PERIOD ${parsed.value.from ?? "auto"}..${parsed.value.to ?? "auto"} pageSize=${parsed.value.pageSize}`);
    if (snapshot) deps.store.appendEvent(runId, "INFO", `SNAPSHOT ${snapshot.configVersion} metrics=${snapshot.metricProfileIds.join(",")} time=${snapshot.timeField}/${snapshot.timeGrain} tz=${snapshot.timezone}(${snapshot.timezoneStatus})`);
    void deps.runner.run(runId);
    return context.json(ok(admission.job, SOURCE), 201);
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
