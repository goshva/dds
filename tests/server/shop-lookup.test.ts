import { describe, expect, test } from "bun:test";
import { createShopLookupService, interpretLookupResponse } from "../../src/server/shops/shop-lookup";
import { getProfileByDatasetId } from "../../src/server/shops/source-profile";
import type { ShopNo } from "../../src/server/shops/shop-identity";
import type { HttpTransport } from "../../src/server/shops/superset-http";

const PROFILE = getProfileByDatasetId(3035)!;
const noSleep = async (): Promise<void> => {};

interface Recorder { authCalls: number; postCalls: number; getCalls: number; bodies: Array<Record<string, unknown>> }
type Outcome = { status: number; body?: unknown } | Error;

function transport(auth: Outcome, post: Outcome): { transport: HttpTransport; record: Recorder } {
  const record: Recorder = { authCalls: 0, postCalls: 0, getCalls: 0, bodies: [] };
  const transport: HttpTransport = {
    async authenticate() { record.authCalls++; if (auth instanceof Error) throw auth; return { status: auth.status, body: auth.body ?? null }; },
    async get() { record.getCalls++; return { status: 200, body: null }; },
    async post(_path, body) {
      record.postCalls++; record.bodies.push(body as Record<string, unknown>);
      if (post instanceof Error) throw post;
      return { status: post.status, body: post.body ?? null };
    },
  };
  return { transport, record };
}
const ok = (shopno: unknown) => ({ status: 200, body: { result: [{ data: [{ shopno }] }] } });
const run = (post: Outcome, auth: Outcome = { status: 200, body: null }) => {
  const mock = transport(auth, post);
  return { mock, service: createShopLookupService({ transport: mock.transport, sleep: noSleep }) };
};
const queryOf = (body: Record<string, unknown> | undefined) => ((body?.queries as Array<Record<string, unknown>> | undefined)?.[0] ?? {}) as Record<string, unknown>;

describe("PATCH D — Lookup Service: payload (L1–L5)", () => {
  test("L1/L3. найденный магазин: ровно один POST, числовой фильтр, row_limit 1, только поле магазина", async () => {
    const { mock, service } = run(ok(8145));
    const result = await service.lookup(" 8145 ");
    expect(result).toMatchObject({ code: "SHOP_FOUND", shopNo: "8145", datasetId: 3035 });
    expect(mock.record.authCalls).toBe(1);
    expect(mock.record.postCalls).toBe(1);          // одна страница, без пагинации
    expect(mock.record.getCalls).toBe(0);
    expect(mock.record.bodies[0]!.datasource).toEqual({ id: 3035, type: "table" });
    const query = queryOf(mock.record.bodies[0]);
    expect(query.filters).toEqual([{ col: PROFILE.shopField, op: "IN", val: [8145] }]);
    expect(typeof (query.filters as Array<{ val: number[] }>)[0]!.val[0]).toBe("number");
    expect(query.columns).toEqual([PROFILE.shopField]);
    expect(query.row_limit).toBe(1);
    for (const absent of ["row_offset", "groupby", "orderby", "metrics"]) expect(query[absent]).toBeUndefined();
    expect(JSON.stringify(query)).not.toContain("COUNT");
    expect(JSON.stringify(query)).not.toContain(PROFILE.timeField);
  });

  test("L2. корректный пустой data — единственное доказательство отсутствия магазина", async () => {
    const { mock, service } = run({ status: 200, body: { result: [{ data: [] }] } });
    expect((await service.lookup("8145")).code).toBe("UNKNOWN_SHOP");
    expect(mock.record.postCalls).toBe(1);
  });

  test("L4. значение shopno в ответе: 8145 и \"8145\" найдены, остальные — недостоверный источник", async () => {
    expect((await run(ok(8145)).service.lookup("8145")).code).toBe("SHOP_FOUND");
    expect((await run(ok("8145")).service.lookup("8145")).code).toBe("SHOP_FOUND");
    for (const value of [9108, "08145", null, undefined, "abc", 8145.5, ""]) {
      expect((await run(ok(value)).service.lookup("8145")).code).toBe("SOURCE_UNAVAILABLE");
    }
  });

  test("L5. более одной строки при row_limit = 1 — недостоверный источник", async () => {
    const { service } = run({ status: 200, body: { result: [{ data: [{ shopno: 8145 }, { shopno: 8145 }] }] } });
    expect((await service.lookup("8145")).code).toBe("SOURCE_UNAVAILABLE");
  });

  test("L8. валидация до HTTP", async () => {
    for (const raw of ["12", "abc", "", "   ", "08145", "1234567"]) {
      const { mock, service } = run(ok(8145));
      expect((await service.lookup(raw)).code).toBe("INVALID_SHOPNO");
      expect(mock.record.authCalls + mock.record.postCalls + mock.record.getCalls).toBe(0);
    }
  });
});

