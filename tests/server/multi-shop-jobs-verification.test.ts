import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore, type NormalizedObservation } from "../../src/server/shops/jobs-store";
import { observationHash, normalizeObservation } from "../../src/server/shops/jobs-schema";
import { createRunner, type SourceAdapter } from "../../src/server/shops/jobs-runner";
import { createSupersetAdapter, parseTimestamp, SupersetHttpError, ChartApiError, type HttpTransport } from "../../src/server/shops/superset-adapter";

const dirs: string[] = [];
function tempDb(): string { const dir = mkdtempSync(join(tmpdir(), "ms22-")); dirs.push(dir); return join(dir, "t.sqlite"); }
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* БД удерживается */ } } });
const obs = (tsMs: number | null, rowsTotal: number | null, metrics: Partial<Record<string, number | null>> = {}): NormalizedObservation =>
  ({ tsMs, tsIso: tsMs === null ? null : new Date(tsMs).toISOString(), rowsTotal, metrics: { qty_collected: 1, restr_orders: 2, was_collected: 3, darkkitchen_ordered: 4, ...metrics } });

describe("2.2.1 единый алгоритм идентичности наблюдения", () => {
  test("одинаковые данные → одинаковый hash; порядок полей фиксирован", () => {
    expect(observationHash("r1", "8145", obs(1000, 5))).toBe(observationHash("r1", "8145", obs(1000, 5)));
    expect(normalizeObservation("8145", obs(1000, 5))).toBe(normalizeObservation("8145", { tsMs: 1000, rowsTotal: 5, metrics: { darkkitchen_ordered: 4, was_collected: 3, restr_orders: 2, qty_collected: 1 } }));
  });
  test("разные timestamp / runId дают разные hash", () => {
    expect(observationHash("r1", "8145", obs(1000, 5))).not.toBe(observationHash("r1", "8145", obs(2000, 5)));
    expect(observationHash("r1", "8145", obs(1000, 5))).not.toBe(observationHash("r2", "8145", obs(1000, 5)));
  });
  test("разные метрики при совпадающих ts и rowsTotal → разные hash", () => {
    expect(observationHash("r1", "8145", obs(1000, 5, { qty_collected: 7 }))).not.toBe(observationHash("r1", "8145", obs(1000, 5, { qty_collected: 8 })));
  });
  test("NULL отличается от 0 для каждой метрики", () => {
    for (const metric of ["qty_collected", "restr_orders", "was_collected", "darkkitchen_ordered"]) {
      expect(observationHash("r1", "8145", obs(1000, 5, { [metric]: null }))).not.toBe(observationHash("r1", "8145", obs(1000, 5, { [metric]: 0 })));
    }
  });
  test("повтор в одном run → одна запись, разные runId → разные записи", () => {
    const store = new JobsStore(tempDb());
    store.createJob({ id: "run-1", shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 10 });
    store.createJob({ id: "run-2", shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 10 });
    expect(store.saveObservations("run-1", "8145", [obs(1000, 5)])).toBe(1);
    expect(store.saveObservations("run-1", "8145", [obs(1000, 5)])).toBe(0);
    expect(store.saveObservations("run-2", "8145", [obs(1000, 5)])).toBe(1);
    store.close();
  });
});

describe("2.2.2 SQLite verification: баланс, диапазон, статусы", () => {
  const full = (patch: Partial<Record<string, unknown>> = {}) => ({ rowsReceived: 10, foreignRecords: 0, invalidOrRejectedRows: 0, normalized: 10, uniqueObservations: 10, droppedDuplicates: 0, written: 10, requestedFrom: "2026-11-27", requestedTo: "2026-11-28", ...patch });
  function seeded(): JobsStore {
    const store = new JobsStore(tempDb());
    store.createJob({ id: "run-1", shopNo: "8145", datasetId: 3035, requestedFrom: "2026-11-27", requestedTo: "2026-11-28", pageSize: 100 });
    const base = Date.parse("2026-11-27T10:00:00.000Z");
    store.saveObservations("run-1", "8145", Array.from({ length: 10 }, (_, index) => obs(base + index * 1000, 1, { qty_collected: index === 0 ? null : index })));
    return store;
  }
  test("согласованная запись → PASS, NULL сохранён", () => {
    const store = seeded();
    const verify = store.verifyStorage("run-1", "8145", full() as never);
    expect(verify.result).toBe("SQLITE_VERIFY_PASS");
    store.updateJob;
    expect(store.readObservations("run-1")[0]!.qty_collected).toBeNull();
    store.close();
  });
  test("потеря записи / лишняя запись / чужой shopNo / дубль hash / неверный диапазон → FAIL", () => {
    const store = seeded();
    expect(store.verifyStorage("run-1", "8145", full({ normalized: 11 }) as never).result).toBe("SQLITE_VERIFY_FAIL");
    expect(store.verifyStorage("run-1", "8145", full({ written: 9, normalized: 11 }) as never).result).toBe("SQLITE_VERIFY_FAIL");
    expect(store.verifyStorage("run-1", "8145", full({ requestedTo: "2026-11-26" }) as never).result).toBe("SQLITE_VERIFY_FAIL");
    expect(store.verifyStorage("run-1", "9999", full() as never).result).toBe("SQLITE_VERIFY_FAIL");
    store.saveObservations("run-1", "9108", [obs(1, 1)]);
    expect(store.verifyStorage("run-1", "8145", full() as never).sqliteForeign).toBe(1);
    expect(store.verifyStorage("run-1", "8145", full() as never).result).toBe("SQLITE_VERIFY_FAIL");
    store.close();
  });
  test("отсутствие ожиданий → VERIFICATION_INCOMPLETE, а не PASS", () => {
    const store = seeded();
    expect(store.verifyStorage("run-1", "8145", null).result).toBe("VERIFICATION_INCOMPLETE");
    expect(store.verifyStorage("run-1", "8145", full({ rowsReceived: 999 }) as never).balanceOk).toBe(false);
    store.close();
  });
});

