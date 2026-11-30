/** Data Isolation Guard: решение о доступе к аналитике по ПОДТВЕРЖДЁННОМУ магазину (не по черновику ввода). */
export type IsolationDecision = "SHOP_SELECTION_REQUIRED" | "ALLOW_LEGACY_7745" | "READ_MODEL_NOT_READY";

/** Единственный магазин, для которого существующие /api/v1/* read-models действительно содержат данные. */
export const LEGACY_SHOP_NO = "7745";

/**
 * Правила доступа:
 *   null                     → SHOP_SELECTION_REQUIRED (аналитика запрещена);
 *   "7745"                   → ALLOW_LEGACY_7745 (существующие запросы разрешены);
 *   любой другой подтверждённый → READ_MODEL_NOT_READY (legacy-данные 7745 не показывать).
 * Черновик ввода (inputShopNo) здесь не участвует: он не является активным магазином.
 */
export function isolationDecision(selectedShopNo: string | null | undefined): IsolationDecision {
  if (selectedShopNo === null || selectedShopNo === undefined || selectedShopNo === "") return "SHOP_SELECTION_REQUIRED";
  return selectedShopNo === LEGACY_SHOP_NO ? "ALLOW_LEGACY_7745" : "READ_MODEL_NOT_READY";
}

/** Разрешены ли запросы к legacy /api/v1/* (единственная точка проверки для путей загрузки). */
export function allowsLegacyAnalytics(selectedShopNo: string | null | undefined): boolean {
  return isolationDecision(selectedShopNo) === "ALLOW_LEGACY_7745";
}
