import { escapeHtml, trusted, type TrustedHtml } from "../lib/format";
import { shopSelector, type ShopSelectorStatus } from "../components/shop-selector";

/** Вход блокирующих экранов: только snapshot состояния, без DOM/API/storage. */
export interface ShopAccessPageInput {
  inputShopNo: string;
  selectedShopNo: string | null;
  lookupStatus: ShopSelectorStatus;
  reason?: string;
  urlShopInvalid: boolean;
}

/** Предупреждение о невалидном/продублированном shop в URL: это не результат Lookup. */
function urlWarning(input: ShopAccessPageInput): string {
  if (!input.urlShopInvalid) return "";
  return `<p class="ds-shop-access-warning" role="alert">Параметр магазина в адресе некорректен или указан несколько раз. Проверьте номер и выполните проверку вручную</p>`;
}

/** Единая композиция селектора: дублирование HTML селектора не создаётся. */
function selector(input: ShopAccessPageInput): TrustedHtml {
  return shopSelector({
    inputShopNo: input.inputShopNo,
    selectedShopNo: input.selectedShopNo,
    lookupStatus: input.lookupStatus,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  });
}

/** selectedShopNo === null: магазин ещё не подтверждён, аналитика заблокирована. */
export function shopSelectionRequiredPage(input: ShopAccessPageInput): TrustedHtml {
  return trusted(`<section class="ds-shop-access" data-state="SHOP_SELECTION_REQUIRED">
  <h1 class="ds-shop-access-title">Магазин не подтверждён</h1>
  <p class="ds-shop-access-text">Для просмотра аналитики необходимо проверить и подтвердить номер магазина</p>
  ${urlWarning(input)}
  ${selector(input)}
</section>`);
}

/** Подтверждён магазин ≠ 7745: магазин существует, но read-model не подключена. */
export function readModelNotReadyPage(input: ShopAccessPageInput): TrustedHtml {
  const confirmed = input.selectedShopNo ?? "";
  return trusted(`<section class="ds-shop-access" data-state="READ_MODEL_NOT_READY">
  <h1 class="ds-shop-access-title">READ_MODEL_NOT_READY</h1>
  <p class="ds-shop-access-text">Магазин найден и подтверждён, но его аналитическая модель пока не подключена</p>
  <p class="ds-shop-access-confirmed">Подтверждённый магазин: <strong>${escapeHtml(confirmed)}</strong></p>
  ${urlWarning(input)}
  ${selector(input)}
</section>`);
}
