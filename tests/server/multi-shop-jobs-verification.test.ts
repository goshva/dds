import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore, type NormalizedObservation, type VerifyExpectation } from "../../src/server/shops/jobs-store";
import { observationHash, normalizeObservation } from "../../src/server/shops/jobs-schema";
import { createRunner, type SourceAdapter } from "../../src/server/shops/jobs-runner";
import { createRetryContext } from "../../src/server/shops/retry-context";
import { createSupersetAdapter, parseTimestamp, SupersetHttpError, ChartApiError, type HttpTransport } from "../../src/server/shops/superset-adapter";
import type { RetryEvent } from "../../src/server/shops/jobs-runner";
const dirs: string[] = [];
function tempDb(): string { const dir = mkdtempSync(join(tmpdir(), "ms3v-")); dirs.push(dir); return join(dir, "t.sqlite"); }
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* БД удерживается */ } } });
function fixtures(count: number): NormalizedObservation[] {
  const base = Date.parse("2026-11-27T10:00:00.000Z");
  return Array.from({ length: count }, (_, index) => ({
    tsMs: base + index * 1000, tsIso: new Date(base + index * 1000).toISOString(), rowsTotal: 1,
    metrics: { qty_collected: index === 0 ? null : index, restr_orders: index + 1, was_collected: 1, darkkitchen_ordered: 0 },
  }));
}
const hashesOf = (runId: string, shopNo: string, list: NormalizedObservation[]): string[] => list.map((observation) => observationHash(runId, shopNo, observation));
const expectation = (runId: string, shopNo: string, list: NormalizedObservation[], patch: Partial<VerifyExpectation> = {}): VerifyExpectation => ({
  rowsReceived: list.length, foreignRecords: 0, invalidOrRejectedRows: 0, normalized: list.length, uniqueObservations: list.length,
  droppedDuplicates: 0, written: list.length, requestedFrom: "2026-11-27", requestedTo: "2026-11-28", expectedHashes: hashesOf(runId, shopNo, list), ...patch,
});
function seeded(count = 3): { store: JobsStore; path: string; list: NormalizedObservation[] } {
  const path = tempDb();
  const store = new JobsStore(path);
  const list = fixtures(count);
  store.createJob({ id: "run-1", shopNo: "8145", datasetId: 3035, requestedFrom: "2026-11-27", requestedTo: "2026-11-28", pageSize: 100 });
  store.saveObservations("run-1", "8145", list);
  return { store, path, list };
}

describe("2.2.1 единый алгоритм идентичности наблюдения", () => {
  test("одинаковые данные → одинаковый hash; порядок полей фиксирован", () => {
    const observation = fixtures(1)[0]!;
    expect(observationHash("r1", "8145", observation)).toBe(observationHash("r1", "8145", observation));
    expect(normalizeObservation("8145", observation)).toBe(normalizeObservation("8145", { tsMs: observation.tsMs, rowsTotal: 1, metrics: { darkkitchen_ordered: 0, was_collected: 1, restr_orders: observation.metrics.restr_orders!, qty_collected: observation.metrics.qty_collected ?? null } }));
  });
  test("разные timestamp / runId / метрики → разные hash; NULL ≠ 0", () => {
    const base = fixtures(1)[0]!;
    expect(observationHash("r1", "8145", base)).not.toBe(observationHash("r1", "8145", { ...base, tsMs: base.tsMs! + 1 }));
    expect(observationHash("r1", "8145", base)).not.toBe(observationHash("r2", "8145", base));
    for (const metric of ["qty_collected", "restr_orders", "was_collected", "darkkitchen_ordered"]) {
      const withNull = { ...base, metrics: { ...base.metrics, [metric]: null } };
      const withZero = { ...base, metrics: { ...base.metrics, [metric]: 0 } };
      expect(observationHash("r1", "8145", withNull)).not.toBe(observationHash("r1", "8145", withZero));
    }
  });
  test("повтор в одном run → одна запись, разные runId → разные записи", () => {
    const path = tempDb();
    const store = new JobsStore(path);
    const observation = fixtures(1)[0]!;
    store.createJob({ id: "run-1", shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 10 });
    store.createJob({ id: "run-2", shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 10 });
    expect(store.saveObservations("run-1", "8145", [observation])).toBe(1);
    expect(store.saveObservations("run-1", "8145", [observation])).toBe(0);
    expect(store.saveObservations("run-2", "8145", [observation])).toBe(1);
    store.close();
  });
});

