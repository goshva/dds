import { isValidShopNoFormat } from "./shop-context";
import { lookupShop, type ShopLookupDeps, type ShopLookupOutcome } from "./api/shop-lookup";
import type { ShopSelectorStatus } from "./components/shop-selector";

/** Состояние селектора: черновик ввода и подтверждённый магазин разделены. */
export interface ShopSelectorState {
  inputShopNo: string;
  selectedShopNo: string | null;
  lookupStatus: ShopSelectorStatus;
  reason?: string;
}

export interface ShopSelectorController {
  getState(): ShopSelectorState;
  /** Изменение черновика: сетевых запросов нет, подтверждённый магазин не меняется. */
  setInput(value: string): ShopSelectorState;
  /** Явный запуск Lookup. Устаревшие ответы игнорируются по поколению. */
  check(): Promise<ShopSelectorState>;
  generation(): number;
}

export interface ShopSelectorControllerOptions {
  selectedShopNo?: string | null;
  initialInput?: string;
  /** Внедрение Lookup для детерминированных тестов; по умолчанию — реальный клиент. */
  lookup?: typeof lookupShop;
  deps?: ShopLookupDeps;
}

const STATUS_BY_OUTCOME: Record<ShopLookupOutcome, ShopSelectorStatus> = {
  FOUND: "FOUND",
  INVALID: "INVALID",
  NOT_FOUND: "NOT_FOUND",
  UNAVAILABLE: "UNAVAILABLE",
  ERROR: "ERROR",
};

/** Изолированный контроллер: без DOM, без побочных эффектов при создании, Lookup только по явному вызову. */
export function createShopSelectorController(options: ShopSelectorControllerOptions = {}): ShopSelectorController {
  const lookup = options.lookup ?? lookupShop;
  let state: ShopSelectorState = {
    inputShopNo: options.initialInput ?? options.selectedShopNo ?? "",
    selectedShopNo: options.selectedShopNo ?? null,
    lookupStatus: "NOT_CHECKED",
  };
  let generation = 0;

  const setInput = (value: string): ShopSelectorState => {
    generation += 1; // черновик изменился — прежний запрос становится неактуальным
    state = { inputShopNo: value, selectedShopNo: state.selectedShopNo, lookupStatus: "NOT_CHECKED" };
    return state;
  };

  const check = async (): Promise<ShopSelectorState> => {
    const shopNo = state.inputShopNo;
    const current = ++generation;
    if (!isValidShopNoFormat(shopNo)) {
      state = { ...state, lookupStatus: "INVALID", reason: undefined }; // API не вызывается
      return state;
    }
    const previousSelected = state.selectedShopNo;
    state = { ...state, lookupStatus: "CHECKING", reason: undefined };
    const result = await lookup(shopNo, options.deps);
    if (current !== generation) return state; // устаревший ответ не перезаписывает актуальное состояние
    const status = STATUS_BY_OUTCOME[result.outcome] ?? "ERROR";
    state = {
      inputShopNo: state.inputShopNo,
      selectedShopNo: result.outcome === "FOUND" ? result.shopNo : previousSelected,
      lookupStatus: status,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
    };
    return state;
  };

  return { getState: () => state, setInput, check, generation: () => generation };
}
