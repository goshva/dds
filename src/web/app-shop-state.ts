import { resolveShopSelection, shopHref, writeStoredShopNo, type StorageLike } from "./shop-context";
import { createShopSelectorController, type ShopSelectorController } from "./shop-selector-controller";
import type { ShopSelectorStatus } from "./components/shop-selector";
import type { ShopLookupDeps, ShopLookupResult } from "./api/shop-lookup";

/** Снимок состояния: копия, не дающая менять внутреннее состояние контроллера. */
export interface AppShopStateSnapshot {
  inputShopNo: string;
  selectedShopNo: string | null;
  lookupStatus: ShopSelectorStatus;
  reason?: string;
  urlShopInvalid: boolean;
}

export interface AppShopState {
  getState(): AppShopStateSnapshot;
  setInput(value: string): AppShopStateSnapshot;
  check(): Promise<AppShopStateSnapshot>;
  syncFromHash(hash: string): AppShopStateSnapshot;
}

export interface AppShopStateOptions {
  hash?: string;
  /** Внедряемое получение storage: доступ к window.localStorage может бросить исключение. */
  getStorage?: () => StorageLike | null;
  /** Внедряемый Lookup (детерминированные тесты). */
  lookup?: (shopNo: string, deps?: ShopLookupDeps) => Promise<ShopLookupResult>;
  deps?: ShopLookupDeps;
  /** Внедряемое обновление URL: модуль не обращается к DOM/локации напрямую. */
  applyUrl?: (href: string) => void;
}

const INVALID_CONTEXT = "\u0000invalid";

/** Безопасное получение storage: исключение при доступе не ломает приложение. */
function safeStorage(getStorage?: () => StorageLike | null): StorageLike | null {
  try {
    return getStorage?.() ?? null;
  } catch {
    return null;
  }
}

/** Ключ Shop-контекста: маршрут не участвует — смена страницы не считается сменой магазина. */
function contextKey(hash: string, storage: StorageLike | null): string {
  const resolved = resolveShopSelection(hash, storage);
  if (resolved.urlShopInvalid) return INVALID_CONTEXT;
  const shopNo = resolved.shopNo ?? "";
  return resolved.source === "url" ? `url:${shopNo}` : `fallback:${shopNo}`;
}

/**
 * Единое состояние Shop-контекста: контроллер создаётся один раз на контекст,
 * предварительный номер не считается подтверждённым, Lookup — только по явному вызову.
 */
export function createAppShopState(options: AppShopStateOptions = {}): AppShopState {
  const getStorage = options.getStorage;
  let currentHash = options.hash ?? "";
  let storage = safeStorage(getStorage);

  const buildController = (key: string): ShopSelectorController => createShopSelectorController({
    initialInput: key === INVALID_CONTEXT ? "" : key.replace(/^(url|fallback):/, ""),   // ключ — идентичность контекста, не значение ShopNo
    selectedShopNo: null,
    lookup: options.lookup,
    deps: options.deps,
  });

  let context = contextKey(currentHash, storage);
  let urlShopInvalid = context === INVALID_CONTEXT;
  let controller = buildController(context);

  const snapshot = (): AppShopStateSnapshot => {
    const state = controller.getState();
    return {
      inputShopNo: state.inputShopNo,
      selectedShopNo: state.selectedShopNo,
      lookupStatus: state.lookupStatus,
      urlShopInvalid,
      ...(state.reason === undefined ? {} : { reason: state.reason }),
    };
  };

  const setInput = (value: string): AppShopStateSnapshot => {
    controller.setInput(value);
    urlShopInvalid = false; // ручное исправление снимает блокировку невалидного URL
    return snapshot();
  };

  const check = async (): Promise<AppShopStateSnapshot> => {
    const instance = controller;                       // фиксируем экземпляр контекста
    const pending = instance.check();
    const generation = instance.generation();          // поколение после синхронного старта
    await pending;
    // Устаревший ответ (другой контроллер или новое поколение) не имеет побочных эффектов.
    if (instance !== controller || generation !== instance.generation()) return snapshot();
    const state = instance.getState();
    if (state.lookupStatus === "FOUND" && state.selectedShopNo !== null) {
      writeStoredShopNo(storage, state.selectedShopNo);
      const nextHash = shopHref(currentHash, state.selectedShopNo);
      context = contextKey(nextHash, storage);   // синхронизация ДО внешнего hashchange
      currentHash = nextHash;                 // только подтверждённый номер
      options.applyUrl?.(nextHash);  // маршрут и query сохраняются
      urlShopInvalid = false;
    }
    return snapshot();
  };

  const syncFromHash = (hash: string): AppShopStateSnapshot => {
    storage = safeStorage(getStorage);
    const next = contextKey(hash, storage);
    currentHash = hash;
    if (next === context) return snapshot();          // тот же Shop-контекст — контроллер сохраняется
    context = next;                                   // смена магазина: прежнее подтверждение инвалидируется
    urlShopInvalid = next === INVALID_CONTEXT;
    controller = buildController(next);
    return snapshot();
  };

  return { getState: snapshot, setInput, check, syncFromHash };
}