describe("2.2.1 проверка целостности SQLite (BLOCKER)", () => {
  test("полное совпадение набора → PASS, NULL сохранён как NULL", () => {
    const { store, list } = seeded(3);
    const verify = store.verifyStorage("run-1", "8145", expectation("run-1", "8145", list));
    expect(verify.result).toBe("SQLITE_VERIFY_PASS");
    expect(verify.recomputedMismatches).toBe(0);
    expect(store.readObservations("run-1")[0]!.qty_collected).toBeNull();
    store.close();
  });

  test("изменение метрики при неизменном observation_hash обнаруживается", () => {
    const { store, path, list } = seeded(3);
    const before = store.verifyStorage("run-1", "8145", expectation("run-1", "8145", list));
    expect(before.result).toBe("SQLITE_VERIFY_PASS");
    store.close();
    const raw = new Database(path);
    raw.query(`UPDATE shop_observations SET qty_collected = 999 WHERE run_id = 'run-1' AND ts_ms = ?`).run(list[1]!.tsMs!);
    raw.close();
    const reopened = new JobsStore(path);
    const after = reopened.verifyStorage("run-1", "8145", expectation("run-1", "8145", list));
    expect(after.result).toBe("SQLITE_VERIFY_FAIL");
    expect(after.hashSetMatches).toBe(false);
    expect(after.recomputedMismatches).toBeGreaterThan(0);
    expect(after.missingHashes).toBeGreaterThan(0);    reopened.close();
  });

  test("NULL заменён на 0 — обнаруживается", () => {
    const { store, path, list } = seeded(3);
    store.close();
    const raw = new Database(path);
    raw.query(`UPDATE shop_observations SET qty_collected = 0 WHERE run_id = 'run-1' AND ts_ms = ?`).run(list[0]!.tsMs!);
    raw.close();
    const reopened = new JobsStore(path);
    const verify = reopened.verifyStorage("run-1", "8145", expectation("run-1", "8145", list));
    expect(verify.result).toBe("SQLITE_VERIFY_FAIL");
    expect(verify.recomputedMismatches).toBeGreaterThan(0);
    reopened.close();
  });

  test("пропуск, лишняя запись, чужой магазин и дубль → FAIL", () => {
    const { store, list } = seeded(3);
    expect(store.verifyStorage("run-1", "8145", expectation("run-1", "8145", list, { normalized: 4, uniqueObservations: 4, written: 4, rowsReceived: 4, expectedHashes: [...hashesOf("run-1", "8145", list), "deadbeef"] })).result).toBe("SQLITE_VERIFY_FAIL");
    expect(store.verifyStorage("run-1", "8145", expectation("run-1", "8145", list, { expectedHashes: hashesOf("run-1", "8145", list).slice(0, 2) })).result).toBe("SQLITE_VERIFY_FAIL");
    store.saveObservations("run-1", "9108", [fixtures(1)[0]!]);
    const foreign = store.verifyStorage("run-1", "8145", expectation("run-1", "8145", list));
    expect(foreign.sqliteForeign).toBe(1);
    expect(foreign.result).toBe("SQLITE_VERIFY_FAIL");
    store.close();
  });

  test("вне диапазона и отсутствие ожиданий", () => {
    const { store, list } = seeded(3);
    expect(store.verifyStorage("run-1", "8145", expectation("run-1", "8145", list, { requestedTo: "2026-11-26" })).boundsWithinRange).toBe(false);
    expect(store.verifyStorage("run-1", "8145", null).result).toBe("VERIFICATION_INCOMPLETE");
    expect(store.verifyStorage("run-1", "8145", expectation("run-1", "8145", list, { expectedHashes: [] })).result).toBe("VERIFICATION_INCOMPLETE");
    expect(store.verifyStorage("run-1", "8145", expectation("run-1", "8145", list, { rowsReceived: 999 })).balanceOk).toBe(false);
    store.close();
  });
});

