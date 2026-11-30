import { describe, expect, test } from "bun:test";
import { createSupersetAdapter, prepareSourceInput, SourceInputError } from "../../src/server/shops/superset-adapter";
import type { HttpTransport } from "../../src/server/shops/superset-http";
import { createRetryContext } from "../../src/server/shops/retry-context";
import { getProfileByDatasetId } from "../../src/server/shops/source-profile";

const COLUMNS = ["shopno", "date_order", "qty_collected", "restr_orders", "was_collected", "darkkitchen_ordered"];
const TS = 1795133011853;

interface Recorder { calls: string[]; bodies: Array<Record<string, unknown>>; rows: Array<Record<string, unknown>> }

function mockTransport(rows: Array<Record<string, unknown>> = []): { transport: HttpTransport; record: Recorder } {
  const record: Recorder = { calls: [], bodies: [], rows };
  const transport: HttpTransport = {
    async authenticate() { record.calls.push("authenticate"); return { status: 200, body: null }; },
    async get(path) {
      record.calls.push(`get:${path}`);
      if (rows.length === 0) return { status: 200, body: { result: { columns: COLUMNS.map((column_name) => ({ column_name })) } } };
      return { status: 200, body: { result: { columns: COLUMNS.map((column_name) => ({ column_name })) } } };
    },
    async post(path, body) {
      record.calls.push(`post:${path}`);
      record.bodies.push(body as Record<string, unknown>);
      const isPreflight = JSON.stringify(body).includes("COUNT_DISTINCT");
      const data = isPreflight ? [{ rows_total: 1, marks: 1, first_ts: TS, last_ts: TS }] : rows;
      return { status: 200, body: { result: [{ data }] } };
    },
  };
  return { transport, record };
}

const queryOf = (body: Record<string, unknown>): Record<string, unknown> => (body as { queries: Array<Record<string, unknown>> }).queries[0]!;
const filterOf = (body: Record<string, unknown>): Record<string, unknown> => (queryOf(body).filters as Array<Record<string, unknown>>)[0]!;

