/**
 * MS3-01: реестр эталонных (benchmark) магазинов для пакетной read-only проверки.
 * Реестр описывает ТОЛЬКО идентичность магазина: shopNo + стабильный benchmark ID.
 * Source Profile и Metric Profile здесь не смешиваются — их определяют
 * source-profile.ts / metric-profile.ts по datasetId/metricProfileId.
 */
import { normalizeShopNo, type ShopNo } from "./shop-identity";

export interface BenchmarkStore {
  readonly benchmarkId: string;
  readonly shopNo: ShopNo;
  /** false — магазин зарезервирован, но в пакетную проверку не включается. */
  readonly enabled: boolean;
  readonly description: string | null;
}

export type RegistryIssue = "DUPLICATE_SHOPNO" | "DUPLICATE_BENCHMARK_ID" | "INVALID_SHOPNO";

export interface RegistryCandidate {
  benchmarkId: string;
  shopNo: string;
  enabled?: boolean;
  description?: string | null;
}

/**
 * Валидация и нормализация кандидатов: shopNo проходит существующую нормализацию
 * Shop Identity (никакого числового преобразования), дубли shopNo/benchmarkId
 * и некорректные shopNo отклоняются (fail-closed).
 */
export function buildBenchmarkRegistry(candidates: readonly RegistryCandidate[]): { ok: true; registry: readonly BenchmarkStore[] } | { ok: false; issues: RegistryIssue[] } {
  const issues: RegistryIssue[] = [];
  const registry: BenchmarkStore[] = [];
  for (const candidate of candidates) {
    const shopNo = normalizeShopNo(candidate.shopNo);
    if (shopNo === null) { issues.push("INVALID_SHOPNO"); continue; }
    if (registry.some((entry) => entry.shopNo === shopNo)) { issues.push("DUPLICATE_SHOPNO"); continue; }
    if (registry.some((entry) => entry.benchmarkId === candidate.benchmarkId)) { issues.push("DUPLICATE_BENCHMARK_ID"); continue; }
    registry.push({ benchmarkId: candidate.benchmarkId, shopNo, enabled: candidate.enabled ?? true, description: candidate.description ?? null });
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, registry: Object.freeze(registry.map((entry) => Object.freeze(entry))) };
}

/** Начальный состав эталонных магазинов (ТЗ MS3-01, раздел 4). */
const INITIAL_REGISTRY = buildBenchmarkRegistry([
  { benchmarkId: "benchmark-6028", shopNo: "6028", description: "Эталонный DarkStore для проверки универсальности получения данных (MS3-01)." },
  { benchmarkId: "benchmark-8958", shopNo: "8958", description: "Эталонный DarkStore для проверки универсальности получения данных (MS3-01)." },
  { benchmarkId: "benchmark-8471", shopNo: "8471", description: "Эталонный DarkStore для проверки универсальности получения данных (MS3-01)." },
  { benchmarkId: "benchmark-9493", shopNo: "9493", description: "Эталонный DarkStore для проверки универсальности получения данных (MS3-01)." },
]);
if (!INITIAL_REGISTRY.ok) throw new Error(`BENCHMARK_REGISTRY_INVALID: ${INITIAL_REGISTRY.issues.join(",")}`);
export const BENCHMARK_STORES: readonly BenchmarkStore[] = INITIAL_REGISTRY.registry;

/** Активные (enabled) записи реестра — исход пакетной проверки. */
export function enabledBenchmarkStores(): readonly BenchmarkStore[] {
  return BENCHMARK_STORES.filter((entry) => entry.enabled);
}

/** Запись реестра по shopNo (через существующую нормализацию); null — не эталонный магазин. */
export function findBenchmarkByShopNo(raw: string): BenchmarkStore | null {
  const shopNo = normalizeShopNo(raw);
  if (shopNo === null) return null;
  return BENCHMARK_STORES.find((entry) => entry.shopNo === shopNo) ?? null;
}
