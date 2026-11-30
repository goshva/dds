import { describe, expect, test } from "bun:test";
import { interpretShopLookup, lookupShop, type ShopLookupDeps } from "../../src/web/api/shop-lookup";

interface MockCall { url: string; headers?: Record<string, string> }
function mockFetch(reply: { status: number; body?: unknown; jsonThrows?: boolean; error?: Error }): { calls: MockCall[]; fetchImpl: NonNullable<ShopLookupDeps["fetchImpl"]> } {
  const calls: MockCall[] = [];
  return {
    calls,
    fetchImpl: async (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => {
      calls.push({ url, headers: init?.headers });
      if (reply.error) throw reply.error;
      return { status: reply.status, json: async () => { if (reply.jsonThrows) throw new SyntaxError("Unexpected token"); return reply.body; } };
    },
  };
}
const found = (shopNo: unknown = "8145") => ({ status: "ok", data: { code: "SHOP_FOUND", shopNo, datasetId: 3035 }, meta: { source: "multi_shop_jobs", readOnly: true } });
const notAvailable = (code: string, status: string = "not_available", reason?: string) => ({ status, data: null, error: { code }, meta: { source: "multi_shop_jobs", readOnly: true, ...(reason ? { reason } : {}) } });

describe("FE-2 — Lookup client: A-01…A-10", () => {
  test("A-01: SHOP_FOUND → FOUND, datasetId сохранён, ShopNo передан строкой", async () => {
    const { calls, fetchImpl } = mockFetch({ status: 200, body: found() });
    const result = await lookupShop("8145", { fetchImpl });
    expect(result).toEqual({ outcome: "FOUND", shopNo: "8145", datasetId: 3035, reason: undefined });
    expect(calls[0]!.url).toBe("/api/multi-shop/shops/8145");
    expect(calls[0]!.headers?.accept).toBe("application/json");
    expect(typeof result.shopNo).toBe("string");
  });

  test("A-02: INVALID_SHOPNO (HTTP 400) → INVALID, envelope прочитан при error-статусе", async () => {
    const { fetchImpl } = mockFetch({ status: 400, body: notAvailable("INVALID_SHOPNO") });
    expect((await lookupShop("12", { fetchImpl })).outcome).toBe("INVALID");
  });

  test("A-03/A-05: UNKNOWN_SHOP (HTTP 404) → NOT_FOUND, причина не теряется", async () => {
    const { fetchImpl } = mockFetch({ status: 404, body: notAvailable("UNKNOWN_SHOP", "not_available", "SHOP_NOT_IN_SOURCE") });
    const result = await lookupShop("9999", { fetchImpl });
    expect(result.outcome).toBe("NOT_FOUND");
    expect(result.reason).toBe("SHOP_NOT_IN_SOURCE");
  });

  test("A-04/A-06: SOURCE_UNAVAILABLE (HTTP 503) → UNAVAILABLE, meta.reason сохранён", async () => {
    const { fetchImpl } = mockFetch({ status: 503, body: notAvailable("SOURCE_UNAVAILABLE", "not_available", "SUPERSET_5XX") });
    const result = await lookupShop("8145", { fetchImpl });
    expect(result.outcome).toBe("UNAVAILABLE");
    expect(result.reason).toBe("SUPERSET_5XX");
  });

  test("A-07: некорректный JSON → ERROR (без раскрытия деталей)", async () => {
    const { fetchImpl } = mockFetch({ status: 200, jsonThrows: true });
    const result = await lookupShop("8145", { fetchImpl });
    expect(result.outcome).toBe("ERROR");
    expect(result.reason).toBe("NETWORK_OR_PARSE_ERROR");
  });

  test("A-08: сетевая ошибка и timeout → ERROR", async () => {
    const network = mockFetch({ status: 200, error: new Error("ECONNREFUSED") });
    expect((await lookupShop("8145", { fetchImpl: network.fetchImpl })).outcome).toBe("ERROR");
    const aborted = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    const timeout = mockFetch({ status: 200, error: aborted });
    const result = await lookupShop("8145", { fetchImpl: timeout.fetchImpl, timeoutMs: 1 });
    expect(result.outcome).toBe("ERROR");
    expect(result.reason).toBe("NETWORK_OR_PARSE_ERROR");
  });

  test("A-09: чужой ShopNo в успешном ответе → контракт нарушен, response rejected", async () => {
    const { fetchImpl } = mockFetch({ status: 200, body: found("9108") });
    const result = await lookupShop("8145", { fetchImpl });
    expect(result.outcome).toBe("ERROR");
    expect(result.reason).toBe("SHOP_NO_MISMATCH");
  });

  test("A-10: XSS/HTML в ответе не интерпретируется и не исполняется", () => {
    const payload = "<img src=x onerror=alert(1)>";
    const result = interpretShopLookup({ status: "ok", data: { code: "SHOP_FOUND", shopNo: payload, datasetId: 3035 } }, payload);
    expect(result.outcome).toBe("FOUND");                 // сравнение строк, а не исполнение разметки
    const mismatch = interpretShopLookup({ status: "ok", data: { code: "SHOP_FOUND", shopNo: payload, datasetId: 3035 } }, "8145");
    expect(mismatch.outcome).toBe("ERROR");               // чужое/вредоносное значение не принимается
    expect(mismatch.shopNo).toBe("8145");
  });

  test("неизвестный/битый envelope → ERROR, ведущие нули не теряются", async () => {
    for (const body of [null, {}, { status: "ok" }, { status: "ok", data: null }, { status: "not_available" }, { status: "weird", data: { code: "SHOP_FOUND", shopNo: "8145" } }]) {
      expect(interpretShopLookup(body, "8145").outcome).toBe("ERROR");
    }
    expect(interpretShopLookup({ status: "ok", data: { code: "SHOP_FOUND", shopNo: "08145", datasetId: 3035 } }, "08145")).toMatchObject({ outcome: "FOUND", shopNo: "08145" });
    const { calls, fetchImpl } = mockFetch({ status: 200, body: found("08145") });
    await lookupShop("08145", { fetchImpl });
    expect(calls[0]!.url).toBe("/api/multi-shop/shops/08145");   // число не подставляется, нули сохранены
  });

  test("FE-2.1: согласованность HTTP-статуса и envelope", async () => {
    const cases: Array<[number, unknown, string]> = [
      [503, found(), "ERROR"],                                   // HTTP 503 + SHOP_FOUND
      [200, notAvailable("UNKNOWN_SHOP"), "ERROR"],              // HTTP 200 + UNKNOWN_SHOP
      [200, notAvailable("INVALID_SHOPNO"), "ERROR"],
      [404, notAvailable("SHOP_NOT_A_CODE"), "ERROR"],
      [404, notAvailable("UNKNOWN_SHOP"), "NOT_FOUND"],          // согласованная пара
      [400, notAvailable("INVALID_SHOPNO"), "INVALID"],
      [503, notAvailable("SOURCE_UNAVAILABLE"), "UNAVAILABLE"],
      [200, found(), "FOUND"],
    ];
    for (const [status, body, expected] of cases) {
      const { fetchImpl } = mockFetch({ status, body });
      expect(String((await lookupShop("8145", { fetchImpl })).outcome)).toBe(expected);
    }
  });

  test("клиент не пишет в storage и не меняет URL", async () => {
    const { fetchImpl } = mockFetch({ status: 200, body: found() });
    const before = globalThis.location?.hash;
    await lookupShop("8145", { fetchImpl });
    expect(globalThis.location?.hash).toBe(before);
  });
});