describe("STAGE 2.3 / PATCH C — adapter: profile, фильтры, изоляция строк", () => {
  test("A. preflight: фильтр магазина — числовое значение из identity, имена полей из профиля", async () => {
    const { transport, record } = mockTransport();
    const adapter = createSupersetAdapter({ transport, sleep: async () => {}, pauseMs: 0 });
    const report = await adapter.preflight({ shopNo: "8145", datasetId: 3035, from: null, to: null }, { retryContext: createRetryContext("run-a") });
    const body = record.bodies[0]!;
    const filter = filterOf(body);
    const profile = getProfileByDatasetId(3035)!;
    expect(filter.col).toBe(profile.shopField);
    expect(filter.op).toBe("IN");
    expect(filter.val).toEqual([8145]);
    expect(typeof (filter.val as number[])[0]).toBe("number");     // именно number, не "8145"
    expect(report.shopNo).toBe("8145");
    expect(record.calls[0]).toBe("authenticate");                  // auth до данных
  });

  test("B. fetch: groupby/orderby и числовой фильтр — из профиля", async () => {
    const { transport, record } = mockTransport([{ shopno: 8145, date_order: TS, rows_total: 1, sum_qty_collected: 1, sum_restr_orders: 1, sum_was_collected: 1, sum_darkkitchen_ordered: 0 }]);
    const adapter = createSupersetAdapter({ transport, sleep: async () => {}, pauseMs: 0 });
    const result = await adapter.fetch({ shopNo: "8145", datasetId: 3035, from: null, to: null }, { pageSize: 100, maxPages: 2, retryContext: createRetryContext("run-b"), onPage: () => {} });
    const body = record.bodies[0]!;
    const profile = getProfileByDatasetId(3035)!;
    expect(queryOf(body).groupby).toEqual([profile.shopField, profile.timeField]);
    expect(queryOf(body).orderby).toEqual([[profile.timeField, true]]);
    expect(filterOf(body).val).toEqual([8145]);
    expect(result.observations[0]!.tsMs).toBe(TS);                 // timestamp прочитан по profile.timeField
    expect(result.foreignRecords).toBe(0);
  });

  test("C. row-level isolation: чужие и некорректные строки → foreignRecords, в observations не попадают", async () => {
    const rows = [
      { shopno: 8145, date_order: TS, rows_total: 1, sum_qty_collected: 1, sum_restr_orders: 1, sum_was_collected: 1, sum_darkkitchen_ordered: 0 },
      { shopno: 9108, date_order: TS + 1000, rows_total: 1, sum_qty_collected: 2, sum_restr_orders: 2, sum_was_collected: 1, sum_darkkitchen_ordered: 1 },
      { shopno: null, date_order: TS + 2000, rows_total: 1, sum_qty_collected: 3, sum_restr_orders: 3, sum_was_collected: 1, sum_darkkitchen_ordered: 1 },
      { shopno: "abc", date_order: TS + 3000, rows_total: 1, sum_qty_collected: 4, sum_restr_orders: 4, sum_was_collected: 1, sum_darkkitchen_ordered: 1 },
    ];
    const { transport } = mockTransport(rows);
    const adapter = createSupersetAdapter({ transport, sleep: async () => {}, pauseMs: 0 });
    const result = await adapter.fetch({ shopNo: "8145", datasetId: 3035, from: null, to: null }, { pageSize: 100, maxPages: 2, retryContext: createRetryContext("run-c"), onPage: () => {} });
    expect(result.foreignRecords).toBe(3);
    expect(result.observations.length).toBe(1);
    expect(result.observations[0]!.tsMs).toBe(TS);
  });

  test("C2. integer-профиль: строковое \"8145\" допустимо, \"08145\" отклоняется", async () => {
    const rows = [
      { shopno: "8145", date_order: TS, rows_total: 1, sum_qty_collected: 1, sum_restr_orders: 1, sum_was_collected: 1, sum_darkkitchen_ordered: 0 },
      { shopno: "08145", date_order: TS + 1000, rows_total: 1, sum_qty_collected: 2, sum_restr_orders: 2, sum_was_collected: 1, sum_darkkitchen_ordered: 1 },
    ];
    const { transport } = mockTransport(rows);
    const adapter = createSupersetAdapter({ transport, sleep: async () => {}, pauseMs: 0 });
    const result = await adapter.fetch({ shopNo: "8145", datasetId: 3035, from: null, to: null }, { pageSize: 100, maxPages: 2, retryContext: createRetryContext("run-c2"), onPage: () => {} });
    expect(result.observations.length).toBe(1);   // "8145" принят
    expect(result.foreignRecords).toBe(1);        // "08145" — неоднозначность, отклонён
  });

  test("D. валидация до HTTP: transport не вызывается ни разу", async () => {
    const cases: Array<{ input: { shopNo: string; datasetId: number; from: null; to: null }; code: "SOURCE_PROFILE_NOT_FOUND" | "INVALID_SHOPNO" | "INVALID_SHOPNO_FOR_PROFILE" }> = [
      { input: { shopNo: "8145", datasetId: 9999, from: null, to: null }, code: "SOURCE_PROFILE_NOT_FOUND" },
      { input: { shopNo: "12", datasetId: 3035, from: null, to: null }, code: "INVALID_SHOPNO" },
      { input: { shopNo: "abc", datasetId: 3035, from: null, to: null }, code: "INVALID_SHOPNO" },
      { input: { shopNo: "08145", datasetId: 3035, from: null, to: null }, code: "INVALID_SHOPNO_FOR_PROFILE" },
    ];
    for (const scenario of cases) {
      const { transport, record } = mockTransport();
      const adapter = createSupersetAdapter({ transport, sleep: async () => {}, pauseMs: 0 });
      let thrown: unknown = null;
      try {
        await adapter.preflight(scenario.input, { retryContext: createRetryContext("run-d") });
      } catch (error) {
        thrown = error;
      }
      expect(thrown instanceof SourceInputError).toBe(true);
      const actualCode: string = (thrown as SourceInputError).code;
      const expectedCode: string = scenario.code;
      expect(actualCode).toBe(expectedCode);
      expect(record.calls.length).toBe(0);        // authenticate/get/post не вызваны
    }
  });

  test("D2. prepareSourceInput: канонический shopNo и числовое значение для источника", () => {
    const prepared = prepareSourceInput({ shopNo: " 8145 ", datasetId: 3035, from: null, to: null });
    expect(String(prepared.shopNo)).toBe("8145");
    expect(prepared.sourceShopNo).toBe(8145);
    expect(prepared.profile.id).toBe("darkstore-3035");
  });
});
