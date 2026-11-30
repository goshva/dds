/**
 * FE-4.4.4 / FE-4.4.4.1: единый жизненный цикл SPA.
 *
 * Готовый AppShopState создаётся один раз в main.ts; здесь — только wiring:
 * синхронизация hash → состояние, делегированные события селектора и рендер через renderApp.
 * Логика разрешения ShopNo, валидации и Lookup не дублируется.
 *
 * FE-4.4.4.1 (fail-closed): после успешного Lookup старый экран закрывается немедленно,
 * не дожидаясь hashchange; парное событие для того же URL подавляется одноразово.
 */
import { api, isRequestAborted } from "./api/client";
import type { AppShopState, AppShopStateSnapshot } from "./app-shop-state";
import { handleAppClick, renderApp } from "./app-render";
import { isMenuTarget, resolveClickAction, resolveShopCheck, shopInputValue } from "./app-events";
import { SHOP_STATUS_TEXT, shopSelector, type ShopSelectorProps } from "./components/shop-selector";

/** Единственное место доступа к DOM/window: продакшн подставляет window/document, тесты — фейки. */
export interface AppEnv {
  root: HTMLElement;
  hash(): string;
  selector(): Element | null;
  onHashChange(handler: () => void): void;
  onDocument(type: "click" | "input", handler: (event: Event) => void): void;
  toggleMenu(): void;
  /** Внедряемый рендер: по умолчанию — реальный renderApp. */
  render?: typeof renderApp;
}

export interface AppBootstrap {
  render(): Promise<void>;
  handleInput(value: string): void;
  handleCheck(): Promise<void>;
  start(): Promise<void>;
}

const apiGet = api.get.bind(api);

function selectorProps(snapshot: AppShopStateSnapshot): ShopSelectorProps {
  return {
    inputShopNo: snapshot.inputShopNo,
    selectedShopNo: snapshot.selectedShopNo,
    lookupStatus: snapshot.lookupStatus,
    ...(snapshot.reason === undefined ? {} : { reason: snapshot.reason }),
  };
}

/** Один экземпляр состояния на весь жизненный цикл; hash синхронизируется перед каждым рендером. */
export function createAppBootstrap(shopState: AppShopState, env: AppEnv): AppBootstrap {
  const doRender = env.render ?? renderApp;
  let started: Promise<void> | null = null;
  /** URL, применённый самим Lookup: его hashchange уже обработан защитным рендером. */
  let selfAppliedHash: string | null = null;
  let lastRenderedHash: string | null = null;
  let lastRenderedShopNo: string | null = null;
  /** FE-4.5: контроллер запросов текущего рендера. Новый рендер отменяет предыдущий. */
  let activeRenderController: AbortController | null = null;

  const render = async (): Promise<void> => {
    const hash = env.hash();
    shopState.syncFromHash(hash);                 // URL → состояние строго до рендера
    lastRenderedHash = hash;
    lastRenderedShopNo = shopState.getState().selectedShopNo;

    // Запросы предыдущего рендера становятся неактуальными и отменяются на уровне клиента.
    activeRenderController?.abort();
    const controller = new AbortController();
    activeRenderController = controller;
    const scopedGet: typeof api.get = (path, params, options) =>
      apiGet(path, params, { ...options, signal: controller.signal });

    try {
      await doRender(env.root, hash, scopedGet, shopState);
    } catch (error) {
      // Ожидаемая отмена устаревшего рендера — control flow, а не ошибка интерфейса.
      if (!isRequestAborted(error)) throw error;
    } finally {
      // Старый finally не должен обнулять ссылку на более новый активный controller.
      if (activeRenderController === controller) activeRenderController = null;
    }
  };

  /**
   * Повторный hashchange для уже применённого URL не запускает вторую загрузку.
   * Ожидание одноразовое и привязано к точному hash: чужая навигация не подавляется.
   */
  const onHashChange = (): void => {
    const hash = env.hash();
    if (selfAppliedHash !== null) {
      const selfApplied = selfAppliedHash;
      selfAppliedHash = null;
      if (selfApplied === hash) return;
    }
    void render();
  };

  const refreshSelector = (): void => {
    const element = env.selector();
    if (element) element.outerHTML = String(shopSelector(selectorProps(shopState.getState())));
  };

  /** Локальное обновление статуса без полного renderApp: ввод не перезагружает аналитику. */
  const handleInput = (value: string): void => {
    const snapshot = shopState.setInput(value);
    const element = env.selector();
    if (!element) return;
    element.querySelector(".ds-shop-reason")?.remove();   // прежняя причина относится к прошлому вводу
    const status = element.querySelector(".ds-shop-status");
    if (!status) return;
    status.textContent = SHOP_STATUS_TEXT[snapshot.lookupStatus] ?? snapshot.lookupStatus;
    status.setAttribute("data-status", snapshot.lookupStatus);
    status.setAttribute("aria-busy", snapshot.lookupStatus === "CHECKING" ? "true" : "false");
  };

  /**
   * Lookup — только по явному действию. После FOUND экран обновляется немедленно:
   * Guard закрывает старую аналитику до hashchange, а не после навигационного события.
   */
  const handleCheck = async (): Promise<void> => {
    const before = env.hash();
    const pending = shopState.check();
    refreshSelector();                            // CHECKING
    const snapshot = await pending;
    if (snapshot.selectedShopNo === null) { refreshSelector(); return; }
    const hashAfter = env.hash();
    if (lastRenderedHash === hashAfter && lastRenderedShopNo === snapshot.selectedShopNo) {
      refreshSelector();                          // hashchange уже отрендерил это состояние
      return;
    }
    if (hashAfter !== before) selfAppliedHash = hashAfter;
    await render();
  };

  const onClick = (event: Event): void => {
    if (resolveShopCheck(event.target, env.root)) { void handleCheck(); return; }
    if (isMenuTarget(event.target)) { env.toggleMenu(); return; }
    if (resolveClickAction(event.target, env.root)) handleAppClick(event.target, render);
  };

  const onInput = (event: Event): void => {
    const value = shopInputValue(event.target);
    if (value !== null) handleInput(value);
  };

  const start = (): Promise<void> => {
    if (started !== null) return started;
    env.onHashChange(onHashChange);
    env.onDocument("click", onClick);
    env.onDocument("input", onInput);
    started = render();
    return started;
  };

  return { render, handleInput, handleCheck, start };
}

/** Продакшн-запуск: подключает переданный из main.ts AppShopState к window/document. */
export function startApp(root: HTMLElement, shopState: AppShopState): void {
  void createAppBootstrap(shopState, {
    root,
    hash: () => window.location.hash,
    selector: () => document.querySelector("section.ds-shop-selector"),
    onHashChange: (handler) => window.addEventListener("hashchange", handler),
    onDocument: (type, handler) => document.addEventListener(type, handler),
    toggleMenu: () => { document.querySelector("[data-ds-sidebar]")?.classList.toggle("is-open"); },
  }).start();
}
