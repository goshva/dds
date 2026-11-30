import { describe, expect, test } from "bun:test";
import { forecastHref, normalizeForecastParams, parseHash } from "../../src/web/routing";
import { readShopFromHash, withShopParam } from "../../src/web/shop-context";

describe("FE-4.1 R-01 — query отделён от path", () => {
  test("segmentCount считается только по path", () => {
    const cases: Array<[string, number]> = [
      ["#overview?shop=9108", 1],
      ["#history/all?shop=9108", 2],
      ["#history/90?shop=9108", 2],
      ["#history/custom/2026-10-01/2026-11-20?shop=9108", 4],
      ["#forecast/replay/1?shop=9108", 3],
      ["#forecast/replay/1/extra?shop=9108", 4],
    ];
    for (const [hash, expected] of cases) expect(parseHash(hash).segmentCount, hash).toBe(expected);
  });

  test("query не попадает в range/from/to и не ломает старые маршруты", () => {
    const withShop = parseHash("#history/custom/2026-10-01/2026-11-20?shop=9108");
    expect(withShop).toMatchObject({ page: "history", from: "2026-10-01", to: "2026-11-20" });
    const plain = parseHash("#history/custom/2026-10-01/2026-11-20");
    expect(plain).toMatchObject({ page: "history", from: "2026-10-01", to: "2026-11-20" });
    expect(plain.segmentCount).toBe(4);
    expect(parseHash("#overview").page).toBe("overview");
    expect(parseHash("overview").page).toBe("overview");                 // без '#'
    expect(parseHash("#history/90?shop=9108").range).toBe("90");         // shop не съедает range
    expect(parseHash("#history/90?shop=9108").to).toBe("");
  });
});

describe("FE-4.1 R-02 — строгость Forecast (ровно 3 path-сегмента)", () => {
  test("корректные маршруты, в т.ч. с query", () => {
    for (const hash of ["#forecast/replay/1", "#forecast/replay/1?shop=9108", "#forecast/shadow/3?shop=9108&source=test", "#forecast/shadow/3"]) {
      const normalized = normalizeForecastParams(parseHash(hash));
      expect(normalized.valid, hash).toBe(true);
      expect(normalized.mode, hash).not.toBeNull();
      expect(normalized.horizon, hash).not.toBeNull();
    }
  });

  test("некорректные маршруты остаются невалидными", () => {
    for (const hash of ["#forecast/replay/1/extra", "#forecast/replay/1/extra?shop=9108", "#forecast/replay/1/", "#forecast//1?shop=9108", "#forecast/replay/4", "#forecast/bogus/1"]) {
      const normalized = normalizeForecastParams(parseHash(hash));
      expect(normalized.valid, hash).toBe(false);
      expect(normalized.mode, hash).toBeNull();
      expect(normalized.horizon, hash).toBeNull();
    }
  });

  test("query не считается сегментом: forecast с shop проходит строгую проверку", () => {
    expect(parseHash("#forecast/replay/1?shop=9108").segmentCount).toBe(3);
    expect(normalizeForecastParams(parseHash("#forecast/replay/1?shop=9108")).valid).toBe(true);
  });
});

describe("FE-4.1 R-03 — ShopNo как строка, без fallback", () => {
  test("9108 и 08145 сохраняются строкой", () => {
    expect(readShopFromHash("#overview?shop=9108")).toEqual({ shopNo: "9108", invalid: false });
    expect(readShopFromHash("#overview?shop=08145")).toEqual({ shopNo: "08145", invalid: false });
    expect(typeof readShopFromHash("#overview?shop=08145").shopNo).toBe("string");
  });

  test("дубль и некорректные значения → invalid, без подмены на 7745", () => {
    for (const hash of ["#overview?shop=9108&shop=8145", "#overview?shop=abc", "#overview?shop=", "#overview?shop=12"]) {
      const parsed = readShopFromHash(hash);
      expect(parsed.invalid, hash).toBe(true);
      expect(parsed.shopNo, hash).toBeNull();
    }
  });

  test("повреждённый percent-encoding не вызывает исключения", () => {
    for (const hash of ["#overview?shop=%ZZ", "#overview?shop=%E0%A4%A"]) {
      expect(() => parseHash(hash), hash).not.toThrow();
      expect(readShopFromHash(hash).shopNo, hash).toBeNull();
    }
  });
});

