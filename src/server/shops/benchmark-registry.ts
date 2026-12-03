import { normalizeShopNo, type ShopNo } from "./shop-identity";

/** Эталонный магазин пакета MS3: только идентичность (shopNo + стабильный ID). Source/Metric Profile сюда не входят. */
export interface BenchmarkShop {
  benchmarkId: string;
  shopNo: ShopNo;
  included: boolean;
  description: string;
}

interface BenchmarkSeed {
  benchmarkId: string;
  shopNo: string;
  included: boolean;
  description: string;
}

/** Начальный набор эталонных магазинов (ТЗ MS3-01, раздел 4). */
const SEED: readonly BenchmarkSeed[] = [
  { benchmarkId: "benchmark-6028", shopNo: "6028", included: true, description: "Эталонный DarkStore 6028 (MS3-01)" },
  { benchmarkId: "benchmark-8958", shopNo: "8958", included: true, description: "Эталонный DarkStore 8958 (MS3-01)" },
  { benchmarkId: "benchmark-8471", shopNo: "8471", included: true, description: "Эталонный DarkStore 8471 (MS3-01)" },
  { benchmarkId: "benchmark-9493", shopNo: "9493", included: true, description: "Эталонный DarkStore 9493 (MS3-01)" },
];

/** Инварианты проверяются при сборке реестра; ошибка конфигурации — fail fast на импорте модуля. */
function buildRegistry(): readonly BenchmarkShop[] {
  const shops: BenchmarkShop[] = [];
  for (const seed of SEED) {
    const shopNo = normalizeShopNo(seed.shopNo);
    if (shopNo === null) throw new Error(`BENCHMARK_INVALID_SHOPNO: ${seed.benchmarkId}`);
    if (shops.some((shop) => shop.shopNo === shopNo)) throw new Error(`BENCHMARK_DUPLICATE_SHOPNO: ${shopNo}`);
    if (shops.some((shop) => shop.benchmarkId === seed.benchmarkId)) throw new Error(`BENCHMARK_DUPLICATE_ID: ${seed.benchmarkId}`);
    shops.push(Object.freeze({ benchmarkId: seed.benchmarkId, shopNo, included: seed.included, description: seed.description }));
  }
  return Object.freeze(shops);
}

const REGISTRY: readonly BenchmarkShop[] = buildRegistry();

/** Реестр только для чтения: мутация и дедупликация потребителем не требуются. */
export function listBenchmarkShops(): readonly BenchmarkShop[] {
  return REGISTRY;
}

/** Включённые в проверку магазины (included = true). */
export function includedBenchmarkShops(): readonly BenchmarkShop[] {
  return REGISTRY.filter((shop) => shop.included);
}

/** Поиск по стабильному benchmarkId. */
export function getBenchmarkById(benchmarkId: string): BenchmarkShop | null {
  return REGISTRY.find((shop) => shop.benchmarkId === benchmarkId) ?? null;
}

/** Поиск по shopNo: вход нормализуется существующей Shop Identity (строка, 3–6 цифр, без числовых преобразований). */
export function getBenchmarkByShopNo(rawShopNo: unknown): BenchmarkShop | null {
  const shopNo = normalizeShopNo(rawShopNo);
  if (shopNo === null) return null;
  return REGISTRY.find((shop) => shop.shopNo === shopNo) ?? null;
}
