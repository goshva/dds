#!/usr/bin/env bun
/**
 * tools/benchmark-preflight.ts — CLI пакетной preflight-проверки эталонных магазинов (MS3-01).
 *
 * Read-only: выполняет только lookup и metadata-запросы Superset.
 * Extraction jobs не создаются, в постоянное хранилище ничего не пишется.
 *
 * Usage:
 *   bun tools/benchmark-preflight.ts --all
 *   bun tools/benchmark-preflight.ts --shop 6028
 *   bun tools/benchmark-preflight.ts --all --out output/benchmarks/preflight.json
 *   bun tools/benchmark-preflight.ts --dry-run          # без запросов к Superset
 */

import {
  buildDryRunReport,
  createBenchmarkPreflightService,
  writeBenchmarkReport,
  type BenchmarkPreflightReport,
} from "../src/server/shops/benchmark-preflight";

const USAGE = `usage: bun tools/benchmark-preflight.ts [--all | --shop <shopNo>] [--out <path>] [--dry-run]

  --all          проверить все зарегистрированные эталонные магазины
  --shop <id>    проверить один магазин (должен быть в реестре бенчмарков)
  --out <path>   сохранить JSON-отчёт по указанному пути
  --dry-run      проверить конфигурацию без запросов к Superset
  --help         показать эту справку`;

interface ParsedArgs { all: boolean; shop: string | null; out: string | null; dryRun: boolean; help: boolean }

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { all: false, shop: null, out: null, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`MISSING_VALUE: ${String(arg)}`);
      return value;
    };
    switch (arg) {
      case "--all": parsed.all = true; break;
      case "--shop": parsed.shop = next(); break;
      case "--out": parsed.out = next(); break;
      case "--dry-run": parsed.dryRun = true; break;
      case "--help": case "-h": parsed.help = true; break;
      default: throw new Error(`UNKNOWN_ARGUMENT: ${String(arg)}`);
    }
  }
  return parsed;
}

/** Печать итога: количества и блокирующие причины (по ТЗ MS3-01, раздел 7). */
export function printSummary(report: BenchmarkPreflightReport): void {
  console.log(`dryRun=${report.dryRun}`);
  console.log(`Проверено магазинов: ${report.summary.checked}`);
  console.log(`Найдено: ${report.summary.found}`);
  console.log(`Доступных источников: ${report.summary.sourceAvailable}`);
  console.log(`Доступных метрик: ${report.summary.metricsAvailable}`);
  console.log(`Ошибок: ${report.summary.errors}`);
  for (const result of report.results) {
    const flags = [`lookup=${result.lookupStatus}`, `source=${result.sourceStatus}`, `metric=${result.metricStatus}`, `preflight=${result.preflightStatus}`];
    console.log(`- ${result.shopNo} (${result.benchmarkId ?? "не в реестре"}): ${flags.join(" ")}`);
  }
  if (report.summary.blockingReasons.length > 0) console.log(`Блокирующие причины: ${report.summary.blockingReasons.join(", ")}`);
  else console.log("Блокирующие причины: нет");
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(String((error as Error).message));
    console.error(USAGE);
    return 2;
  }
  if (args.help) { console.log(USAGE); return 0; }
  // --dry-run без цели подразумевает весь пакет: запросов к источнику всё равно нет.
  const targetsAll = args.all || (args.dryRun && args.shop === null);
  if (!targetsAll && args.shop === null) { console.error("Не указано, что проверять: нужен --all или --shop <shopNo>."); console.error(USAGE); return 2; }

  let report: BenchmarkPreflightReport;
  try {
    report = args.dryRun ? buildDryRunReport() : await createBenchmarkPreflightService().run(args.shop !== null ? { shops: [args.shop] } : undefined);
  } catch (error) {
    // Авария сервиса (не ошибка отдельного магазина — она уже в отчёте).
    console.error(`BENCHMARK_PREFLIGHT_FAILED: ${String((error as Error).message ?? error).slice(0, 200)}`);
    return 1;
  }
  printSummary(report);
  if (args.out !== null) {
    await writeBenchmarkReport(report, args.out);
    console.log(`Отчёт сохранён: ${args.out}`);
  }
  // Код возврата: 0 — блокирующих ошибок нет; 3 — есть PREFLIGHT_FAILED/ошибки реестра (данные в отчёте).
  return report.summary.errors > 0 ? 3 : 0;
}

if (import.meta.main) process.exit(await main());