describe("FE-4.1 R-04 — построители URL", () => {
  test("forecastHref без shopNo сохраняет прежний результат", () => {
    expect(forecastHref("replay", 1)).toBe("#forecast/replay/1");
    expect(forecastHref("shadow", 3)).toBe("#forecast/shadow/3");
    expect(forecastHref("bogus" as never, 1)).toBeNull();
    expect(forecastHref("replay", 4 as never)).toBeNull();
  });

  test("forecastHref с shopNo добавляет query и сохраняет ведущие нули", () => {
    expect(forecastHref("replay", 1, "7745")).toBe("#forecast/replay/1?shop=7745");
    expect(forecastHref("shadow", 3, "9108")).toBe("#forecast/shadow/3?shop=9108");
    expect(forecastHref("replay", 1, "08145")).toBe("#forecast/replay/1?shop=08145");
  });

  test("результат forecastHref разбирается обратно тем же маршрутом", () => {
    const href = forecastHref("shadow", 3, "9108")!;
    expect(normalizeForecastParams(parseHash(href)).valid).toBe(true);
    expect(readShopFromHash(href)).toEqual({ shopNo: "9108", invalid: false });
  });

  test("withShopParam: замена, сохранение остальных параметров, удаление shop", () => {
    expect(withShopParam("#history/90?shop=7745", "9108")).toBe("#history/90?shop=9108");
    expect(withShopParam("#forecast/shadow/3?shop=7745&mode=shadow", "9108")).toBe("#forecast/shadow/3?mode=shadow&shop=9108");
    expect(withShopParam("#history/90?shop=9108", null)).toBe("#history/90");
    expect(withShopParam("#history/90", "08145")).toBe("#history/90?shop=08145");
    const leadingZeros = withShopParam("#history/all", "08145");
    expect(leadingZeros).toBe("#history/all?shop=08145");                      // ведущие нули сохранены
    expect(readShopFromHash(leadingZeros)).toEqual({ shopNo: "08145", invalid: false });
    expect(readShopFromHash(leadingZeros).shopNo).not.toBe("8145");            // не нормализуется в 8145
  });
});

describe("FE-4.1 R-05 — обратная совместимость", () => {
  test("старые hash без query не изменились", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["#overview", { page: "overview", range: "all", from: "", to: "", isForecast: false, segmentCount: 1 }],
      ["#history/all", { page: "history", range: "all", from: "", to: "", isForecast: false, segmentCount: 2 }],
      ["#history/90", { page: "history", range: "90", from: "", to: "", isForecast: false, segmentCount: 2 }],
      ["#history/custom/2026-10-01/2026-11-20", { page: "history", range: "custom", from: "2026-10-01", to: "2026-11-20", isForecast: false, segmentCount: 4 }],
      ["#forecast/replay/1", { page: "forecast", range: "replay", from: "1", to: "", isForecast: true, segmentCount: 3 }],
      ["#forecast-quality/shadow/1", { page: "forecast-quality", isForecast: true, segmentCount: 3 }],
      ["#forecast-diagnostics/replay/3", { page: "forecast-diagnostics", isForecast: true, segmentCount: 3 }],
    ];
    for (const [hash, expected] of cases) expect(parseHash(hash), hash).toMatchObject(expected);
  });

  test("round-trip всех пар mode/horizon без shopNo (как в существующем тесте)", () => {
    for (const mode of ["replay", "shadow"] as const) {
      for (const horizon of [1, 3] as const) {
        const href = forecastHref(mode, horizon)!;
        expect(normalizeForecastParams(parseHash(href)).valid).toBe(true);
        expect(href).toBe(`#forecast/${mode}/${horizon}`);
      }
    }
  });
});
