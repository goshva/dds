import type { Hono } from "hono";
import { JobsStore } from "./jobs-store";
import { createRunner, type SourceAdapter } from "./jobs-runner";
import { createSupersetAdapter, MULTI_SHOP_DB_DEFAULT } from "./superset-adapter";
import { multiShopRoutes } from "./extraction-api";
import { createShopLookupService } from "./shop-lookup";

export { MULTI_SHOP_DB_DEFAULT } from "./superset-adapter";
export type { SourceAdapter } from "./jobs-runner";

export interface MultiShopOptions {
  dbPath: string;
  adapter?: SourceAdapter;
  maxPages?: number;
  pageSize?: number;
}

let singleton: JobsStore | null = null;

/** Композиция модуля: хранилище + последовательный исполнитель + маршруты. Восстановление «зависших» заданий — при старте. */
export function createMultiShopApi(options: MultiShopOptions): { routes: Hono; store: JobsStore } {
  const store = new JobsStore(options.dbPath);
  const interrupted = store.recoverInterrupted();
  const adapter = options.adapter ?? createSupersetAdapter();
  const runner = createRunner(store, adapter, { pageSize: options.pageSize ?? 1000, maxPages: options.maxPages ?? 50 });
  if (interrupted > 0) console.warn(`[multi-shop] помечено INTERRUPTED заданий: ${interrupted}`);
  return { routes: multiShopRoutes({ store, runner, adapter, lookup: createShopLookupService() }), store };
}

export function multiShopStore(dbPath: string = MULTI_SHOP_DB_DEFAULT): JobsStore {
  singleton ??= new JobsStore(dbPath);
  return singleton;
}
