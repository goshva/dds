import { describe, expect, test } from "bun:test";
import { createShopSelectorController } from "../../src/web/shop-selector-controller";
import type { ShopLookupResult } from "../../src/web/api/shop-lookup";

/** Управляемый Lookup: результат отдаётся вручную — детерминированная проверка гонок. */
function deferred() {
  let resolve!: (value: ShopLookupResult) => void;
  const promise = new Promise<ShopLookupResult>((r) => { resolve = r; });
  return { promise, resolve };
}
const results: Array<[ShopLookupResult["outcome"], ShopLookupResult]> = [];
const make = (outcome: ShopLookupResult["outcome"], shopNo: string, reason?: string): ShopLookupResult => ({ outcome, shopNo, reason });

describe("FE-4.3 C-01…C-04 — начальное состояние, ввод, формат", () => {
  test("C-01/C-14: создание контроллера — NOT_CHECKED, без сетевых запросов", () => {
    let calls = 0;
    const controller = createShopSelectorController({ lookup: async () => { calls++; return make("FOUND", "7745"); } });
    expect(controller.getState()).toEqual({ inputShopNo: "", selectedShopNo: null, lookupStatus: "NOT_CHECKED" });
    expect(controller.generation()).toBe(0);
    expect(calls).toBe(0);
  });

  test("C-02: изменение ввода не вызывает Lookup и сбрасывает статус в NOT_CHECKED", () => {
    let calls = 0;
    const controller = createShopSelectorController({ selectedShopNo: "7745", lookup: async () => { calls++; return make("FOUND", "9108"); } });
    const state = controller.setInput("9108");
    expect(calls).toBe(0);
    expect(state).toEqual({ inputShopNo: "9108", selectedShopNo: "7745", lookupStatus: "NOT_CHECKED" });
  });

  test("C-03: ведущие нули сохраняются как строка", () => {
    const controller = createShopSelectorController({ lookup: async () => make("INVALID", "08145") });
    controller.setInput("08145");
    expect(controller.getState().inputShopNo).toBe("08145");
    expect(typeof controller.getState().inputShopNo).toBe("string");
  });

  test("C-04: некорректный ShopNo → INVALID без обращения к API", async () => {
    for (const raw of ["12", "abc", "", "1234567", "81 45"]) {
      let calls = 0;
      const controller = createShopSelectorController({ initialInput: raw, lookup: async () => { calls++; return make("FOUND", raw); } });
      const state = await controller.check();
      expect(state.lookupStatus, raw).toBe("INVALID");
      expect(calls, raw).toBe(0);
    }
  });
});

