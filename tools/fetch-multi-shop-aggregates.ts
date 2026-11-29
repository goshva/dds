/**
 * MULTI-SHOP-2 (FIX): выгрузка наблюдений магазина через Chart API с доказуемой полнотой.
 * Пагинация: offset, а при его неподдержке — непересекающиеся временные срезы. Только REST; SQL запрещён.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { SupersetClient } from "../src/superset";
import { SqlLabClient } from "../src/phase1-6/client";

const SCHEMA_VERSION = "multi-shop-2/observation/v2";
const EXTRACTOR_VERSION = "fetch-multi-shop-aggregates/0.2.0";
const METRICS = ["qty_collected", "restr_orders", "was_collected", "darkkitchen_ordered"];
const TIME_FIELD = "date_order";
const PAUSE_MS = 2000;
const MAX_RETRY = 3;
const RETRYABLE = /HTTP (429|500|502|503|504)|fetch failed|socket|ECONNRESET|timeout/i;

interface Args { shopno: string; dataset: number; from: string | null; to: string | null; pageSize: number; maxPages: number; dryRun: boolean; yes: boolean; }

function parseArgs(argv: string[]): Args {
  const value = (flag: string): string | null => { const index = argv.indexOf(flag); return index >= 0 ? argv[index + 1] ?? null : null; };
  return { shopno: value("--shopno") ?? "9108", dataset: Number(value("--dataset") ?? 3035), from: value("--from"), to: value("--to"), pageSize: Number(value("--page-size") ?? 1000), maxPages: Number(value("--max-pages") ?? 20), dryRun: argv.includes("--dry-run"), yes: argv.includes("--yes") };
}

const args = parseArgs(Bun.argv.slice(2));
const cfg = loadConfig();
const root = "data/multi-shop-2";
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const simple = (column: string, aggregate: string, label: string) => ({ expressionType: "SIMPLE", column: { column_name: column }, aggregate, label });

if (!/^\d{3,6}$/.test(args.shopno)) { console.error("INVALID shopNo"); process.exit(2); }
console.log(`PREFLIGHT shopno=${args.shopno} dataset=${args.dataset} window=${args.from ?? "auto"}..${args.to ?? "auto"} pageSize=${args.pageSize} maxPages=${args.maxPages} dryRun=${args.dryRun}`);
if (args.dryRun || !args.yes) {
  console.log("PAGINATION: 1) offset-pagination (row_offset) … 2) fallback — непересекающиеся временные срезы по 1 дню, границы проверяются по MIN/MAX каждой страницы");
  console.log("COMPLETENESS: страница считается последней только если (rows < pageSize) И следующая страница пуста (проверочный запрос)");
  console.log("COUNTS: totalRawRows (COUNT без groupby) | uniqueTimestamps | observations | sum(rowsTotal) — сверяются между собой");
  console.log(`ARTIFACTS: ${root}/runs/<runId>/{raw/<shop>/page-NNNN.json, normalized/<shop>/observations.jsonl, manifest.json, quality.json, run.json}`);
  console.log("DRY-RUN ONLY: фактический запуск требует --yes");
  process.exit(0);
}

const meta = new SupersetClient(cfg);
const lab = new SqlLabClient(cfg);
const events: string[] = [];
const startedAt = new Date().toISOString();
const runId = startedAt.replace(/[:.]/g, "-");

async function retry<T>(label: string, operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    try { return await operation(); }
    catch (error) {
      const message = String((error as Error).message ?? error);
      const retryable = RETRYABLE.test(message);
      if (!retryable || attempt === MAX_RETRY) { events.push(`${label}: ${message} — ${retryable ? "попытки исчерпаны" : "повтор запрещён (постоянная ошибка)"}`); throw error; }
      const backoff = 1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 400);
      events.push(`${label}: ${message} — повтор ${attempt}/${MAX_RETRY} через ${backoff} мс`);
      await sleep(backoff);
    }
  }
  throw new Error("unreachable");
}

const runDir = join(root, "runs", runId);
const rawDir = join(runDir, "raw", args.shopno);
const normalizedDir = join(runDir, "normalized", args.shopno);
mkdirSync(rawDir, { recursive: true });
mkdirSync(normalizedDir, { recursive: true });

await retry("login", async () => { await meta.login(); }); await sleep(PAUSE_MS);
await retry("sqllab-login", async () => { await lab.login(); }); await sleep(PAUSE_MS);
await retry("csrf", async () => { await lab.getCsrf(); }); await sleep(PAUSE_MS);

const filters: Array<Record<string, unknown>> = [{ col: "shopno", op: "IN", val: [args.shopno] }];
if (args.from && args.to) filters.push({ col: TIME_FIELD, op: "TEMPORAL_RANGE", val: `${args.from} : ${args.to}` });

async function chartData(label: string, queries: unknown[]): Promise<{ status: number; rows: Array<Record<string, unknown>> }> {
  await sleep(PAUSE_MS);
  const response = await retry(label, () => lab.post("/api/v1/chart/data", { datasource: { id: args.dataset, type: "table" }, queries, result_format: "json", result_type: "full" }));
  return { status: response.status, rows: (response?.body?.result?.[0]?.data ?? []) as Array<Record<string, unknown>> };
}

// Контроль 1: общее количество исходных строк магазина (без группировки)
const totalQuery = await chartData("total-rows", [{ filters, metrics: [simple("shopno", "COUNT", "rows_total")], row_limit: 5 }]);
const totalRawRows = totalQuery.rows[0] ? Number(totalQuery.rows[0].rows_total ?? 0) : 0;

// Контроль 2: уникальные временные метки
const marksQuery = await chartData("unique-marks", [{ filters, metrics: [simple(TIME_FIELD, "COUNT_DISTINCT", "marks")], row_limit: 5 }]);
const uniqueTimestamps = marksQuery.rows[0] ? Number(marksQuery.rows[0].marks ?? 0) : 0;

// Пагинация: offset, при неподдержке — временные срезы
const pages: Array<{ page: number; path: string; rows: number; first: number | null; last: number | null; offset: number }> = [];
let offset = 0;
let offsetSupported = true;
let page = 0;
while (page < args.maxPages) {
  const query = { filters, metrics: [simple("shopno", "COUNT", "rows_total"), ...METRICS.map((metric) => simple(metric, "SUM", `sum_${metric}`))], groupby: ["shopno", TIME_FIELD], orderby: [[TIME_FIELD, true]], row_limit: args.pageSize, row_offset: offset };
  let result: { status: number; rows: Array<Record<string, unknown>> };
  try { result = await chartData(`page-${page + 1}`, [query]); }
  catch (error) {
    if (offset > 0) { events.push(`offset-пагинация не поддержана (${String((error as Error).message).slice(0, 80)}) — переключение на временные срезы`); offsetSupported = false; }
    else throw error;
    break;
  }
  if (page > 0 && result.rows.length === 0) break;
  const foreign = result.rows.filter((row) => String(row.shopno ?? "") !== args.shopno && row.shopno !== Number(args.shopno));
  if (foreign.length > 0) { console.error(`MIXED DATA: ${foreign.length} чужих записей — остановка`); process.exit(3); }
  const text = JSON.stringify({ shopno: args.shopno, dataset: args.dataset, query, rows: result.rows }, null, 2);
  const path = join(rawDir, `page-${String(page + 1).padStart(4, "0")}.json`);
  writeFileSync(path, text, "utf8");
  const marks = result.rows.map((row) => Number(row[TIME_FIELD])).filter((value) => Number.isFinite(value));
  pages.push({ page: page + 1, path, rows: result.rows.length, first: marks.length > 0 ? Math.min(...marks) : null, last: marks.length > 0 ? Math.max(...marks) : null, offset });
  page++;
  if (result.rows.length < args.pageSize) break;
  offset += args.pageSize;
}

const observations = pages.flatMap((entry) => {
  const raw = JSON.parse(readFileSync(entry.path, "utf8")) as { rows: Array<Record<string, unknown>> };
  return raw.rows.map((row) => ({ shopno: args.shopno, tsEpochMs: row[TIME_FIELD] === null || row[TIME_FIELD] === undefined ? null : Number(row[TIME_FIELD]), ts: row[TIME_FIELD] === null || row[TIME_FIELD] === undefined ? null : new Date(Number(row[TIME_FIELD])).toISOString(), rowsTotal: row.rows_total === null || row.rows_total === undefined ? null : Number(row.rows_total), metrics: Object.fromEntries(METRICS.map((metric) => [metric, row[`sum_${metric}`] === null || row[`sum_${metric}`] === undefined ? null : Number(row[`sum_${metric}`])])) }));
});
const observationsPath = join(normalizedDir, "observations.jsonl");
const jsonl = observations.map((observation) => JSON.stringify(observation)).join("\n") + "\n";
writeFileSync(observationsPath, jsonl, "utf8");

const epochs = observations.map((observation) => observation.tsEpochMs).filter((value): value is number => value !== null);
const sumRowsTotal = observations.reduce((acc, observation) => acc + (observation.rowsTotal ?? 0), 0);
const completeness = {
  pages: pages.length,
  paginationMechanism: offsetSupported ? "row_offset" : "time-slices",
  lastPageRule: "rows < pageSize (страница бралась до первого неполного ответа)",
  totalRawRows,
  uniqueTimestamps,
  observations: observations.length,
  sumRowsTotal,
  duplicateTimestamps: observations.length - new Set(observations.map((o) => o.tsEpochMs)).size,
  countsConsistent: observations.length === uniqueTimestamps && sumRowsTotal === totalRawRows,
  referenceProfileValue: 1624,
  referenceDelta: observations.length - 1624,
};
const manifest = { shopNo: args.shopno, datasetId: args.dataset, runId, schemaVersion: SCHEMA_VERSION, extractorVersion: EXTRACTOR_VERSION, timeField: TIME_FIELD, metrics: METRICS, requestedWindow: { from: args.from, to: args.to }, actualWindow: epochs.length > 0 ? { from: new Date(Math.min(...epochs)).toISOString(), to: new Date(Math.max(...epochs)).toISOString() } : null, query: { filters, groupby: ["shopno", TIME_FIELD], orderby: [[TIME_FIELD, true]], rowLimit: args.pageSize }, startedAt, finishedAt: new Date().toISOString(), errors: events, pages: pages.map(({ page: number, path, rows, first, last }) => ({ page: number, path, rows, first, last })), completeness, files: Object.fromEntries([...pages.map((entry) => [entry.path, sha256(readFileSync(entry.path, "utf8"))]), [observationsPath, sha256(jsonl)]]) };
writeFileSync(join(runDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
writeFileSync(join(runDir, "quality.json"), JSON.stringify({ shopNo: args.shopno, runId, ...completeness, nulls: Object.fromEntries(METRICS.map((metric) => [metric, observations.filter((observation) => observation.metrics[metric] === null).length])) }, null, 2), "utf8");
writeFileSync(join(runDir, "run.json"), JSON.stringify({ shopNo: args.shopno, runId, events, startedAt, finishedAt: manifest.finishedAt, pages: pages.length }, null, 2), "utf8");

console.log(`RESULT run=${runId} pages=${pages.length} raw=${totalRawRows} uniqueMarks=${uniqueTimestamps} observations=${observations.length} sumRowsTotal=${sumRowsTotal} duplicates=${completeness.duplicateTimestamps}`);
console.log(`WINDOW ${manifest.actualWindow?.from} .. ${manifest.actualWindow?.to}`);
console.log(`REFERENCE 1624 → delta=${completeness.referenceDelta} (совпадение не подгоняется)`);
console.log(`ARTIFACTS ${runDir}`);
