/**
 * FE-4.4.4: точка входа DSS.
 *
 * Единственный AppShopState создаётся здесь и живёт весь жизненный цикл SPA;
 * синхронизация hash, события селектора и рендер — в `app-bootstrap.ts`.
 * Логика разрешения ShopNo, валидации и Lookup не дублируется.
 */
import { createAppShopState } from "./app-shop-state";
import { startApp } from "./app-bootstrap";

const root = document.getElementById("app");

if (root) {
  // storage/URL передаются функциями: недоступность localStorage обрабатывается внутри AppShopState.
  const shopState = createAppShopState({
    hash: window.location.hash,
    getStorage: () => window.localStorage,
    applyUrl: (href) => { if (window.location.hash !== href) window.location.hash = href; },
  });
  startApp(root, shopState);
}
