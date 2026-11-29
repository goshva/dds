/** Единый центр идентификации магазина: нормализация, сравнение и преобразование для источника. */
export type ShopFieldType = "integer" | "string";
/** Канонический идентификатор магазина — всегда строка (ведущие нули значимы). */
export type ShopNo = string & { readonly __brand: "ShopNo" };

const SHOP_RE = /^\d{3,6}$/;

/** Нормализация: trim, только цифры 3–6 знаков, без потери ведущих нулей. */
export function normalizeShopNo(value: unknown): ShopNo | null {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    const text = String(value);
    return SHOP_RE.test(text) ? (text as ShopNo) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return SHOP_RE.test(trimmed) ? (trimmed as ShopNo) : null;
  }
  return null;
}

/** Преобразование канонического ID к типу поля источника. null — преобразование небезопасно. */
export function toSourceShopNo(shopNo: ShopNo, fieldType: ShopFieldType): number | string | null {
  if (fieldType === "string") return shopNo;
  // integer: ведущий ноль делает представление неоднозначным ("08145" ≠ 8145) — преобразование запрещено.
  if (shopNo.startsWith("0")) return null;
  const value = Number(shopNo);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

/** Сравнение значения из источника с ожидаемым магазином с учётом типа поля. */
export function matchesShopNo(actual: unknown, expected: ShopNo, fieldType: ShopFieldType): boolean {
  if (fieldType === "string") {
    // Строгое строковое сравнение: ведущие нули значимы, неявное преобразование запрещено.
    return typeof actual === "string" && actual.trim() === expected;
  }
  const normalized = normalizeShopNo(actual);
  if (normalized === null) return false;
  const target = toSourceShopNo(expected, "integer");
  if (target === null) return false; // неоднозначный ID не может совпасть ни с чем
  return normalized === String(target);
}
