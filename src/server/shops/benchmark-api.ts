/**
 * MS3-01: read-only endpoint пакетной проверки эталонных магазинов.
 * Монтируется внутрь multiShopRoutes; сервис и lookup передаются извне (DI),
 * поэтому endpoint не создаёт Superset-транспорт и не трогает SQLite.
 */
import { Hono } from "hono";
import { ok, notAvailable } from "../api";
import { createShopLookupService, type ShopLookupService } from "./shop-lookup";
import { createDispatchAdapter } from "./index";
import { createBenchmarkPreflightService, type BenchmarkPreflightService } from "./benchmark-preflight";
import { normalizeShopNo } from "./shop-identity";

const SOURCE = "multi_shop_benchmarks";

export interface BenchmarkApiDeps {
  preflight?: BenchmarkPreflightService;
  lookup?: ShopLookupService;
}

/** POST-тело: {} | { shopNo } | { dryRun } | { shopNo, dryRun }. */
function parsePreflightBody(body: Record<string, unknown>): { ok: true; value: { shopNo?: string; dryRun?: boolean } } | { ok: false; code: string } {
  const dryRun = body.dryRun === undefined ? false : body.dryRun === true;
  if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") return { ok: false, code: "INVALID_DRY_RUN" };
  if (body.shopNo === undefined || body.shopNo === null || body.shopNo === "") return { ok: true, value: { dryRun } };
  const shopNo = normalizeShopNo(body.shopNo);
  if (shopNo === null) return { ok: false, code: "INVALID_SHOPNO" };
  return { ok: true, value: { shopNo, dryRun } };
}

export function benchmarkRoutes(deps: BenchmarkApiDeps = {}): Hono {
  const app = new Hono();
  const lookup = deps.lookup ?? createShopLookupService();
  const service = deps.preflight ?? createBenchmarkPreflightService({ lookup, adapter: createDispatchAdapter() });

  app.post("/api/multi-shop/benchmarks/preflight", async (context) => {
    const body = (await context.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = parsePreflightBody(body);
    if (!parsed.ok) return context.json(notAvailable(parsed.code, SOURCE), 400);
    try {
      const report = await service.run(parsed.value);
      return context.json(ok(report, SOURCE));
    } catch {
      // Детерминированная диагностика без деталей окружения (стиль toErrorResponse).
      return context.json(notAvailable("BENCHMARK_PREFLIGHT_FAILED", SOURCE), 503);
    }
  });

  return app;
}
