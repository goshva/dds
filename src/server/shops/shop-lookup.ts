import { callWithRetry, defaultTransport, type HttpTransport } from "./superset-http";
import { createRetryContext } from "./retry-context";
import { getActiveSourceProfile, type SourceProfile } from "./source-profile";
import { matchesShopNo, normalizeShopNo, toSourceShopNo, type ShopNo } from "./shop-identity";

export type ShopLookupCode = "SHOP_FOUND" | "UNKNOWN_SHOP" | "INVALID_SHOPNO" | "SOURCE_UNAVAILABLE";

export interface ShopLookupResult {
  code: ShopLookupCode;
  shopNo: string;
  datasetId: number;
}

export interface ShopLookupService {
  lookup(shopNo: string): Promise<ShopLookupResult>;
}

/** Читает ответ Chart Data API строго: 2xx недостаточно, проверяется структура и значение магазина. */
export function interpretLookupResponse(body: unknown, profile: SourceProfile, expectedShopNo: ShopNo): ShopLookupCode {
  const result = (body as { result?: Array<{ data?: Array<Record<string, unknown>>; errors?: unknown[] }> })?.result?.[0];
  if (!result || result.errors && result.errors.length > 0) return "SOURCE_UNAVAILABLE";
  if (!Array.isArray(result.data)) return "SOURCE_UNAVAILABLE";
  if (result.data.length === 0) return "UNKNOWN_SHOP";
  if (result.data.length > 1) return "SOURCE_UNAVAILABLE"; // нарушение контракта row_limit: 1
  const row = result.data[0]!;
  return matchesShopNo(row[profile.shopField], expectedShopNo, profile.shopFieldType) ? "SHOP_FOUND" : "SOURCE_UNAVAILABLE";
}

/** Read-only lookup магазина в источнике: аутентификация + один bounded запрос, без job и побочных эффектов. */
export function createShopLookupService(options: { transport?: HttpTransport; profile?: SourceProfile } = {}): ShopLookupService {
  const transport = options.transport ?? defaultTransport();
  const events = { push: () => {} };
  const retryOptions = { attempts: 3, sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)), events };

  return {
    async lookup(rawShopNo: string): Promise<ShopLookupResult> {
      const profile = options.profile ?? getActiveSourceProfile();
      const shopNo = normalizeShopNo(rawShopNo);
      if (shopNo === null) return { code: "INVALID_SHOPNO", shopNo: String(rawShopNo), datasetId: profile.datasetId };
      const sourceShopNo = toSourceShopNo(shopNo, profile.shopFieldType);
      if (sourceShopNo === null) return { code: "INVALID_SHOPNO", shopNo, datasetId: profile.datasetId }; // "08145" для integer
      // Временный retry-контекст: события lookup не пишутся в журнал заданий.
      const context = createRetryContext(`lookup-${shopNo}`);
      try {
        await callWithRetry("lookup-authenticate", "login", context, retryOptions, () => transport.authenticate(), () => null);
        const response = await callWithRetry("lookup-shop", "fetch", context, retryOptions, () => transport.post("/api/v1/chart/data", {
          datasource: { id: profile.datasetId, type: "table" },
          queries: [{
            filters: [{ col: profile.shopField, op: "IN", val: [sourceShopNo] }],
            columns: [profile.shopField],
            row_limit: 1,
          }],
          result_format: "json",
          result_type: "full",
        }), (body) => body);
        return { code: interpretLookupResponse(response, profile, shopNo), shopNo, datasetId: profile.datasetId };
      } catch {
        // Техническая ошибка источника (401/403/429/5xx/сеть/структура) — не UNKNOWN_SHOP.
        return { code: "SOURCE_UNAVAILABLE", shopNo, datasetId: profile.datasetId };
      }
    },
  };
}
