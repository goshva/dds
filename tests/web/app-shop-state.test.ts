import { describe, expect, test } from "bun:test";
import { createAppShopState } from "../../src/web/app-shop-state";
import type { StorageLike } from "../../src/web/shop-context";
import type { ShopLookupResult } from "../../src/web/api/shop-lookup";

function memoryStorage(initial: Record<string, string> = {}, mode: "ok" | "read-throws" | "write-throws" = "ok") {
  const data = { ...initial };
  const calls = { get: 0, set: 0 };
  const storage: StorageLike = {
    getItem(key) { calls.get++; if (mode === "read-throws") throw new Error("SECURITY_ERR"); return data[key] ?? null; },
    setItem(key, value) { calls.set++; if (mode === "write-throws") throw new Error("QUOTA"); data[key] = value; },
  };
  return { storage, data, calls };
}
const reply = (outcome: ShopLookupResult["outcome"], shopNo: string, reason?: string): ShopLookupResult => ({ outcome, shopNo, reason });
const urls: string[] = [];
const applyUrl = (href: string): void => { urls.push(href); };

describe("FE-4.4.2 S-01…S-08 — первичная инициализация", () => {
  test("S-01/S-02: URL shop=7745 и shop=9108 → input заполнен, selected null, NOT_CHECKED", () => {
    for (const [hash, expected] of [["#overview?shop=7745", "7745"], ["#overview?shop=9108", "9108"]] as Array<[string, string]>) {
      const state = createAppShopState({ hash });
      expect(state.getState()).toEqual({ inputShopNo: expected, selectedShopNo: null, lookupStatus: "NOT_CHECKED", urlShopInvalid: false });
    }
  });

  test("S-03: shop отсутствует в URL → storage даёт предварительный номер", () => {
    const { storage } = memoryStorage({ "dss.selectedShopNo": "9108" });
    const state = createAppShopState({ hash: "#overview", getStorage: () => storage });
    expect(state.getState().inputShopNo).toBe("9108");
    expect(state.getState().selectedShopNo).toBeNull();
  });

  test("S-04: приоритет URL над storage", () => {
    const { storage } = memoryStorage({ "dss.selectedShopNo": "9108" });
    const state = createAppShopState({ hash: "#overview?shop=8145", getStorage: () => storage });
    expect(state.getState().inputShopNo).toBe("8145");
    expect(state.getState().selectedShopNo).toBeNull();
  });

  test("S-05: нет URL и storage → 7745, но не подтверждён", () => {
    const state = createAppShopState({ hash: "#overview", getStorage: () => memoryStorage().storage });
    expect(state.getState().inputShopNo).toBe("7745");
    expect(state.getState().selectedShopNo).toBeNull();
    expect(state.getState().lookupStatus).toBe("NOT_CHECKED");
  });

  test("S-06/S-07: дублированный и невалидный shop → пустой input, urlShopInvalid, без fallback", () => {
    for (const hash of ["#overview?shop=9108&shop=8145", "#overview?shop=12", "#overview?shop=abc"]) {
      const { storage } = memoryStorage({ "dss.selectedShopNo": "8145" });
      const state = createAppShopState({ hash, getStorage: () => storage });
      expect(state.getState().inputShopNo, hash).toBe("");
      expect(state.getState().urlShopInvalid, hash).toBe(true);
      expect(state.getState().selectedShopNo, hash).toBeNull();
    }
  });

  test("S-08: создание состояния не вызывает Lookup и не пишет storage/URL", () => {
    let calls = 0;
    const { storage, calls: storageCalls } = memoryStorage({ "dss.selectedShopNo": "9108" });
    createAppShopState({ hash: "#overview?shop=7745", getStorage: () => storage, lookup: async () => { calls++; return reply("FOUND", "7745"); }, applyUrl });
    expect(calls).toBe(0);
    expect(storageCalls.set).toBe(0);
    expect(urls.length).toBe(0);
  });
});

