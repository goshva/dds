import { describe, expect, test } from "bun:test";
import { createRetryContext } from "../../src/server/shops/retry-context";
import { createSupersetAdapter, type HttpTransport } from "../../src/server/shops/superset-adapter";
import type { RetryEvent } from "../../src/server/shops/jobs-runner";
import { newRetryCounters } from "../../src/server/shops/retry-context";

const metrics = ["qty_collected", "restr_orders", "was_collected", "darkkitchen_ordered"];
const columns = { result: [{ columns: ["shopno", "date_order", ...metrics].map((column_name) => ({ column_name })) }] };
const okBody = { result: [{ data: [{ shopno: "8145", date_order: 1795772773007, rows_total: 1, sum_qty_collected: 1, sum_restr_orders: 2, sum_was_collected: 3, sum_darkkitchen_ordered: 4 }] }] };
const input = { shopNo: "8145", datasetId: 3035, from: null, to: null };

function sequenceTransport(sequence: Array<{ status: number; body?: unknown } | Error>, counter: { calls: number }): HttpTransport {
  const next = (): { status: number; body: unknown } => {
    counter.calls++;
    const item = sequence.shift() ?? { status: 200, body: okBody };
    if (item instanceof Error) throw item;
    return { status: item.status, body: item.body ?? okBody };
  };
  return { async authenticate() { return { status: 200, body: null }; }, async get() { return next(); }, async post() { return next(); } };
}

/** Ответы выдаются по индексу вызова: параллельные контексты не перемешивают данные. */
function perCallTransport(responses: Array<{ status: number; body?: unknown } | Error>, counter: { calls: number }): HttpTransport {
  const next = (): { status: number; body: unknown } => {
    const index = counter.calls++;
    const item = responses[index] ?? { status: 200, body: okBody };
    if (item instanceof Error) throw item;
    return { status: item.status, body: item.body ?? okBody };
  };
  return { async authenticate() { return { status: 200, body: null }; }, async get() { return next(); }, async post() { return next(); } };
}

