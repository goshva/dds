/** FINAL-3.3.2.1/UI-2.3 + FE-4.4.3.2: dispatch, ранний Data Isolation Guard, кэш страницы истории. */
import { loadingState, type TrustedHtml } from "./components";
import { api } from "./api/client";
import { loadResult } from "./app-result";
import { resolveClickAction, type ClickAction } from "./app-events";
import { allowsLegacyAnalytics, isolationDecision } from "./data-isolation";
import type { AppShopState } from "./app-shop-state";
import { blockingShell, viewShell, type SourceStatus } from "./app-shell";
import { renderCommonPage, type HistoryCacheEntry, type Overview } from "./app-pages";
import { historyEmpty, historyPage } from "./pages/history";
import { forecastPage, loadForecastPage } from "./pages/forecast";
import { forecastNotImplemented } from "./pages/forecast-placeholder";
export { forecastNotImplemented };
import {
  normalizeForecastParams, parseHash,
  type ForecastHorizon, type ForecastMode, type PageKey, type Route,
} from "./routing";

/** Решение dispatch: существующая страница либо маршрут Forecast. */
export type PageDecision =
  | { kind: "forecast"; valid: boolean; mode: ForecastMode | null; horizon: ForecastHorizon | null; canonical: string }
  | { kind: "page"; page: PageKey };

/** Чистая функция выбора. Некорректные параметры Forecast не становятся валидными. */
export function resolvePage(route: Route): PageDecision {
  if (route.page === "forecast") {
    const params = normalizeForecastParams(route);
    return { kind: "forecast", valid: params.valid, mode: params.mode, horizon: params.horizon, canonical: params.fallback };
  }
  return { kind: "page", page: route.page };
}

/** FINAL-2/UI-2.3: состояние таблицы истории в памяти (hash-контракт не меняется). */
let historyPageIndex = 0;
let historyPageKey = "";
let appRoot: HTMLElement | null = null;
let historyCache: HistoryCacheEntry | null = null;

/** FE-4.4.3.2: актуальный ShopState. Отсутствие аргумента сбрасывает ссылку — старое состояние не переиспользуется. */
let activeShopState: AppShopState | null = null;
/** Последняя отрисованная страница: нужна blocking shell при обходе Guard через кэш. */
let lastPage: PageKey = "history";

/** FIX-1: поколение рендера. Устаревший вызов не имеет права изменять DOM. */
let renderRequestSeq = 0;

/** UI-2.3-FIX: api.get без привязки к экземпляру теряет this и падает на this.timeoutMs. */
const apiGet = api.get.bind(api);

/** Единственное место очистки кэша истории: блокирующее решение не оставляет данных 7745. */
function clearHistoryCache(): void {
  historyCache = null;
  historyPageIndex = 0;
  historyPageKey = "";
}

/** Подтверждённый магазин из актуального состояния: отсутствие состояния — не подтверждение. */
function confirmedShopNo(): string | null {
  return activeShopState?.getState().selectedShopNo ?? null;
}

/** Блокирующая оболочка по свежему snapshot; селектор остаётся внутри страницы. */
function currentBlockingShell(page: PageKey): TrustedHtml {
  const snapshot = activeShopState?.getState() ?? null;
  return blockingShell(isolationDecision(snapshot?.selectedShopNo ?? null), snapshot, page);
}

/** Повторная проверка после асинхронной паузы: смена магазина или устаревшее поколение запрещают загрузку. */
function blockedAfterAwait(root: HTMLElement, generation: number, page: PageKey): boolean {
  if (generation !== renderRequestSeq) return true;
  if (allowsLegacyAnalytics(confirmedShopNo())) return false;
  clearHistoryCache();
  if (generation === renderRequestSeq) root.innerHTML = currentBlockingShell(page);
  return true;
}

/** Запись кэша истории: смена диапазона сбрасывает пагинацию, возвращается актуальный индекс. */
function saveHistoryCache(entry: HistoryCacheEntry): number {
  const stateKey = `${entry.range}|${entry.from}|${entry.to}`;
  if (stateKey !== historyPageKey) { historyPageKey = stateKey; historyPageIndex = 0; }
  historyCache = entry;
  return historyPageIndex;
}

/** B2: полный каркас перерисовки из кэша; Topbar показывает подтверждённый магазин и его селектор. */
function cachedShell(content: TrustedHtml, sourceStatus: SourceStatus): TrustedHtml {
  const snapshot = activeShopState?.getState() ?? null;
  return viewShell({ content, updatedAt: null, sourceStatus, page: "history", selectedShopNo: snapshot?.selectedShopNo ?? null, selectorSnapshot: snapshot });
}

/**
 * Выбор и рендеринг страницы. Hash передаётся вызывающей стороной: URL здесь не изменяется.
 * FE-4.4.3.2: `shopState` передаётся извне и не пересоздаётся; без него аналитика запрещена.
 */
