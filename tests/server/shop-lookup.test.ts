import { describe, expect, test } from "bun:test";
import { createShopLookupService } from "../../src/server/shops/shop-lookup";
import type { HttpTransport } from "../../src/server/shops/superset-http";

interface Recorder { calls: string[]; bodies: Array<Record<string, unknown>> }

type AuthOutcome = { status: number; body?: unknown } | Error;
type PostOutcome = { status: number; body?: unknown } | Error;

function transportFor(post: PostOutcome, auth: AuthOutcome = { status: 200, body: null }): { transport: HttpTransport; record: Recorder } {
  const record: Recorder = { calls: [], bodies: [] };
  const transport: HttpTransport = {
    async authenticate() {
      record.calls.push("authenticate");
      if (auth instanceof Error) throw auth;
      return { status: auth.status, body: auth.body ?? null };
    },
    async get(path) { record.calls.push(`get:${path}`); return { status: 200, body: null }; },
    async post(path, body) {
      record.calls.push(`post:${path}`);
      record.bodies.push(body as Record<string, unknown>);
      if (post instanceof Error) throw post;
      return { status: post.status, body: post.body ?? null };
    },
  };
  return { transport, record };
}

const row = (shopno: unknown) => ({ result: [{ data: [{ shopno }] }] });
const queryOf = (body: Record<string, unknown> | undefined) => ((body?.queries as Array<Record<string, unknown>> | undefined)?.[0] ?? {}) as Record<string, unknown>;



describe("STAGE 2.3 / PATCH D — shop lookup service", () => {
  test("A. магазин найден: числовой фильтр [8145], row_limit 1, только поле магазина", async () => {
    const { transport, record } = transportFor({ status: 200, body: row(8145) });
    const result = await createShopLookupService({ transport, sleep: async () => {} }).lookup(" 8145 ");
    expect(result.code).toBe("SHOP_FOUND");
    expect(result.shopNo).toBe("8145");
    expect(result.datasetId).toBe(3035);
    expect(record.calls[0]).toBe("authenticate");
    const query = queryOf(record.bodies[0]);
    expect(query.filters).toEqual([{ col: "shopno", op: "IN", val: [8145] }]);
    expect(typeof (query.filters as Array<{ val: number[] }>)[0]!.val[0]).toBe("number");
    expect(query.row_limit).toBe(1);
    expect(query.columns).toEqual(["shopno"]);
    expect(query.row_offset).toBeUndefined();
    expect(query.groupby).toBeUndefined();
    expect(query.metrics).toBeUndefined();
    expect(JSON.stringify(query)).not.toContain("COUNT");
    expect(record.calls.filter((call) => call.startsWith("post:")).length).toBe(1); // одна страница, без пагинации
  });

  test("B. корректный пустой результат → UNKNOWN_SHOP, без дополнительных запросов", async () => {
    const { transport, record } = transportFor({ status: 200, body: { result: [{ data: [] }] } });
    const result = await createShopLookupService({ transport, sleep: async () => {} }).lookup("8145");
    expect(result.code).toBe("UNKNOWN_SHOP");
    expect(record.calls.filter((call) => call.startsWith("post:")).length).toBe(1);
  });

  test("C. строгая изоляция: чужой/null shopno → SOURCE_UNAVAILABLE, не UNKNOWN_SHOP", async () => {
    for (const value of [9108, null, undefined, "abc", 8145.5]) {
      const { transport } = transportFor({ status: 200, body: row(value) });
      expect((await createShopLookupService({ transport, sleep: async () => {} }).lookup("8145")).code).toBe("SOURCE_UNAVAILABLE");
    }
  });

  test("C2. более одной строки при row_limit=1 → SOURCE_UNAVAILABLE", async () => {
    const { transport } = transportFor({ status: 200, body: { result: [{ data: [{ shopno: 8145 }, { shopno: 8145 }] }] } });
    expect((await createShopLookupService({ transport, sleep: async () => {} }).lookup("8145")).code).toBe("SOURCE_UNAVAILABLE");
  });

  test("C3. integer-профиль: \"8145\" принимается правилами identity, \"08145\" — INVALID_SHOPNO без HTTP", async () => {
    const numeric = transportFor({ status: 200, body: row("8145") });
    expect((await createShopLookupService({ transport: numeric.transport, sleep: async () => {} }).lookup("8145")).code).toBe("SHOP_FOUND");

    const leadingZeros = transportFor({ status: 200, body: row(8145) });
    const result = await createShopLookupService({ transport: leadingZeros.transport, sleep: async () => {} }).lookup("08145");
    expect(result.code).toBe("INVALID_SHOPNO");
    expect(leadingZeros.record.calls.length).toBe(0); // до HTTP
  });

  test("D. некорректный shopNo: до HTTP, код INVALID_SHOPNO", async () => {
    for (const raw of ["12", "abc", "", "   ", "1234567"]) {
      const { transport, record } = transportFor({ status: 200, body: row(8145) });
      expect((await createShopLookupService({ transport, sleep: async () => {} }).lookup(raw)).code).toBe("INVALID_SHOPNO");
      expect(record.calls.length).toBe(0);
    }
  });

  test("E. ошибки Superset/сети/структуры → SOURCE_UNAVAILABLE (не found=false, не UNKNOWN_SHOP)", async () => {
    const outcomes: PostOutcome[] = [
      { status: 401 }, { status: 403 }, { status: 429 }, { status: 500 }, new Error("ECONNRESET"),
      { status: 200, body: { result: [{ data: [], errors: ["boom"] }] } },
      { status: 200, body: { result: [{}] } },
      { status: 200, body: {} },
      { status: 200, body: null },
    ];
    for (const outcome of outcomes) {
      const { transport } = transportFor(outcome);
      const result = await createShopLookupService({ transport, sleep: async () => {} }).lookup("8145");
      expect(result.code).toBe("SOURCE_UNAVAILABLE");
    }
  });

  test("E2. ошибка аутентификации → SOURCE_UNAVAILABLE без запроса данных", async () => {
    const { transport, record } = transportFor({ status: 200, body: row(8145) }, { status: 401 });
    expect((await createShopLookupService({ transport, sleep: async () => {} }).lookup("8145")).code).toBe("SOURCE_UNAVAILABLE");
    expect(record.calls.filter((call) => call.startsWith("post:")).length).toBe(0);
  });
});
