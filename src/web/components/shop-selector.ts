import { escapeHtml, trusted, type TrustedHtml } from "../lib/format";

/** Состояния Shop Selector. FOUND означает только успешный Lookup, не готовность аналитики. */
export type ShopSelectorStatus = "NOT_CHECKED" | "CHECKING" | "FOUND" | "INVALID" | "NOT_FOUND" | "UNAVAILABLE" | "ERROR";

export interface ShopSelectorProps {
  /** Черновик ввода пользователя (не активный выбор). */
  inputShopNo: string;
  /** Последний подтверждённый Lookup'ом магазин. */
  selectedShopNo: string | null;
  lookupStatus: ShopSelectorStatus;
  /** Безопасный пользовательский текст причины (технические детали не выводятся). */
  reason?: string;
}

export const SHOP_STATUS_TEXT: Record<ShopSelectorStatus, string> = {
  NOT_CHECKED: "Магазин ещё не проверен",
  CHECKING: "Проверяем магазин…",
  FOUND: "Магазин найден",
  INVALID: "Некорректный номер магазина",
  NOT_FOUND: "Магазин не найден в источнике",
  UNAVAILABLE: "Источник временно недоступен",
  ERROR: "Не удалось проверить магазин",
};

export const SHOP_INPUT_ID = "ds-shop-input";
export const SHOP_CHECK_ACTION = "shop-check";

/** Чистый renderer: без состояния, сети, URL, localStorage и Lookup. Все динамические значения экранируются. */
export function shopSelector(props: ShopSelectorProps): TrustedHtml {
  const checking = props.lookupStatus === "CHECKING";
  const invalid = props.lookupStatus === "INVALID" || props.lookupStatus === "ERROR";
  const statusText = SHOP_STATUS_TEXT[props.lookupStatus] ?? SHOP_STATUS_TEXT.ERROR;
  const reason = typeof props.reason === "string" && props.reason !== ""
    ? `<p class="ds-shop-reason">${escapeHtml(props.reason)}</p>`
    : "";
  const selected = props.selectedShopNo !== null && props.selectedShopNo !== ""
    ? `<p class="ds-shop-selected">Подтверждённый магазин: <strong>${escapeHtml(props.selectedShopNo)}</strong></p>`
    : "";
  return trusted(`<section class="ds-shop-selector" aria-label="Выбор магазина">
  <label class="ds-shop-label" for="${SHOP_INPUT_ID}">Магазин</label>
  <div class="ds-shop-row">
    <input class="ds-shop-input" id="${SHOP_INPUT_ID}" name="shopNo" type="text" inputmode="numeric" maxlength="6" pattern="[0-9]{3,6}" autocomplete="off" value="${escapeHtml(props.inputShopNo)}" aria-invalid="${invalid ? "true" : "false"}"${checking ? ' aria-busy="true"' : ""} />
    <button class="ds-shop-button" type="button" data-action="${SHOP_CHECK_ACTION}"${checking ? " disabled" : ""} aria-label="Проверить и выбрать магазин">Проверить и выбрать</button>
  </div>
  <p class="ds-shop-status" role="status" aria-live="polite" data-status="${props.lookupStatus}" aria-busy="${checking ? "true" : "false"}">${escapeHtml(statusText)}</p>
  ${reason}
  ${selected}
</section>`);
}