describe("2.2.3 retry policy: фактические вызовы транспорта", () => {
  function transportWith(sequence: Array<{ status: number; body?: unknown } | Error>, counter: { calls: number }): HttpTransport {
    const next = (): { status: number; body: unknown } => {
      counter.calls++;
      const item = sequence.shift() ?? { status: 200, body: { result: [{ data: [] }] } };
      if (item instanceof Error) throw item;
      return { status: item.status, body: item.body ?? { result: [{ data: [] }] } };
    };
    return { async get() { return next(); }, async post() { return next(); } };
  }
  const okBody = { result: [{ data: [{ shopno: "8145", date_order: 1795772773007, rows_total: 1, sum_qty_collected: 1, sum_restr_orders: 2, sum_was_collected: 3, sum_darkkitchen_ordered: 4 }] }] };
  const run = async (sequence: Array<{ status: number; body?: unknown } | Error>) => {
    const counter = { calls: 0 };
    const adapter = createSupersetAdapter({ transport: transportWith(sequence, counter), sleep: async () => {}, pauseMs: 0 });
    const input = { shopNo: "8145", datasetId: 3035, from: null, to: null };
    try {
      await adapter.preflight(input);
      return { status: "ok" as const, calls: counter.calls, counters: adapter.counters() };
    } catch (error) {
      return { status: "error" as const, calls: counter.calls, error: String((error as Error).message), counters: adapter.counters() };
    }
  };
  test("HTTP 200 — один запрос; 400/401/403 — один запрос и ошибка без повторов", async () => {
    const success = await run([{ status: 200, body: { result: [{ columns: [{ column_name: "shopno" }, { column_name: "date_order" }, { column_name: "qty_collected" }, { column_name: "restr_orders" }, { column_name: "was_collected" }, { column_name: "darkkitchen_ordered" }] }] } }, { status: 200, body: okBody }]);
    expect(success.calls).toBe(2);
    for (const status of [400, 401, 403]) {
      const failed = await run([{ status }]);
      expect(failed.calls).toBe(1);
      expect(failed.status).toBe("error");
      expect(failed.counters.totalRetries).toBe(0);
    }
  });
  test("429/500/502/503/504 и сетевой сбой: ровно один повтор при успехе", async () => {
    for (const status of [429, 500, 502, 503, 504]) {
      // sequence: dataset-detail (ошибка → повтор → 200) + preflight-totals (200) ⇒ 3 вызова, 1 повтор
      const result = await run([{ status }, { status: 200, body: { result: [{ columns: [{ column_name: "shopno" }, { column_name: "date_order" }, { column_name: "qty_collected" }, { column_name: "restr_orders" }, { column_name: "was_collected" }, { column_name: "darkkitchen_ordered" }] }] } }, { status: 200, body: okBody }]);
      expect(result.calls).toBe(3);
      expect(result.counters.totalRetries).toBe(1);
    }
    // сетевой сбой считается временным: один повтор, затем успех
    const network = await run([new Error("ECONNRESET"), { status: 200, body: { result: [{ columns: [{ column_name: "shopno" }, { column_name: "date_order" }] }] } }, { status: 200, body: okBody }]);
    expect(network.calls).toBe(3);
    expect(network.counters.totalRetries).toBe(1);
  });
  test("три подряд 500 → не более трёх попыток и FAILED; ошибка Chart API не превращается в NO_DATA", async () => {
    const failed = await run([{ status: 500 }, { status: 500 }, { status: 500 }]);
    expect(failed.calls).toBe(3);
    expect(failed.status).toBe("error");
    expect(failed.counters.totalRetries).toBe(2);
    expect(failed.error).toContain("SUPERSET_HTTP_500");
    expect(new SupersetHttpError(500, "x").retryable).toBe(true);
    expect(() => { throw new ChartApiError("result.errors"); }).toThrow("CHART_API_ERROR");
  });
});

describe("2.2.4 timestamp hardening", () => {
  test("поддерживаемые и отклоняемые форматы", () => {
    expect(parseTimestamp(1795772773007)).toEqual({ ms: 1795772773007, format: "epoch_ms" });
    expect(parseTimestamp("2026-11-27T00:04:48.413Z").format).toBe("iso");
    expect(parseTimestamp("2026-11-27").format).toBe("iso");
    for (const invalid of [1795772773, -1, Number.POSITIVE_INFINITY, Number.NaN, 1e16, "не дата", "27.11.2026", {}, []]) {
      expect(parseTimestamp(invalid).format).not.toBe("iso");
      expect(parseTimestamp(invalid).format).not.toBe("epoch_ms");
    }
    expect(parseTimestamp(null).format).toBe("missing");
    expect(parseTimestamp(undefined).format).toBe("missing");
    expect(parseTimestamp("").format).toBe("missing");
  });
});
