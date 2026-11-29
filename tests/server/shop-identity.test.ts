import { describe, expect, test } from "bun:test";
import { matchesShopNo, normalizeShopNo, toSourceShopNo, type ShopNo } from "../../src/server/shops/shop-identity";

const asShopNo = (value: string): ShopNo => value as ShopNo;

describe("STAGE 2.3 / PATCH A — normalizeShopNo", () => {
  test("строковые ID: обычные, trim, ведущие нули", () => {
    expect(normalizeShopNo("8145")).toBe(asShopNo("8145"));
    expect(normalizeShopNo(" 8145 ")).toBe(asShopNo("8145"));
    expect(normalizeShopNo("08145")).toBe(asShopNo("08145"));   // ведущие нули сохраняются
    expect(normalizeShopNo("123")).toBe(asShopNo("123"));
    expect(normalizeShopNo("123456")).toBe(asShopNo("123456"));
  });

  test("числовые ID: только безопасные целые", () => {
    expect(normalizeShopNo(8145)).toBe(asShopNo("8145"));
    expect(normalizeShopNo(123)).toBe(asShopNo("123"));
    expect(normalizeShopNo(Number.MAX_SAFE_INTEGER)).toBeNull(); // 16 знаков — вне политики длины
    expect(normalizeShopNo(81)).toBeNull();                      // короче 3 знаков
    expect(normalizeShopNo(1234567)).toBeNull();                 // длиннее 6 знаков
  });

  test("отклоняемые значения", () => {
    for (const value of ["", "   ", "ABC", "81a45", "-8145", "+8145", "8145.0", "8 145", "٨١٤٥", null, undefined, true, {}, [], NaN]) {
      expect(normalizeShopNo(value)).toBeNull();
    }
    for (const value of [8145.5, -8145, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
      expect(normalizeShopNo(value)).toBeNull();
    }
  });
});

describe("STAGE 2.3 / PATCH A — toSourceShopNo", () => {
  test("string-профиль: ID возвращается без изменений", () => {
    expect(toSourceShopNo(asShopNo("8145"), "string")).toBe("8145");
    expect(toSourceShopNo(asShopNo("08145"), "string")).toBe("08145"); // ведущий ноль значим
  });

  test("integer-профиль: безопасное числовое представление", () => {
    expect(toSourceShopNo(asShopNo("8145"), "integer")).toBe(8145);
    expect(typeof toSourceShopNo(asShopNo("8145"), "integer")).toBe("number");
  });

  test("integer-профиль: ведущий ноль — неоднозначность, возвращается null", () => {
    expect(toSourceShopNo(asShopNo("08145"), "integer")).toBeNull();
    expect(toSourceShopNo(asShopNo("00123"), "integer")).toBeNull();
    expect(toSourceShopNo(asShopNo("08145"), "integer")).not.toBe(8145); // подмена идентичности запрещена
  });
});

describe("STAGE 2.3 / PATCH A — matchesShopNo (integer-поле)", () => {
  test("число и строка с одинаковым каноном совпадают", () => {
    expect(matchesShopNo(8145, asShopNo("8145"), "integer")).toBe(true);
    expect(matchesShopNo("8145", asShopNo("8145"), "integer")).toBe(true);
    expect(matchesShopNo(" 8145 ", asShopNo("8145"), "integer")).toBe(true);
  });

  test("чужие и некорректные значения не совпадают", () => {
    expect(matchesShopNo(9108, asShopNo("8145"), "integer")).toBe(false);
    expect(matchesShopNo("9108", asShopNo("8145"), "integer")).toBe(false);
    expect(matchesShopNo(null, asShopNo("8145"), "integer")).toBe(false);
    expect(matchesShopNo(undefined, asShopNo("8145"), "integer")).toBe(false);
    expect(matchesShopNo(8145.5, asShopNo("8145"), "integer")).toBe(false);
    expect(matchesShopNo(-8145, asShopNo("8145"), "integer")).toBe(false);
    expect(matchesShopNo(Number.NaN, asShopNo("8145"), "integer")).toBe(false);
    expect(matchesShopNo({}, asShopNo("8145"), "integer")).toBe(false);
  });

  test("ведущие нули не создают ложных совпадений", () => {
    expect(matchesShopNo(8145, asShopNo("08145"), "integer")).toBe(false);
    expect(matchesShopNo("08145", asShopNo("08145"), "integer")).toBe(false); // неоднозначный ID не совпадает ни с чем
  });
});

describe("STAGE 2.3 / PATCH A — matchesShopNo (string-поле)", () => {
  test("строгое строковое сравнение", () => {
    expect(matchesShopNo("8145", asShopNo("8145"), "string")).toBe(true);
    expect(matchesShopNo(" 8145 ", asShopNo("8145"), "string")).toBe(true);
    expect(matchesShopNo("08145", asShopNo("08145"), "string")).toBe(true);
  });

  test("ведущие нули значимы, число не приводится к строке неявно", () => {
    expect(matchesShopNo("08145", asShopNo("8145"), "string")).toBe(false);
    expect(matchesShopNo("8145", asShopNo("08145"), "string")).toBe(false);
    expect(matchesShopNo(8145, asShopNo("8145"), "string")).toBe(false); // number не совпадает со string-полем
  });
});