export async function renderApp(root: HTMLElement, hash: string, get: typeof api.get = apiGet, shopState?: AppShopState): Promise<void> {
  appRoot = root;
  activeShopState = shopState ?? null;
  const generation = ++renderRequestSeq;

  // parseHash — чистая операция: допустима до Guard. resolvePage/dispatch — только после решения.
  const route = parseHash(hash);
  const { page } = route;
  lastPage = page;

  const snapshot = shopState?.getState() ?? null;
  const decision = isolationDecision(snapshot?.selectedShopNo ?? null);

  const commit = (content: TrustedHtml): void => {
    // Поздний ответ старого запроса не может оставить аналитику 7745 под другим магазином.
    if (blockedAfterAwait(root, generation, page)) return;
    root.innerHTML = content;
  };

  // Ранний Guard: ни один аналитический вызов не выполняется до разрешающего решения.
  if (decision !== "ALLOW_LEGACY_7745") {
    clearHistoryCache();
    if (generation === renderRequestSeq) root.innerHTML = currentBlockingShell(page);
    return;
  }

  // Селектор Topbar получает только подтверждённый snapshot; в блокировке сюда не доходим.
  const view = (content: TrustedHtml, updatedAt: string | null, sourceStatus: SourceStatus, viewPage: PageKey): TrustedHtml =>
    viewShell({ content, updatedAt, sourceStatus, page: viewPage, selectedShopNo: snapshot?.selectedShopNo ?? null, selectorSnapshot: snapshot });

  const pageDecision = resolvePage(route);

  // Forecast: валидный маршрут грузит два источника; вход #forecast уходит на канонический адрес.
  if (pageDecision.kind === "forecast") {
    const { mode: forecastMode, horizon: forecastHorizon } = pageDecision;
    if (!pageDecision.valid || forecastMode === null || forecastHorizon === null) {
      if (route.segmentCount === 1) {
        window.location.replace("#forecast/replay/1");
        commit(view(forecastPage({ mode: "replay", horizon: 1, snapshots: null, reconciliations: null, generatedAt: null }), null, "NOT_AVAILABLE", page));
        return;
      }
      commit(view(forecastNotImplemented(pageDecision), null, "NOT_AVAILABLE", page));
      return;
    }
    commit(view(forecastPage({ mode: forecastMode, horizon: forecastHorizon, snapshots: null, reconciliations: null, generatedAt: null }), null, "NOT_AVAILABLE", page));
    await loadForecastPage({
      mode: forecastMode,
      horizon: forecastHorizon,
      commit: (content) => commit(view(content, null, "NOT_AVAILABLE", page)),
      get,
    });
    return;
  }

  commit(view(loadingState({ rows: 6 }), null, "NOT_AVAILABLE", page));

  const overview = await loadResult(get<Overview>("/api/v1/overview"));

  // Магазин мог смениться, пока шёл Overview: следующий этап загрузки не стартует.
  if (blockedAfterAwait(root, generation, page)) return;

  const updatedAt = overview.status === "ok" ? overview.meta.generatedAt : null;
  const sourceStatus: SourceStatus = overview.status === "ok" ? "OK" : overview.status === "not_available" ? "NOT_AVAILABLE" : "PARTIAL";

  await renderCommonPage({
    route, page, get, overview, updatedAt, sourceStatus, historyPageIndex,
    onHistory: saveHistoryCache,
    render: (content, renderUpdatedAt, renderStatus) => commit(view(content, renderUpdatedAt, renderStatus, page)),
  });
}

/** Клики страницы: диапазон истории и пагинация. Возвращает true, если клик обработан. */
export function handleAppClick(target: EventTarget | null, rerender: () => void): boolean {
  const container = document.getElementById("app");
  const action: ClickAction | null = resolveClickAction(target, container);
  if (!action) return false;
  if (action === "apply-range") {
    const from = (document.getElementById("ds-from") as HTMLInputElement | null)?.value ?? "";
    const to = (document.getElementById("ds-to") as HTMLInputElement | null)?.value ?? "";
    window.location.hash = `#history/custom/${from}/${to}`;
    return true;
  }
  if (action === "reset-range") { window.location.hash = "#history/all"; return true; }
  if (action === "page-prev") { historyPageIndex = Math.max(0, historyPageIndex - 1); rerenderHistoryFromCache(rerender); return true; }
  historyPageIndex += 1;
  rerenderHistoryFromCache(rerender);
  return true;
}

/** B2: перерисовка таблицы истории из уже загруженного набора — без повторных GET-запросов. */
export function rerenderHistoryFromCache(fallback: () => void): void {
  const generation = renderRequestSeq;
  // FE-4.4.3.2: Guard проверяется в самой точке повторного рендера — обходного пути к кэшу нет.
  if (!allowsLegacyAnalytics(confirmedShopNo())) {
    clearHistoryCache();
    if (appRoot && generation === renderRequestSeq) appRoot.innerHTML = currentBlockingShell(lastPage);
    return;
  }
  if (!historyCache || !appRoot) { fallback(); return; }
  const { history, coverage, range, from, to, sourceStatus: cachedStatus } = historyCache;
  // B4: статус берётся из кэша: error не превращается в NOT_AVAILABLE, пустой ответ не маскируется.
  if (!history.returnedPoints) { appRoot.innerHTML = cachedShell(historyEmpty(), cachedStatus); return; }
  const content = historyPage({ history, coverage, activeRange: range, from, to, page: historyPageIndex });
  appRoot.innerHTML = cachedShell(content, cachedStatus);
}