describe("ITERATION B — изоляция retry counters по runId", () => {
  test("B1: два запуска на одном экземпляре адаптера не смешивают счётчики", async () => {
    const counter = { calls: 0 };
    // run-A: 3 повтора (500 → 429 → 502 → 200); run-B: 0 повторов
    const adapter = createSupersetAdapter({ transport: sequenceTransport([{ status: 500 }, { status: 429 }, { status: 502 }, { status: 200, body: okBody }], counter), sleep: async () => {}, pauseMs: 0, maxAttempts: 4 });
    const eventsA: RetryEvent[] = [];
    const resultA = await adapter.fetch(input, { pageSize: 1000, maxPages: 3, retryContext: createRetryContext("run-A", (event) => eventsA.push(event)), onPage: () => {} });
    const counterB = { calls: 0 };
    const adapterB = createSupersetAdapter({ transport: perCallTransport([{ status: 200, body: okBody }], counterB), sleep: async () => {}, pauseMs: 0 });
    const eventsB: RetryEvent[] = [];
    const resultB = await adapterB.fetch(input, { pageSize: 1000, maxPages: 3, retryContext: createRetryContext("run-B", (event) => eventsB.push(event)), onPage: () => {} });

    expect(resultA.fetchRetries).toBe(3);
    expect(resultA.retries).toBe(3);
    expect(resultB.fetchRetries).toBe(0);
    expect(resultB.retries).toBe(0);
    expect(eventsA.length).toBe(3);
    expect(eventsB.length).toBe(0);
    expect(counter.calls).toBe(4);
  });

  test("B2: параллельные контексты не смешивают счётчики и метят события своим runId", async () => {
    const adapter = createSupersetAdapter({ transport: perCallTransport([{ status: 200, body: okBody }], { calls: 0 }), sleep: async () => {}, pauseMs: 0 });
    const slow = createSupersetAdapter({ transport: perCallTransport([{ status: 500 }, { status: 200, body: okBody }], { calls: 0 }), sleep: async () => {}, pauseMs: 0 });
    const eventsA: RetryEvent[] = []; const eventsB: RetryEvent[] = [];
    const [resultA, resultB] = await Promise.all([
      slow.fetch(input, { pageSize: 1000, maxPages: 2, retryContext: createRetryContext("run-A", (event) => eventsA.push(event)), onPage: () => {} }),
      adapter.fetch(input, { pageSize: 1000, maxPages: 2, retryContext: createRetryContext("run-B", (event) => eventsB.push(event)), onPage: () => {} }),
    ]);
    expect(resultA.retries).toBe(1);
    expect(resultB.retries).toBe(0);
    expect(resultA.retries).not.toBe(resultB.retries);
    expect(eventsA.every((event) => event.status === 500)).toBe(true);
    expect(eventsB.length).toBe(0);
  });

  test("B3: повторный запуск на том же экземпляре начинается с нуля", async () => {
    const counter = { calls: 0 };
    const adapter = createSupersetAdapter({ transport: sequenceTransport([{ status: 500 }, { status: 200, body: okBody }, { status: 200, body: okBody }], counter), sleep: async () => {}, pauseMs: 0 });
    const first = await adapter.fetch(input, { pageSize: 1000, maxPages: 2, retryContext: createRetryContext("run-A"), onPage: () => {} });
    const second = await adapter.fetch(input, { pageSize: 1000, maxPages: 2, retryContext: createRetryContext("run-A-again"), onPage: () => {} });
    expect(first.retries).toBe(1);
    expect(second.retries).toBe(0);
  });

  test("B4: отсутствие event bridge не ломает счётчики и не подавляет ошибки", async () => {
    const adapter = createSupersetAdapter({ transport: sequenceTransport([{ status: 500 }, { status: 200, body: okBody }], { calls: 0 }), sleep: async () => {}, pauseMs: 0 });
    const result = await adapter.fetch(input, { pageSize: 1000, maxPages: 2, retryContext: createRetryContext("run-no-bridge"), onPage: () => {} });
    expect(result.retries).toBe(1);
    const failing = createSupersetAdapter({ transport: sequenceTransport([{ status: 401 }], { calls: 0 }), sleep: async () => {}, pauseMs: 0 });
    await expect(failing.fetch(input, { pageSize: 1000, maxPages: 2, retryContext: createRetryContext("run-401"), onPage: () => {} })).rejects.toThrow("SUPERSET_HTTP_401");
  });

  test("B5: totalRetries равен сумме категорий, двойного учёта нет", async () => {
    const counters = newRetryCounters();
    expect(counters).toEqual({ loginRetries: 0, metadataRetries: 0, fetchRetries: 0, totalRetries: 0 });
    const events: RetryEvent[] = [];
    // metadata-повтор (dataset detail 500) — отдельный запуск
    const metaCounter = { calls: 0 };
    const metaAdapter = createSupersetAdapter({ transport: sequenceTransport([{ status: 500 }, { status: 200, body: columns }], metaCounter), sleep: async () => {}, pauseMs: 0 });
    await metaAdapter.preflight(input, { retryContext: createRetryContext("run-sum", (event) => events.push(event) )});
    // два fetch-повтора (page 500, 429) — тот же runId, отдельный контекст
    const fetchCounter = { calls: 0 };
    const fetchAdapter = createSupersetAdapter({ transport: sequenceTransport([{ status: 500 }, { status: 429 }, { status: 200, body: okBody }], fetchCounter), sleep: async () => {}, pauseMs: 0 });
    const result = await fetchAdapter.fetch(input, { pageSize: 1000, maxPages: 2, retryContext: createRetryContext("run-sum", (event) => events.push(event)), onPage: () => {} });
    expect(result.metadataRetries! + result.fetchRetries! + result.loginRetries!).toBe(result.retries);
    expect(result.fetchRetries).toBe(2);
    expect(result.loginRetries).toBe(0);
    expect(events.every((event) => ["login", "metadata", "fetch"].includes(event.stage))).toBe(true);
    expect(events.filter((event) => event.stage === "metadata").length).toBe(1);
  });
});