describe("FE-4.3 C-05…C-09, C-12 — результаты Lookup", () => {
  test("C-05: успешный Lookup → FOUND и обновление выбранного магазина", async () => {
    const controller = createShopSelectorController({ initialInput: "9108", selectedShopNo: "7745", lookup: async () => make("FOUND", "9108", "OK_REASON") });
    const state = await controller.check();
    expect(state.lookupStatus).toBe("FOUND");
    expect(state.selectedShopNo).toBe("9108");
    expect(state.inputShopNo).toBe("9108");
    expect(state.reason).toBe("OK_REASON");
  });

  test("C-06/C-07/C-08: NOT_FOUND / UNAVAILABLE / ERROR — прежний выбор сохраняется", async () => {
    for (const outcome of ["NOT_FOUND", "UNAVAILABLE", "ERROR"] as const) {
      const controller = createShopSelectorController({ initialInput: "9108", selectedShopNo: "7745", lookup: async () => make(outcome, "9108") });
      const state = await controller.check();
      expect(state.lookupStatus, outcome).toBe(outcome);
      expect(state.selectedShopNo, outcome).toBe("7745");   // неуспех не стирает подтверждённый магазин
    }
  });

  test("C-09: причина сохраняется и доступна интерфейсу; отсутствие причины не создаёт поле", async () => {
    const withReason = createShopSelectorController({ initialInput: "9108", lookup: async () => make("UNAVAILABLE", "9108", "SUPERSET_5XX") });
    expect((await withReason.check()).reason).toBe("SUPERSET_5XX");
    const without = createShopSelectorController({ initialInput: "9108", lookup: async () => make("NOT_FOUND", "9108") });
    expect("reason" in (await without.check())).toBe(false);
  });

  test("C-12: ошибка нового магазина не стирает ранее подтверждённый", async () => {
    const controller = createShopSelectorController({ selectedShopNo: "7745", lookup: async () => make("NOT_FOUND", "8888") });
    controller.setInput("8888");
    const state = await controller.check();
    expect(state.selectedShopNo).toBe("7745");
    expect(state.lookupStatus).toBe("NOT_FOUND");
  });

  test("все семь статусов достижимы через контроллер", async () => {
    const seen = new Set<string>();
    seen.add(createShopSelectorController({}).getState().lookupStatus);                       // NOT_CHECKED
    for (const outcome of ["FOUND", "INVALID", "NOT_FOUND", "UNAVAILABLE", "ERROR"] as const) {
      const controller = createShopSelectorController({ initialInput: "9108", lookup: async () => make(outcome, "9108") });
      seen.add((await controller.check()).lookupStatus);
    }
    const checking = createShopSelectorController({ initialInput: "9108", lookup: async () => make("FOUND", "9108") });
    const pending = checking.check();
    seen.add(checking.getState().lookupStatus);                                               // CHECKING
    await pending;
    expect([...seen].sort()).toEqual(["CHECKING", "ERROR", "FOUND", "INVALID", "NOT_CHECKED", "NOT_FOUND", "UNAVAILABLE"].sort());
  });
});

describe("FE-4.3 C-10, C-11, C-13 — устаревшие ответы и поколения", () => {
  test("C-10: новый Lookup до завершения старого — ответ A не перезаписывает B", async () => {
    const first = deferred();
    const second = deferred();
    const queue = [first.promise, second.promise];
    let index = 0;
    const controller = createShopSelectorController({ lookup: async () => queue[index++]! });

    controller.setInput("9108");
    const runA = controller.check();                 // поколение для 9108
    controller.setInput("8145");
    const runB = controller.check();                 // новое поколение для 8145
    second.resolve(make("FOUND", "8145"));           // B завершается первым
    await runB;
    first.resolve(make("FOUND", "9108"));            // A приходит позже
    await runA;

    const state = controller.getState();
    expect(state.inputShopNo).toBe("8145");
    expect(state.selectedShopNo).toBe("8145");       // поздний ответ 9108 не подтвердил магазин
    expect(state.lookupStatus).toBe("FOUND");
  });

  test("C-11: изменение ввода во время Lookup инвалидирует ответ", async () => {
    const pendingLookup = deferred();
    const controller = createShopSelectorController({ lookup: async () => pendingLookup.promise });
    controller.setInput("9108");
    const run = controller.check();
    expect(controller.getState().lookupStatus).toBe("CHECKING");
    controller.setInput("8145");                     // пользователь правит черновик
    pendingLookup.resolve(make("FOUND", "9108"));
    const state = await run;
    expect(state.inputShopNo).toBe("8145");
    expect(state.selectedShopNo).toBeNull();         // устаревший ответ не подтверждён
    expect(state.lookupStatus).toBe("NOT_CHECKED");
  });

  test("C-13: актуальное поколение имеет приоритет; повторная проверка обновляет состояние", async () => {
    let outcome: ShopLookupResult = make("NOT_FOUND", "9108");
    const controller = createShopSelectorController({ selectedShopNo: "7745", lookup: async () => outcome });
    controller.setInput("9108");
    expect((await controller.check()).lookupStatus).toBe("NOT_FOUND");
    outcome = make("FOUND", "9108");
    const state = await controller.check();          // повторная проверка того же черновика
    expect(state.lookupStatus).toBe("FOUND");
    expect(state.selectedShopNo).toBe("9108");
    expect(controller.generation()).toBeGreaterThan(1);
  });
});
