/** Shop Context: ShopNo как строка, hash-query, storage, приоритет URL → storage → 7745. Без обращения к backend. */
export type ShopNo = string;
export type ShopSelectionStatus = "NOT_CHECKED" | "FOUND";
export type ShopSelectionSource = "url" | "storage" | "default";

export const DEFAULT_SHOP_NO: ShopNo = "7745";
export const STORAGE_KEY = "dss.selectedShopNo";
const SHOP_NO_RE = /^\d{3,6}$/;

/** Формат 3–6 цифр. Ведущие нули значимы: строка не преобразуется в число. */
export function isValidShopNoFormat(value: unknown): value is ShopNo {
  return typeof value === "string" && SHOP_NO_RE.test(value);
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Безопасное чтение storage: некорректное значение игнорируется, ошибка storage не ломает приложение. */
export function readStoredShopNo(storage?: StorageLike | null): ShopNo | null {
  try {
    const raw = storage?.getItem(STORAGE_KEY) ?? null;
    return isValidShopNoFormat(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** Запись только успешно проверенного ShopNo; ошибка storage подавляется. */
export function writeStoredShopNo(storage: StorageLike | null | undefined, shopNo: ShopNo): void {
  try {
    storage?.setItem(STORAGE_KEY, shopNo);
  } catch {
    /* storage недоступен — выбор остаётся в памяти */
  }
}

/** Декодирование без исключений: повреждённый percent-encoding не ломает разбор hash. */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export interface HashQuery {
  path: string;
  params: Map<string, string[]>;
}

/** Разбор hash: query отделяется от path ДО сегментов; дубли параметров сохраняются для проверки на неоднозначность. */
export function parseHashQuery(hash: string): HashQuery {
  const raw = (hash.startsWith("#") ? hash.slice(1) : hash).trim();
  const mark = raw.indexOf("?");
  const path = mark === -1 ? raw : raw.slice(0, mark);
  const query = mark === -1 ? "" : raw.slice(mark + 1);
  const params = new Map<string, string[]>();
  for (const pair of query.split("&")) {
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    const key = safeDecode(eq === -1 ? pair : pair.slice(0, eq));
    const value = eq === -1 ? "" : safeDecode(pair.slice(eq + 1));
    params.set(key, [...(params.get(key) ?? []), value]);
  }
  return { path, params };
}

/** Значение shop из hash: ровно один параметр и валидный формат. Иначе invalid (без тихого выбора по умолчанию). */
export function readShopFromHash(hash: string): { shopNo: ShopNo | null; invalid: boolean } {
  const values = parseHashQuery(hash).params.get("shop") ?? [];
  if (values.length === 0) return { shopNo: null, invalid: false };
  if (values.length > 1) return { shopNo: null, invalid: true }; // дубль shop — неоднозначно
  return isValidShopNoFormat(values[0]) ? { shopNo: values[0], invalid: false } : { shopNo: null, invalid: true };
}

/** Собрать hash с shop, сохранив path и остальные query-параметры. */
export function withShopParam(hash: string, shopNo: ShopNo | null): string {
  const { path, params } = parseHashQuery(hash);
  const rest: string[] = [];
  for (const [key, values] of params) {
    if (key === "shop") continue;
    for (const value of values) rest.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  if (shopNo !== null) rest.push(`shop=${encodeURIComponent(shopNo)}`);
  return `#${path}${rest.length > 0 ? `?${rest.join("&")}` : ""}`;
}

export interface ShopSelection {
  shopNo: ShopNo | null;
  source: ShopSelectionSource;
  status: ShopSelectionStatus;
  /** Явно заданный в URL shop невалиден или задублирован: fallback на storage/7745 запрещён. */
  urlShopInvalid: boolean;
}

/**
 * Приоритет: URL → storage → 7745. Любое значение (в т.ч. из URL) до Lookup имеет статус NOT_CHECKED:
 * успешный Lookup — единственный путь к FOUND. Некорректный URL не подменяется сохранённым значением.
 */
export function resolveShopSelection(hash: string, storage?: StorageLike | null): ShopSelection {
  const fromUrl = readShopFromHash(hash);
  if (fromUrl.invalid) return { shopNo: null, source: "url", status: "NOT_CHECKED", urlShopInvalid: true };
  if (fromUrl.shopNo !== null) return { shopNo: fromUrl.shopNo, source: "url", status: "NOT_CHECKED", urlShopInvalid: false };
  const stored = readStoredShopNo(storage);
  if (stored !== null) return { shopNo: stored, source: "storage", status: "NOT_CHECKED", urlShopInvalid: false };
  return { shopNo: DEFAULT_SHOP_NO, source: "default", status: "NOT_CHECKED", urlShopInvalid: false };
}

/** Ссылка на новый магазин: текущий маршрут сохраняется полностью. */
export function shopHref(hash: string, shopNo: ShopNo): string {
  return withShopParam(hash, shopNo);
}
