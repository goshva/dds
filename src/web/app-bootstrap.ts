/**
 * FE-4.4.4: единый жизненный цикл SPA.
 *
 * Готовый AppShopState создаётся один раз в main.ts; здесь — только wiring:
 * синхронизация hash → состояние, делегированные события селектора и рендер через renderApp.
 * Логика разрешения ShopNo, валидации и Lookup не дублируется.
 */
import { api } from "./api/client";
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
  let waiters: Array<() => void> = [];
  let started: Promise<void> | null = null;

  const render = async (): Promise<void> => {
    const hash = env.hash();
    shopState.syncFromHash(hash);                 // URL → состояние строго до рендера
    try {
      await doRender(env.root, hash, apiGet, shopState);
    } finally {
      const pending = waiters;
      waiters = [];
      for (const resolve of pending) resolve();
    }
  };

  /** Рендер, инициированный hashchange, разрешает ожидание явного Lookup. */
  const waitForRender = (): Promise<void> => new Promise((resolve) => { waiters.push(resolve); });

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

  /** Lookup — только по явному действию; после FOUND hashchange выполнит рендер с тем же состоянием. */
  const handleCheck = async (): Promise<void> => {
    const before = env.hash();
    const pending = shopState.check();
    refreshSelector();                            // CHECKING
    const snapshot = await pending;
    if (snapshot.selectedShopNo === null) { refreshSelector(); return; }
    if (env.hash() === before) { await render(); return; }
    await waitForRender();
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
    env.onHashChange(() => { void render(); });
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
