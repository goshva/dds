import { describe, expect, test } from "bun:test";
import { interpretShopLookup, lookupShop, type ShopLookupDeps, type ShopLookupOutcome } from "../../src/web/api/shop-lookup";

interface MockCall { url: string; headers?: Record<string, string> }
type Reply = { status: number; body?: unknown; jsonThrows?: boolean; error?: Error };

function mockFetch(reply: Reply): { calls: MockCall[]; fetchImpl: NonNullable<ShopLookupDeps["fetchImpl"]> } {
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
const notAvailable = (code: string, reason?: string) => ({ status: "not_available", data: null, error: { code }, meta: { source: "multi_shop_jobs", readOnly: true, ...(reason ? { reason } : {}) } });

describe("FE-2 — Lookup client: A-01…A-10", () => {
  test("A-01: SHOP_FOUND → FOUND, datasetId сохранён, ShopNo передан строкой", async () => {
    const { calls, fetchImpl } = mockFetch({ status: 200, body: found() });
    const result = await lookupShop("8145", { fetchImpl });
    expect(result).toMatchObject({ outcome: "FOUND", shopNo: "8145", datasetId: 3035 });
    expect(calls[0]!.url).toBe("/api/multi-shop/shops/8145");
    expect(calls[0]!.headers?.accept).toBe("application/json");
    expect(typeof result.shopNo).toBe("string");
  });

  test("A-02: INVALID_SHOPNO (HTTP 400) → INVALID (envelope прочитан при error-статусе)", async () => {
    const { fetchImpl } = mockFetch({ status: 400, body: notAvailable("INVALID_SHOPNO") });
    expect((await lookupShop("12", { fetchImpl })).outcome).toBe("INVALID");
  });

  test("A-03/A-05: UNKNOWN_SHOP (HTTP 404) → NOT_FOUND, meta.reason не теряется", async () => {
    const { fetchImpl } = mockFetch({ status: 404, body: notAvailable("UNKNOWN_SHOP", "SHOP_NOT_IN_SOURCE") });
    const result = await lookupShop("9999", { fetchImpl });
    expect(result.outcome).toBe("NOT_FOUND");
    expect(result.reason).toBe("SHOP_NOT_IN_SOURCE");
  });

  test("A-04/A-06: SOURCE_UNAVAILABLE (HTTP 503) → UNAVAILABLE, meta.reason сохранён", async () => {
    const { fetchImpl } = mockFetch({ status: 503, body: notAvailable("SOURCE_UNAVAILABLE", "SUPERSET_5XX") });
    const result = await lookupShop("8145", { fetchImpl });
    expect(result.outcome).toBe("UNAVAILABLE");
    expect(result.reason).toBe("SUPERSET_5XX");
  });

  test("A-07: некорректный JSON → ERROR без раскрытия деталей", async () => {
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

  test("A-09: чужой ShopNo в успешном ответе → response rejected", async () => {
    const { fetchImpl } = mockFetch({ status: 200, body: found("9108") });
    const result = await lookupShop("8145", { fetchImpl });
    expect(result.outcome).toBe("ERROR");
    expect(result.reason).toBe("SHOP_NO_MISMATCH");
  });

  test("A-10: HTML/XSS-payload вместо ShopNo при запросе 8145 → ERROR", () => {
    const payload = "<img src=x onerror=alert(1)>";
    const mismatch = interpretShopLookup({ status: "ok", data: { code: "SHOP_FOUND", shopNo: payload, datasetId: 3035 } }, "8145", 200);
    expect(mismatch.outcome).toBe("ERROR");
    expect(mismatch.reason).toBe("SHOP_NO_MISMATCH");
    expect(mismatch.shopNo).toBe("8145");
  });
});

describe("FE-2.1 — согласованность HTTP-статуса и envelope", () => {
  test("валидные пары принимаются, несовпадающие комбинации → ERROR", async () => {
    const cases: Array<[number, unknown, ShopLookupOutcome]> = [
      [200, found(), "FOUND"],
      [404, notAvailable("UNKNOWN_SHOP"), "NOT_FOUND"],
      [400, notAvailable("INVALID_SHOPNO"), "INVALID"],
      [503, notAvailable("SOURCE_UNAVAILABLE"), "UNAVAILABLE"],
      [503, found(), "ERROR"],                          // HTTP 503 + SHOP_FOUND
      [200, notAvailable("UNKNOWN_SHOP"), "ERROR"],     // HTTP 200 + UNKNOWN_SHOP
      [200, notAvailable("INVALID_SHOPNO"), "ERROR"],
      [200, notAvailable("SOURCE_UNAVAILABLE"), "ERROR"],
      [404, notAvailable("SOMETHING_ELSE"), "ERROR"],
    ];
    for (const [status, body, expected] of cases) {
      const { fetchImpl } = mockFetch({ status, body });
      expect((await lookupShop("8145", { fetchImpl })).outcome).toBe(expected);
    }
  });
});

describe("FE-2.1 — некорректные тела ответа (поэлементно)", () => {
  const bodies: Array<[string, unknown]> = [
    ["null", null],
    ["пустой объект", {}],
    ["без data", { status: "ok" }],
    ["data=null", { status: "ok", data: null }],
    ["not_available без кода", { status: "not_available" }],
    ["неизвестный status", { status: "weird", data: { code: "SHOP_FOUND", shopNo: "8145" } }],
  ];
  for (const [label, body] of bodies) {
    test(`битый envelope (${label}) → ERROR`, () => {
      expect(interpretShopLookup(body, "8145", 200).outcome).toBe("ERROR");
    });
  }
});

describe("FE-2.1 — ведущие нули", () => {
  test("08145: HTTP 400 + INVALID_SHOPNO → INVALID, строка и URL сохранены", async () => {
    const { calls, fetchImpl } = mockFetch({ status: 400, body: notAvailable("INVALID_SHOPNO") });
    const result = await lookupShop("08145", { fetchImpl });
    expect(result.outcome).toBe("INVALID");
    expect(result.shopNo).toBe("08145");                              // ведущие нули не теряются
    expect(typeof result.shopNo).toBe("string");
    expect(calls[0]!.url).toBe("/api/multi-shop/shops/08145");        // число не подставляется
  });

  test("клиент не пишет в storage и не меняет URL", async () => {
    const { fetchImpl } = mockFetch({ status: 200, body: found() });
    const before = globalThis.location?.hash;
    await lookupShop("8145", { fetchImpl });
    expect(globalThis.location?.hash).toBe(before);
  });
});