describe("FE-4.4.2 S-09…S-15 — setInput, Lookup, storage", () => {
  test("S-09/S-10: setInput не вызывает Lookup, сохраняет подтверждённый магазин и сбрасывает статус", async () => {
    let calls = 0;
    const state = createAppShopState({ hash: "#overview?shop=7745", lookup: async () => { calls++; return reply("FOUND", "7745"); } });
    expect(await (async () => { const s = await state.check(); return s; })()).toMatchObject({ selectedShopNo: "7745", lookupStatus: "FOUND" });
    const after = state.setInput("9108");
    expect(calls).toBe(1);                                   // +1 только от check()
    expect(after).toMatchObject({ inputShopNo: "9108", selectedShopNo: "7745", lookupStatus: "NOT_CHECKED" });
  });

  test("S-11/S-23: FOUND → storage и URL обновлены, маршрут и query сохранены", async () => {
    const { storage, data } = memoryStorage();
    const seen: string[] = [];
    const state = createAppShopState({ hash: "#forecast/shadow/3?x=1", getStorage: () => storage, lookup: async () => reply("FOUND", "9108"), applyUrl: (href) => seen.push(href) });
    state.setInput("9108");
    const snapshot = await state.check();
    expect(snapshot.selectedShopNo).toBe("9108");
    expect(data["dss.selectedShopNo"]).toBe("9108");
    expect(seen).toEqual(["#forecast/shadow/3?x=1&shop=9108"]);
    expect(seen[0]).toContain("x=1");
  });

  test("S-12/S-13: NOT_FOUND / INVALID / UNAVAILABLE / ERROR → storage и URL не изменены", async () => {
    for (const outcome of ["NOT_FOUND", "INVALID", "UNAVAILABLE", "ERROR"] as const) {
      const { storage, data, calls } = memoryStorage();
      const seen: string[] = [];
      const state = createAppShopState({ hash: "#overview?shop=7745", getStorage: () => storage, lookup: async () => reply(outcome, "9108"), applyUrl: (href) => seen.push(href) });
      state.setInput("9108");
      const snapshot = await state.check();
      expect(snapshot.lookupStatus, outcome).toBe(outcome);
      expect(data["dss.selectedShopNo"], outcome).toBeUndefined();
      expect(calls.set, outcome).toBe(0);
      expect(seen.length, outcome).toBe(0);
    }
  });

  test("S-14: исключение при чтении storage не ломает состояние", () => {
    const { storage } = memoryStorage({}, "read-throws");
    let state!: ReturnType<typeof createAppShopState>;
    expect(() => { state = createAppShopState({ hash: "#overview?shop=9108", getStorage: () => storage }); }).not.toThrow();
    expect(state.getState().inputShopNo).toBe("9108");
  });

  test("S-15: исключение при записи storage — выбор остаётся подтверждённым в памяти", async () => {
    const { storage } = memoryStorage({}, "write-throws");
    const state = createAppShopState({ hash: "#overview", getStorage: () => storage, lookup: async () => reply("FOUND", "9108") });
    state.setInput("9108");
    const snapshot = await state.check();
    expect(snapshot.selectedShopNo).toBe("9108");
    expect(snapshot.lookupStatus).toBe("FOUND");
  });
});

describe("FE-4.4.2 S-16…S-25 — смена контекста и устаревшие ответы", () => {
  test("S-16/S-22: тот же Shop-контекст — контроллер и подтверждение сохраняются (идемпотентно)", async () => {
    const state = createAppShopState({ hash: "#overview?shop=7745", lookup: async () => reply("FOUND", "7745") });
    const confirmed = await state.check();
    expect(confirmed.selectedShopNo).toBe("7745");
    expect(state.syncFromHash("#history/90?shop=7745")).toMatchObject({ selectedShopNo: "7745", inputShopNo: "7745" });
    expect(state.syncFromHash("#history/90?shop=7745")).toMatchObject({ selectedShopNo: "7745" });
  });

  test("S-17: смена ShopNo в URL сбрасывает прежнее подтверждение", async () => {
    const state = createAppShopState({ hash: "#overview?shop=7745", lookup: async () => reply("FOUND", "7745") });
    await state.check();
    const next = state.syncFromHash("#overview?shop=9108");
    expect(next).toMatchObject({ inputShopNo: "9108", selectedShopNo: null, lookupStatus: "NOT_CHECKED", urlShopInvalid: false });
  });

  test("S-18: Shop-параметр исчез → новый неподтверждённый контекст", async () => {
    const state = createAppShopState({ hash: "#overview?shop=7745", lookup: async () => reply("FOUND", "7745") });
    await state.check();
    const next = state.syncFromHash("#history");
    expect(next.selectedShopNo).toBeNull();
    expect(next.lookupStatus).toBe("NOT_CHECKED");
  });

  test("S-19: невалидный новый URL инвалидирует прежнее подтверждение", async () => {
    const state = createAppShopState({ hash: "#overview?shop=7745", lookup: async () => reply("FOUND", "7745") });
    await state.check();
    const next = state.syncFromHash("#overview?shop=9108&shop=8145");
    expect(next).toMatchObject({ inputShopNo: "", selectedShopNo: null, urlShopInvalid: true });
  });

  test("S-20: устаревший Lookup после setInput не пишет URL/storage", async () => {
    let release!: (value: ShopLookupResult) => void;
    const pending = new Promise<ShopLookupResult>((r) => { release = r; });
    const { storage, data, calls } = memoryStorage();
    const seen: string[] = [];
    const state = createAppShopState({ hash: "#overview", getStorage: () => storage, lookup: async () => pending, applyUrl: (href) => seen.push(href) });
    state.setInput("9108");
    const run = state.check();
    state.setInput("8145");                                  // черновик изменён — ответ устарел
    release(reply("FOUND", "9108"));
    const snapshot = await run;
    expect(snapshot.selectedShopNo).toBeNull();
    expect(snapshot.inputShopNo).toBe("8145");
    expect(data["dss.selectedShopNo"]).toBeUndefined();
    expect(calls.set).toBe(0);
    expect(seen.length).toBe(0);
  });

  test("S-21: устаревший Lookup после syncFromHash не меняет новый контекст", async () => {
    let release!: (value: ShopLookupResult) => void;
    const pending = new Promise<ShopLookupResult>((r) => { release = r; });
    const { storage, data } = memoryStorage();
    const seen: string[] = [];
    const state = createAppShopState({ hash: "#overview?shop=7745", getStorage: () => storage, lookup: async () => pending, applyUrl: (href) => seen.push(href) });
    const run = state.check();                                // контроллер A
    state.syncFromHash("#overview?shop=9108");                // создан контроллер B
    release(reply("FOUND", "7745"));                          // поздний ответ A
    await run;
    const snapshot = state.getState();
    expect(snapshot.inputShopNo).toBe("9108");
    expect(snapshot.selectedShopNo).toBeNull();
    expect(data["dss.selectedShopNo"]).toBeUndefined();
    expect(seen.length).toBe(0);
  });

  test("S-24/S-25: ведущие нули сохраняются; побочные эффекты только у актуального поколения", async () => {
    const { storage, data } = memoryStorage();
    const state = createAppShopState({ hash: "#overview", getStorage: () => storage, lookup: async (shopNo) => reply("FOUND", shopNo) });
    state.setInput("08145");
    const snapshot = await state.check();
    expect(snapshot.selectedShopNo).toBe("08145");
    expect(typeof snapshot.selectedShopNo).toBe("string");
    expect(data["dss.selectedShopNo"]).toBe("08145");

    const second = createAppShopState({ hash: "#overview", lookup: async () => reply("FOUND", "8145") });
    second.setInput("08145");
    await second.check();
    second.setInput("8145");
    await second.check();
    expect(second.getState().selectedShopNo).toBe("8145");
  });
});


