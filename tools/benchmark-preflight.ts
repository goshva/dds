/**
 * MS3-01: CLI пакетной read-only проверки эталонных магазинов (benchmark preflight).
 *
 *   bun tools/benchmark-preflight.ts --all
 *   bun tools/benchmark-preflight.ts --shop 6028
 *   bun tools/benchmark-preflight.ts --all --dry-run
 *   bun tools/benchmark-preflight.ts --all --out reports/ms3/benchmark-preflight.json
 *
 * Read-only: НЕ создаёт extraction jobs, НЕ пишет в SQLite, НЕ выгружает данные.
 * --dry-run не выполняет НИ ОДНОГО запроса к Superset (только реестры profile/metric).
 * Выход: 0 — все проверки прошли без блокирующих причин; 1 — есть блокирующие причины;
 *        2 — ошибка аргументов.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createShopLookupService } from "../src/server/shops/shop-lookup";
import { createDispatchAdapter } from "../src/server/shops";
import { createBenchmarkPreflightService } from "../src/server/shops/benchmark-preflight";
import { normalizeShopNo } from "../src/server/shops/shop-identity";
import { BENCHMARK_STORES } from "../src/server/shops/benchmark-registry";

interface Args { all: boolean; shop: string | null; out: string | null; dryRun: boolean; }

function parseArgs(argv: string[]): Args {
  const value = (flag: string): string | null => { const index = argv.indexOf(flag); return index >= 0 ? argv[index + 1] ?? null : null; };
  return { all: argv.includes("--all"), shop: value("--shop"), out: value("--out"), dryRun: argv.includes("--dry-run") };
}

const args = parseArgs(Bun.argv.slice(2));
if (!args.all && args.shop === null) {
  console.error("usage: bun tools/benchmark-preflight.ts (--all | --shop <shopNo>) [--out <path>] [--dry-run]");
  console.error(`registry: ${BENCHMARK_STORES.map((entry) => `${entry.benchmarkId}=${entry.shopNo}${entry.enabled ? "" : " (disabled)"}`).join(", ")}`);
  process.exit(2);
}
if (args.shop !== null && normalizeShopNo(args.shop) === null) {
  console.error(`INVALID_SHOPNO: ${args.shop}`);
  process.exit(2);
}

const service = createBenchmarkPreflightService({ lookup: createShopLookupService(), adapter: createDispatchAdapter() });
const report = await service.run(args.shop !== null ? { shopNo: args.shop, dryRun: args.dryRun } : { dryRun: args.dryRun });

for (const entry of report.results) {
  console.log(`${entry.shopNo} [${entry.benchmarkId ?? "not-a-benchmark"}] lookup=${entry.lookupStatus} source=${entry.sourceStatus} profile=${entry.sourceProfileId ?? "-"} dataset=${entry.datasetId ?? "-"} shopField=${entry.shopFieldStatus} timeField=${entry.timeFieldStatus} metric=${entry.metricStatus} (${entry.availableMetricProfileIds.join(",") || "-"}) preflight=${entry.preflightStatus}${entry.blockingReasons.length > 0 ? ` blocked=[${entry.blockingReasons.join(",")}]` : ""}`);
}
console.log(`--- totals: checked=${report.totals.checked} found=${report.totals.found} sourceAvailable=${report.totals.sourceAvailable} metricsAvailable=${report.totals.metricsAvailable} errors=${report.totals.errors} dryRun=${report.dryRun}`);
if (report.blockingReasons.length > 0) console.log(`--- blocking: ${report.blockingReasons.join(", ")}`);

if (args.out !== null) {
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`report saved: ${args.out}`);
}
process.exit(report.blockingReasons.length > 0 ? 1 : 0);