describe("2.2.1 retry policy: фактические вызовы транспорта", () => {
  function transportWith(sequence: Array<{ status: number; body?: unknown } | Error>, counter: { calls: number }): HttpTransport {
    const next = (): { status: number; body: unknown } => {
      counter.calls++;
      const item = sequence.shift() ?? { status: 200, body: { result: [{ data: [] }] } };
      if (item instanceof Error) throw item;
      return { status: item.status, body: item.body ?? { result: [{ data: [] }] } };
    };
    return { async authenticate() { return { status: 200, body: null }; }, async get() { return next(); }, async post() { return next(); } };
  }
  const columns = { result: [{ columns: ["shopno", "date_order", "qty_collected", "restr_orders", "was_collected", "darkkitchen_ordered"].map((column_name) => ({ column_name })) }] };
  const okBody = { result: [{ data: [{ shopno: "8145", date_order: 1795772773007, rows_total: 1, sum_qty_collected: 1, sum_restr_orders: 2, sum_was_collected: 3, sum_darkkitchen_ordered: 4 }] }] };
  const run = async (sequence: Array<{ status: number; body?: unknown } | Error>) => {
    const counter = { calls: 0 };
    const adapter = createSupersetAdapter({ transport: transportWith(sequence, counter), sleep: async () => {}, pauseMs: 0 });
    const events: RetryEvent[] = [];
    const tally = () => ({ loginRetries: events.filter((event) => event.stage === "login").length, metadataRetries: events.filter((event) => event.stage === "metadata").length, fetchRetries: events.filter((event) => event.stage === "fetch").length, totalRetries: events.length });
    try { await adapter.preflight({ shopNo: "8145", datasetId: 3035, from: null, to: null }, { retryContext: createRetryContext("run-test", (event) => events.push(event) )}); return { status: "ok" as const, calls: counter.calls, counters: tally() }; }
    catch (error) { return { status: "error" as const, calls: counter.calls, error: String((error as Error).message), counters: tally() }; }
  };
  test("200 → 2 вызова; 400/401/403 → 1 вызов без повторов", async () => {
    expect((await run([{ status: 200, body: columns }, { status: 200, body: okBody }])).calls).toBe(2);
    for (const status of [400, 401, 403]) {
      const failed = await run([{ status }]);
      expect(failed.calls).toBe(1);
      expect(failed.counters.totalRetries).toBe(0);
    }
  });
  test("429/5xx и сетевой сбой — по одному повтору; 500×3 — исчерпание попыток", async () => {
    for (const status of [429, 500, 502, 503, 504]) {
      const result = await run([{ status }, { status: 200, body: columns }, { status: 200, body: okBody }]);
      expect(result.calls).toBe(3);
      expect(result.counters.totalRetries).toBe(1);
      expect(result.counters.metadataRetries + result.counters.fetchRetries).toBe(1);
    }
    const network = await run([new Error("ECONNRESET"), { status: 200, body: columns }, { status: 200, body: okBody }]);
    expect(network.calls).toBe(3);
    expect(network.counters.totalRetries).toBe(1);
    const exhausted = await run([{ status: 500 }, { status: 500 }, { status: 500 }]);
    expect(exhausted.calls).toBe(3);
    expect(exhausted.status).toBe("error");
    expect(exhausted.error).toContain("SUPERSET_HTTP_500");
  });
  test("ошибка Chart API не превращается в пустой результат", () => {
    expect(new SupersetHttpError(500, "x").retryable).toBe(true);
    expect(() => { throw new ChartApiError("result.errors"); }).toThrow("CHART_API_ERROR");
  });
});

describe("2.2.1 timestamp hardening", () => {
  test("поддерживаемые и отклоняемые форматы", () => {
    expect(parseTimestamp(1795772773007).format).toBe("epoch_ms");
    expect(parseTimestamp("2026-11-27T00:04:48.413Z").format).toBe("iso");
    for (const invalid of [1795772773, -1, Number.POSITIVE_INFINITY, Number.NaN, 1e16, "не дата", "2026-02-31", "2026-13-01", "2026-11-27T25:00:00Z", {}, []]) {
      expect(parseTimestamp(invalid).format).not.toBe("iso");
      expect(parseTimestamp(invalid).format).not.toBe("epoch_ms");
    }
    expect(parseTimestamp(null).format).toBe("missing");
    expect(parseTimestamp(undefined).format).toBe("missing");
    expect(parseTimestamp("").format).toBe("missing");
  });
});

describe("2.2.1 runner: изоляция и баланс", () => {
  test("preflight и fetch используют один shopNo; чужие строки не сохраняются", async () => {
    const path = tempDb();
    const store = new JobsStore(path);
    const list = fixtures(2);
    const adapter: SourceAdapter = {
      async preflight(input) { expect(input.shopNo).toBe("8145"); return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: 3, uniqueTimestamps: 2, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] }; },
      async fetch(input, options) { options.onPage({ page: 1, rows: 3 }); return { pages: [{ page: 1, rows: 3 }], rowsReceived: 3, observations: list, foreignRecords: 1, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: 2, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0 }; },
    };
    const runner = createRunner(store, adapter, { pageSize: 10, maxPages: 2 });
    const id = runner.createJob({ shopNo: "8145", datasetId: 3035, from: null, to: null, pageSize: 10 });
    await runner.run(id);
    expect(store.getJob(id)!.status).toBe("FAILED");
    expect(store.getJob(id)!.observationsCount).toBe(0);
    store.close();
  });
});