describe("FE-4.4.2 S-26/S-27 — подтверждение из fallback и из невалидного контекста", () => {
  test("S-26: FOUND из fallback-контекста, затем URL с тем же shop не сбрасывает подтверждение", async () => {
    const { storage, data } = memoryStorage();
    const seen: string[] = [];
    const state = createAppShopState({ hash: "#overview", getStorage: () => storage, lookup: async () => reply("FOUND", "9108"), applyUrl: (href) => seen.push(href) });
    state.setInput("9108");
    const confirmed = await state.check();
    expect(confirmed).toMatchObject({ selectedShopNo: "9108", lookupStatus: "FOUND", urlShopInvalid: false });
    expect(data["dss.selectedShopNo"]).toBe("9108");
    expect(seen).toEqual(["#overview?shop=9108"]);
    const afterSync = state.syncFromHash("#overview?shop=9108");   // внутренний контекст уже url:9108
    expect(afterSync).toMatchObject({ selectedShopNo: "9108", lookupStatus: "FOUND", inputShopNo: "9108" });
  });

  test("S-27: FOUND из невалидного URL — URL исправлен, urlShopInvalid снят, повторный sync безопасен", async () => {
    const { storage, data } = memoryStorage();
    const seen: string[] = [];
    const state = createAppShopState({ hash: "#overview?shop=12", getStorage: () => storage, lookup: async () => reply("FOUND", "8145"), applyUrl: (href) => seen.push(href) });
    expect(state.getState().urlShopInvalid).toBe(true);
    state.setInput("8145");                                        // ручное исправление снимает блокировку
    expect(state.getState().urlShopInvalid).toBe(false);
    const confirmed = await state.check();
    expect(confirmed).toMatchObject({ selectedShopNo: "8145", lookupStatus: "FOUND", urlShopInvalid: false });
    expect(data["dss.selectedShopNo"]).toBe("8145");
    expect(seen).toEqual(["#overview?shop=8145"]);
    expect(state.syncFromHash("#overview?shop=8145")).toMatchObject({ selectedShopNo: "8145", lookupStatus: "FOUND" });
  });

  test("S-18: удаление Shop-параметра создаёт новый неподтверждённый контекст", async () => {
    const state = createAppShopState({ hash: "#overview?shop=7745", lookup: async () => reply("FOUND", "7745") });
    expect((await state.check()).selectedShopNo).toBe("7745");
    const next = state.syncFromHash("#history");
    expect(next).toMatchObject({ selectedShopNo: null, lookupStatus: "NOT_CHECKED" });
  });
});