/**
 * FE-4.4.3.2: композиция полного каркаса DSS (Sidebar + Topbar + AppShell).
 *
 * Здесь же — единственное место размещения Shop Selector: в обычном режиме
 * селектор живёт в слоте Topbar, у блокирующих страниц — внутри контента.
 * Поэтому один и тот же экран не может содержать два селектора.
 */
import { appShell, sidebar, topbar, type TrustedHtml } from "./components";
import { shopSelector } from "./components/shop-selector";
import { PAGES, type PageKey } from "./routing";
import { readModelNotReadyPage, shopSelectionRequiredPage, type ShopAccessPageInput } from "./pages/shop-access";
import type { AppShopStateSnapshot } from "./app-shop-state";
import type { IsolationDecision } from "./data-isolation";

export type SourceStatus = "OK" | "PARTIAL" | "NOT_AVAILABLE";

export const TOPBAR_TITLE = "DSS · история и аналитика";
/** Метка Topbar, пока магазин не подтверждён Lookup'ом. */
export const UNCONFIRMED_SHOP_TEXT = "не подтверждён";

export interface ViewShellInput {
  content: TrustedHtml;
  page: PageKey;
  updatedAt: string | null;
  sourceStatus: SourceStatus;
  /** Только подтверждённый ShopNo; черновик ввода в метаданные не попадает. */
  selectedShopNo: string | null;
  /** Снимок для Shop Selector в Topbar; у блокирующих страниц отсутствует (селектор уже в контенте). */
  selectorSnapshot?: AppShopStateSnapshot | null;
}

/** Sidebar одинаков для всех состояний: блокировка не лишает навигации. */
function appSidebar(page: PageKey): TrustedHtml {
  return sidebar({
    brandName: "DSS",
    brandSub: "прогнозирование заказов",
    sections: [{ title: "Аналитика", items: PAGES.map((item) => ({ href: `#${item.key}`, label: item.label, current: item.key === page })) }],
  });
}

/** Полный каркас DSS: один Sidebar, один Topbar, переданный контент. */
export function viewShell(input: ViewShellInput): TrustedHtml {
  const snap = input.selectorSnapshot ?? null;
  return appShell({
    sidebar: appSidebar(input.page),
    topbar: topbar({
      title: TOPBAR_TITLE,
      shopNo: input.selectedShopNo ?? UNCONFIRMED_SHOP_TEXT,
      lastUpdated: input.updatedAt,
      sourceStatus: input.sourceStatus,
      ...(snap === null
        ? {}
        : {
            selector: shopSelector({
              inputShopNo: snap.inputShopNo,
              selectedShopNo: snap.selectedShopNo,
              lookupStatus: snap.lookupStatus,
              ...(snap.reason === undefined ? {} : { reason: snap.reason }),
            }),
          }),
    }),
    content: input.content,
  });
}

/** Снимок отсутствует ⇒ магазин не подтверждён: блокирующая страница получает пустой черновик. */
function shopAccessInput(snapshot: AppShopStateSnapshot | null): ShopAccessPageInput {
  return snapshot ?? { inputShopNo: "", selectedShopNo: null, lookupStatus: "NOT_CHECKED", urlShopInvalid: false };
}

/**
 * Блокирующий экран внутри полного каркаса: селектор приходит из страницы,
 * поэтому Topbar слот не получает — второго селектора не существует.
 */
export function blockingShell(decision: IsolationDecision, snapshot: AppShopStateSnapshot | null, page: PageKey): TrustedHtml {
  const input = shopAccessInput(snapshot);
  const content = decision === "READ_MODEL_NOT_READY" ? readModelNotReadyPage(input) : shopSelectionRequiredPage(input);
  return viewShell({
    content,
    page,
    updatedAt: null,
    sourceStatus: "NOT_AVAILABLE",
    selectedShopNo: snapshot?.selectedShopNo ?? null,
  });
}
