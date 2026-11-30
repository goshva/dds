/** FINAL-3.3.2.1-HARDENING + FE-4.4.4: делегирование кликов, ввода и действий селектора. */
import { SHOP_CHECK_ACTION, SHOP_INPUT_ID } from "./components/shop-selector";

/** Действия, поддерживаемые страницами приложения. */
export type ClickAction = "apply-range" | "reset-range" | "page-prev" | "page-next";

const ACTION_BY_ID: Record<string, ClickAction> = {
  "ds-apply": "apply-range",
  "ds-reset": "reset-range",
  "ds-page-prev": "page-prev",
  "ds-page-next": "page-next",
};

const ACTION_SELECTOR = "#ds-apply, #ds-reset, #ds-page-prev, #ds-page-next";
const SHOP_CHECK_SELECTOR = `[data-action="${SHOP_CHECK_ACTION}"]`;
const MENU_SELECTOR = "[data-ds-menu]";

/** Чистое сопоставление id → действие: используется делегированием и покрывается тестами. */
export function clickActionFor(id: string | null | undefined): ClickAction | null {
  if (!id) return null;
  return ACTION_BY_ID[id] ?? null;
}

/**
 * Делегирование клика: `event.target` может быть вложенным `span`/`svg`, поэтому ищем ближайший
 * элемент действия через `closest` и убеждаемся, что он находится внутри приложения.
 */
export function resolveClickAction(target: EventTarget | null, container: Element | null): ClickAction | null {
  if (!(target instanceof Element)) return null;
  const element = target.closest(ACTION_SELECTOR);
  if (!element) return null;
  if (container && !container.contains(element)) return null;
  return clickActionFor(element.id);
}

/** FE-4.4.4: клик по кнопке «Проверить и выбрать» — только явное действие, без авто-Lookup. */
export function resolveShopCheck(target: EventTarget | null, container: Element | null): boolean {
  if (!(target instanceof Element)) return false;
  const element = target.closest(SHOP_CHECK_SELECTOR);
  if (!element) return false;
  return !container || container.contains(element);
}

/** FE-4.4.4: клик по кнопке меню Sidebar (Topbar перерисовывается, поэтому делегирование). */
export function isMenuTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(MENU_SELECTOR) !== null;
}

/** FE-4.4.4: значение поля ShopNo из события ввода; `null` — событие не относится к селектору. */
export function shopInputValue(target: EventTarget | null): string | null {
  const element = target as { id?: unknown; value?: unknown } | null;
  if (!element || element.id !== SHOP_INPUT_ID) return null;
  return typeof element.value === "string" ? element.value : "";
}
