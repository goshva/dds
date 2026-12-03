import type { Hono } from "hono";
import { JobsStore } from "./jobs-store";
import { createRunner, type PreflightInput, type SourceAdapter } from "./jobs-runner";
import { createSupersetAdapter, MULTI_SHOP_DB_DEFAULT, type AdapterOptions } from "./superset-adapter";
import { createSavedMetricAdapter } from "./saved-metric-adapter";
import { multiShopRoutes } from "./extraction-api";
import { createShopLookupService, type ShopLookupService } from "./shop-lookup";
import { createBenchmarkPreflightService, type BenchmarkPreflightService } from "./benchmark-preflight";
import { readModelRoutes } from "./shop-read-model-api";

export { MULTI_SHOP_DB_DEFAULT } from "./superset-adapter";
export type { SourceAdapter } from "./jobs-runner";

export interface MultiShopOptions {
  dbPath: string;
  adapter?: SourceAdapter;
  /** Внедряемый lookup: тесты передают заглушку, чтобы не создавать Superset-транспорт. */
  lookup?: ShopLookupService;
  /** Внедряемый benchmark-preflight: тесты передают мок-транспорт, production использует defaultTransport. */
  benchmarks?: BenchmarkPreflightService;
  maxPages?: number;
  pageSize?: number;
}

let singleton: JobsStore | null = null;

/** Saved Metric и колоночный контур не смешиваются: выбор пути определяется наличием metricProfileIds. */
export function createDispatchAdapter(options: AdapterOptions = {}): SourceAdapter {
  const legacy = createSupersetAdapter(options);
  const saved = createSavedMetricAdapter(options);
  const isSaved = (input: PreflightInput): boolean => (input.metricProfileIds?.length ?? 0) > 0;
  return {
    preflight: (input, opts) => (isSaved(input) ? saved.preflight(input, opts) : legacy.preflight(input, opts)),
    fetch: (input, opts) => (isSaved(input) ? saved.fetch(input, opts) : legacy.fetch(input, opts)),
  };
}

/** Композиция модуля: хранилище + последовательный исполнитель + маршруты. Восстановление «зависших» заданий — при старте. */
export function createMultiShopApi(options: MultiShopOptions): { routes: Hono; store: JobsStore } {
  const store = new JobsStore(options.dbPath);
  const interrupted = store.recoverInterrupted();
  const adapter = options.adapter ?? createDispatchAdapter();
  const runner = createRunner(store, adapter, { pageSize: options.pageSize ?? 1000, maxPages: options.maxPages ?? 50 });
  if (interrupted > 0) console.warn(`[multi-shop] помечено INTERRUPTED заданий: ${interrupted}`);
  // Read Model монтируется на тот же JobsStore, что Runner и jobs API: второго подключения к базе нет.
  const routes = multiShopRoutes({ store, runner, adapter, lookup: options.lookup ?? createShopLookupService(), benchmarks: options.benchmarks ?? createBenchmarkPreflightService() });
  routes.route("/", readModelRoutes({ store }));
  return { routes, store };
}

export function multiShopStore(dbPath: string = MULTI_SHOP_DB_DEFAULT): JobsStore {
  singleton ??= new JobsStore(dbPath);
  return singleton;
}
