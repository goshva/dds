import { describe, expect, test } from "bun:test";
import { allowsLegacyAnalytics, isolationDecision, LEGACY_SHOP_NO } from "../../src/web/data-isolation";
import { createShopSelectorController } from "../../src/web/shop-selector-controller";
import type { ShopLookupResult } from "../../src/web/api/shop-lookup";

const reply = (outcome: ShopLookupResult["outcome"], shopNo: string): ShopLookupResult => ({ outcome, shopNo });

describe("FE-4.4 G-01…G-06 — Data Isolation Guard", () => {
  test("G-01: selectedShopNo = null → SHOP_SELECTION_REQUIRED, legacy запрещён", () => {
    for (const value of [null, undefined, ""]) {
      expect(isolationDecision(value)).toBe("SHOP_SELECTION_REQUIRED");
      expect(allowsLegacyAnalytics(value)).toBe(false);
    }
  });

  test("G-02: selectedShopNo = \"7745\" → ALLOW_LEGACY_7745", () => {
    expect(isolationDecision("7745")).toBe("ALLOW_LEGACY_7745");
    expect(allowsLegacyAnalytics("7745")).toBe(true);
    expect(LEGACY_SHOP_NO).toBe("7745");
  });

  test("G-03: selectedShopNo = \"9108\" → READ_MODEL_NOT_READY, legacy запрещён", () => {
    expect(isolationDecision("9108")).toBe("READ_MODEL_NOT_READY");
    expect(allowsLegacyAnalytics("9108")).toBe(false);
  });

  test("G-04: ведущие нули не превращаются в 7745 и не разрешают legacy", () => {
    for (const value of ["07745", "08145", "77451", "774"]) {
      expect(isolationDecision(value), value).toBe("READ_MODEL_NOT_READY");
      expect(allowsLegacyAnalytics(value), value).toBe(false);
    }
  });

  test("G-05: черновик ввода не влияет на доступ — решение зависит только от подтверждённого магазина", () => {
    const controller = createShopSelectorController({ selectedShopNo: "7745", lookup: async () => reply("FOUND", "9108") });
    controller.setInput("9108");                                    // черновик изменён, Lookup не запускался
    const state = controller.getState();
    expect(state.inputShopNo).toBe("9108");
    expect(state.selectedShopNo).toBe("7745");
    expect(isolationDecision(state.selectedShopNo)).toBe("ALLOW_LEGACY_7745");   // черновик не даёт доступа
    expect(isolationDecision(state.inputShopNo)).toBe("READ_MODEL_NOT_READY");   // но и не является активным магазином
  });

  test("G-06: неуспешный Lookup нового магазина сохраняет прежний режим 7745", async () => {
    for (const outcome of ["NOT_FOUND", "UNAVAILABLE", "ERROR", "INVALID"] as const) {
      const controller = createShopSelectorController({ selectedShopNo: "7745", lookup: async () => reply(outcome, "9108") });
      controller.setInput("9108");
      const state = await controller.check();
      expect(state.selectedShopNo, outcome).toBe("7745");
      expect(isolationDecision(state.selectedShopNo), outcome).toBe("ALLOW_LEGACY_7745");
    }
  });

  test("после успешного подтверждения другого магазина доступ к legacy немедленно блокируется", async () => {
    const controller = createShopSelectorController({ selectedShopNo: "7745", lookup: async () => reply("FOUND", "9108") });
    controller.setInput("9108");
    const state = await controller.check();
    expect(state.selectedShopNo).toBe("9108");
    expect(isolationDecision(state.selectedShopNo)).toBe("READ_MODEL_NOT_READY");
    expect(allowsLegacyAnalytics(state.selectedShopNo)).toBe(false);
  });

  test("повторное подтверждение 7745 восстанавливает доступ (I-13 в части Guard)", async () => {
    const controller = createShopSelectorController({ selectedShopNo: "9108", lookup: async () => reply("FOUND", "7745") });
    controller.setInput("7745");
    const state = await controller.check();
    expect(isolationDecision(state.selectedShopNo)).toBe("ALLOW_LEGACY_7745");
    expect(allowsLegacyAnalytics(state.selectedShopNo)).toBe(true);
  });
});