describe("PATCH D — D.5.2: точное число POST-попыток (retry policy, попыток = 3)", () => {
  test("повторяемые ошибки: 429/500/502/503/ECONNRESET → ровно 3 POST, итог SOURCE_UNAVAILABLE", async () => {
    for (const status of [429, 500, 502, 503]) {
      const { mock, service } = run({ status });
      expect((await service.lookup("8145")).code).toBe("SOURCE_UNAVAILABLE");
      expect(mock.record.postCalls).toBe(3);
    }
    const network = run(new Error("ECONNRESET"));
    expect((await network.service.lookup("8145")).code).toBe("SOURCE_UNAVAILABLE");
    expect(network.mock.record.postCalls).toBe(3);
  });

  test("неповторяемые ошибки: POST 401/403 → ровно 1 POST, без повторов", async () => {
    for (const status of [401, 403]) {
      const { mock, service } = run({ status });
      expect((await service.lookup("8145")).code).toBe("SOURCE_UNAVAILABLE");
      expect(mock.record.postCalls).toBe(1);
    }
  });

  test("ошибка аутентификации 401/403 → 1 попытка authenticate, POST не запускается", async () => {
    for (const status of [401, 403]) {
      const { mock, service } = run(ok(8145), { status });
      expect((await service.lookup("8145")).code).toBe("SOURCE_UNAVAILABLE");
      expect(mock.record.authCalls).toBe(1);
      expect(mock.record.postCalls).toBe(0);
    }
  });
});

describe("PATCH D — D.5.3: некорректные ответы не превращаются в UNKNOWN_SHOP", () => {
  test("структура result/data/errors (в т.ч. ошибки некорректного типа)", () => {
    const expected = "8145" as ShopNo;
    const cases: unknown[] = [
      { result: [] },
      { result: [{ data: [] }, { data: [{ shopno: 8145 }] }] },
      { result: [{ data: [{ shopno: 8145 }] }, { data: [{ shopno: 8145 }] }] },
      {},
      null,
      { result: null },
      { result: [{}] },
      { result: [{ data: [] , errors: ["error"] }] },
      { result: [{ data: [], errors: { message: "boom" } }] },
      { result: [{ data: [], errors: "boom" }] },
      { result: [{ data: [], errors: null }] },
      { result: [{ data: null }] },
      { result: [{ data: "rows" }] },
      { result: [{ data: [{ shopno: null }] }] },
      { result: [{ data: [{ shopno: undefined }] }] },
      { result: [{ data: [{ shopno: 9108 }] }] },
      { result: [{ data: [{ shopno: "08145" }] }] },
    ];
    for (const body of cases) expect(interpretLookupResponse(body, PROFILE, expected)).toBe("SOURCE_UNAVAILABLE");
    // контрольные положительные случаи
    expect(interpretLookupResponse({ result: [{ data: [] }] }, PROFILE, expected)).toBe("UNKNOWN_SHOP");
    expect(interpretLookupResponse({ result: [{ data: [{ shopno: 8145 }] }] }, PROFILE, expected)).toBe("SHOP_FOUND");
  });
});
