import { describe, expect, test } from "bun:test";
import { DEFAULT_SHOP_NO, isValidShopNoFormat, parseHashQuery, readShopFromHash, readStoredShopNo, resolveShopSelection, withShopParam, writeStoredShopNo, type StorageLike } from "../../src/web/shop-context";

function storage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...initial };
  return { data, getItem: (key) => data[key] ?? null, setItem: (key, value) => { data[key] = value; } };
}
const throwing: StorageLike = { getItem() { throw new Error("SECURITY_ERR"); }, setItem() { throw new Error("SECURITY_ERR"); } };

describe("FE-1 — Shop Context: приоритет, формат, ведущие нули", () => {
  test("F-01: нет shop в URL и storage → 7745 (NOT_CHECKED, source=default)", () => {
    const selection = resolveShopSelection("#overview", storage());
    expect(selection).toEqual({ shopNo: "7745", source: "default", status: "NOT_CHECKED", urlShopInvalid: false });
    expect(selection.shopNo).toBe(DEFAULT_SHOP_NO);
  });

  test("F-02: shop в URL имеет приоритет над storage (и остаётся NOT_CHECKED)", () => {
    const selection = resolveShopSelection("#history/all?shop=9108", storage({ "dss.selectedShopNo": "8145" }));
    expect(selection).toEqual({ shopNo: "9108", source: "url", status: "NOT_CHECKED", urlShopInvalid: false });
  });

  test("F-03: shop отсутствует в URL → восстановление из storage как NOT_CHECKED", () => {
    const selection = resolveShopSelection("#overview", storage({ "dss.selectedShopNo": "9108" }));
    expect(selection).toEqual({ shopNo: "9108", source: "storage", status: "NOT_CHECKED", urlShopInvalid: false });
  });

  test("F-04: явно неверный shop в URL не заменяется ни storage, ни 7745", () => {
    for (const hash of ["#overview?shop=12", "#overview?shop=abc", "#overview?shop=", "#overview?shop=08145x", "#overview?shop=9108&shop=8145"]) {
      const selection = resolveShopSelection(hash, storage({ "dss.selectedShopNo": "8145" }));
      expect(selection.shopNo).toBeNull();
      expect(selection.urlShopInvalid).toBe(true);
      expect(selection.source).toBe("url");
      expect(selection.status).toBe("NOT_CHECKED");
    }
  });

  test("ведущие нули не удаляются и не нормализуются", () => {
    expect(resolveShopSelection("#overview?shop=08145", storage()).shopNo).toBe("08145");
    expect(isValidShopNoFormat("08145")).toBe(true);
    expect(withShopParam("#overview", "08145")).toBe("#overview?shop=08145");
  });

  test("формат: 3–6 цифр; прочее отклоняется (в т.ч. числа, а не строки)", () => {
    for (const value of ["123", "123456", "08145"]) expect(isValidShopNoFormat(value)).toBe(true);
    for (const value of ["12", "1234567", "", "   ", "abc", "81 45", "-8145", "+8145", "8145.0", null, undefined, 8145, true, {}]) expect(isValidShopNoFormat(value)).toBe(false);
  });

  test("невалидное значение storage игнорируется → 7745", () => {
    for (const stored of ["12", "abc", "", "08145x"]) {
      const selection = resolveShopSelection("#overview", storage({ "dss.selectedShopNo": stored }));
      expect(selection.shopNo).toBe("7745");
      expect(selection.source).toBe("default");
    }
  });

  test("F-11: ошибка localStorage не ломает приложение", () => {
    expect(readStoredShopNo(throwing)).toBeNull();
    expect(() => writeStoredShopNo(throwing, "9108")).not.toThrow();
    expect(resolveShopSelection("#overview", throwing).shopNo).toBe("7745");
  });

  test("запись в storage выполняется только явным вызовом (Lookup подтверждает выбор)", () => {
    const store = storage();
    writeStoredShopNo(store, "9108");
    expect(store.data["dss.selectedShopNo"]).toBe("9108");
    expect(resolveShopSelection("#overview", store).shopNo).toBe("9108");
  });
});

describe("FE-1 — Hash: query не смешивается с path, маршрут сохраняется", () => {
  test("F-07/F-08/F-09: сохранение всех сегментов маршрута, custom dates, forecast mode/horizon", () => {
    const cases: Array<[string, string]> = [
      ["#overview", "#overview?shop=8145"],
      ["#history/all", "#history/all?shop=8145"],
      ["#history/90", "#history/90?shop=8145"],
      ["#history/custom/2026-10-01/2026-11-20", "#history/custom/2026-10-01/2026-11-20?shop=8145"],
      ["#forecast/replay/1", "#forecast/replay/1?shop=8145"],
      ["#forecast/shadow/3", "#forecast/shadow/3?shop=8145"],
      ["#forecast-quality/replay/1", "#forecast-quality/replay/1?shop=8145"],
      ["#forecast-diagnostics/shadow/3", "#forecast-diagnostics/shadow/3?shop=8145"],
    ];
    for (const [hash, expected] of cases) expect(withShopParam(hash, "8145")).toBe(expected);
  });

  test("F-10: разбор устанавливает path отдельно от query, segmentCount не включает query", () => {
    const parsed = parseHashQuery("#history/custom/2026-10-01/2026-11-20?shop=8145&range=90");
    expect(parsed.path).toBe("history/custom/2026-10-01/2026-11-20");
    expect(parsed.params.get("shop")).toEqual(["8145"]);
    expect(parsed.params.get("range")).toEqual(["90"]);
    expect(parsed.path.split("/").length).toBe(4); // history/custom/<from>/<to> — query в счёт не входит
  });

  test("смена магазина сохраняет прочие query-параметры и заменяет shop", () => {
    expect(withShopParam("#forecast/shadow/3?shop=7745&mode=shadow", "9108")).toBe("#forecast/shadow/3?mode=shadow&shop=9108");
  });

  test("некорректный query не меняет path", () => {
    expect(parseHashQuery("#history/all?shop").path).toBe("history/all");
    expect(parseHashQuery("#history/all?=x&&shop=9108").path).toBe("history/all");
    expect(withShopParam("#history/all?broken", "9108")).toBe("#history/all?broken=&shop=9108");
    expect(parseHashQuery("overview").path).toBe("overview");
  });

  test("удаление shop из hash не затрагивает path", () => {
    expect(withShopParam("#history/90?shop=9108", null)).toBe("#history/90");
    expect(withShopParam("#history/90", null)).toBe("#history/90");
  });

  test("повреждённый percent-encoding не бросает исключение и не подменяет магазин", () => {
    expect(() => parseHashQuery("#overview?shop=%E0%A4%A")).not.toThrow();
    expect(parseHashQuery("#overview?shop=%E0%A4%A").path).toBe("overview");
    expect(readShopFromHash("#overview?shop=%E0%A4%A")).toEqual({ shopNo: null, invalid: true });
    expect(resolveShopSelection("#overview?shop=%E0%A4%A", storage({ "dss.selectedShopNo": "8145" })).shopNo).toBeNull();
  });

  test("readShopFromHash: дубль shop → invalid, без тихого выбора", () => {
    expect(readShopFromHash("#overview?shop=9108")).toEqual({ shopNo: "9108", invalid: false });
    expect(readShopFromHash("#overview?shop=9108&shop=9108")).toEqual({ shopNo: null, invalid: true });
    expect(readShopFromHash("#overview")).toEqual({ shopNo: null, invalid: false });
  });
});
