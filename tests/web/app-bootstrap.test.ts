// FE-4.4.4 / FE-4.4.4.1: bootstrap, AppShopState, реальные DOM-события и renderApp
// (BOOT-01…BOOT-18, SW-01…SW-05, DOM-01…DOM-06).
import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { createAppBootstrap, type AppEnv } from "../../src/web/app-bootstrap";
import { createAppShopState, type AppShopState } from "../../src/web/app-shop-state";
import { renderApp } from "../../src/web/app-render";
import type { ShopLookupOutcome } from "../../src/web/api/shop-lookup";
import type { StorageLike } from "../../src/web/shop-context";
import { FakeDom } from "./helpers/dom";

/* ---------- Глобальные фейки DOM ---------- */

const originalElement = (globalThis as { Element?: unknown }).Element;
const originalDocument = (globalThis as { document?: unknown }).document;
let activeRoot: FakeDom | null = null;
(globalThis as { Element?: unknown }).Element = FakeDom;
(globalThis as { document?: unknown }).document = { getElementById: () => activeRoot };

afterAll(() => {
  (globalThis as { Element?: unknown }).Element = originalElement;
  (globalThis as { document?: unknown }).document = originalDocument;
});

/* ---------- Envelope-фейки аналитики (валидны для validateResult) ---------- */

const META = { generatedAt: "2026-06-02T00:00:00Z", readOnly: true } as const;

const overviewEnvelope = () => ({
  status: "ok",
  data: {
    shopNo: "7745", timezone: "Europe/Moscow", metric: "qty_orders_delivered", sliceId: 20624,
    history: { days: 3, firstDate: "2026-06-01", lastDate: "2026-06-02", lastValue: 1500, completeness: "COMPLETE" },
    shadow: { snapshots: 0, pending: 0, reconciled: 0, fallbacks: 0, invalids: 0, candidate: "c", baseline: "b", horizons: [1], available: false },
    replay: { snapshots: 0, available: false },
    provenance: { freshness: "MATCH", manifestStatus: "OK", fileChecksum: "f", normalizedChecksum: "n" },
  },
  meta: { ...META, source: "overview" },
});

const historyEnvelope = () => ({
  status: "ok",
  data: {
    points: [{ date: "2026-06-01", value: 1000 }, { date: "2026-06-02", value: 1001 }, { date: "2026-06-03", value: 1002 }],
    from: "2026-06-01", to: "2026-06-03", totalPoints: 3, returnedPoints: 3, semantics: "PROVISIONAL",
    summary: { sum: 3000, average: 1000, max: 1002, min: 1000, calendarDays: 3, observationDays: 3, missingDays: 0, complete: true, truncated: false, formula: "sum" },
    requested: { from: null, to: null }, available: { from: "2024-06-01", to: "2026-06-02" }, rangeClamped: false,
  },
  meta: { ...META, source: "history" },
});

const coverageEnvelope = () => ({
  status: "ok",
  data: { firstDate: "2024-06-01", lastDate: "2026-06-02", days: 700, gaps: 0, duplicateDates: 0, nullValues: 0, nullPolicy: "REJECTED", completeness: "COMPLETE", missingDates: [], gapIntervals: [], maxGapLength: 0, fillRatio: 0.99, fillRatioFormula: "obs/cal" },
  meta: { ...META, source: "coverage" },
});

const notAvailableEnvelope = (reason: string) => ({ status: "not_available", meta: { ...META, source: "none", reason } });

function analyticsEnvelope(url: string): unknown {
  if (url.includes("/api/v1/overview")) return overviewEnvelope();
  if (url.includes("/api/v1/history/coverage")) return coverageEnvelope();
  if (url.includes("/api/v1/history")) return historyEnvelope();
  if (url.includes("/api/v1/shadow/forecasts")) return notAvailableEnvelope("SHADOW_STORE_EMPTY");
  if (url.includes("/api/v1/forecasts/quality")) return notAvailableEnvelope("FORECAST_STORE_EMPTY");
  if (url.includes("/api/v1/forecasts/errors")) return notAvailableEnvelope("FORECAST_STORE_EMPTY");
  return notAvailableEnvelope("NOT_LOADED");
}

/* ---------- Fetch stub: считает legacy-вызовы, отдаёт Lookup и умеет задерживать Overview ---------- */

interface FetchStub {
  urls: string[];
  legacy: () => string[];
  restore: () => void;
  releaseOverview: () => void;
}
let fetchStub: FetchStub | null = null;

function installFetch(outcomes: Record<string, ShopLookupOutcome> = {}, options: { deferOverview?: boolean } = {}): FetchStub {
  fetchStub?.restore();
  const original = globalThis.fetch;
  const urls: string[] = [];
  let release = (): void => undefined;
  const gate = options.deferOverview ? new Promise<void>((resolve) => { release = resolve; }) : null;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/api/multi-shop/shops/")) {
      const shopNo = decodeURIComponent(url.split("/").pop() ?? "");
      const value = outcomes[shopNo] ?? "NOT_FOUND";
      const code = value === "FOUND" ? "SHOP_FOUND" : value === "NOT_FOUND" ? "UNKNOWN_SHOP" : value === "UNAVAILABLE" ? "SOURCE_UNAVAILABLE" : "INVALID_SHOPNO";
      const status = value === "FOUND" ? 200 : value === "NOT_FOUND" ? 404 : value === "UNAVAILABLE" ? 503 : 400;
      const body = value === "FOUND"
        ? { status: "ok", data: { code, shopNo, datasetId: 1 }, meta: { reason: "FOUND" } }
        : { status: "error", error: { code }, meta: { reason: "NOT_FOUND" } };
      return { ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
    }
    if (gate && url.includes("/api/v1/overview")) await gate;
    const body = analyticsEnvelope(url);
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as Response;
  }) as unknown as typeof fetch;
  const stub: FetchStub = {
    urls,
    legacy: () => urls.filter((url) => url.includes("/api/v1/")),
    restore: () => { globalThis.fetch = original; },
    releaseOverview: () => release(),
  };
  fetchStub = stub;
  return stub;
}

beforeEach(() => { fetchStub?.restore(); fetchStub = null; });
afterAll(() => { fetchStub?.restore(); });

/* ---------- Harness ---------- */

type HashMode = "manual" | "async" | "sync";

interface HarnessOptions {
  hash: string;
  stored?: string | null;
  storageThrows?: boolean;
  lookup?: (shopNo: string) => Promise<{ outcome: ShopLookupOutcome; shopNo: string; reason?: string }>;
  realRender?: boolean;
  hashChange?: HashMode;
}

function harness(options: HarnessOptions) {
  const location = { hash: options.hash };
  const hashHandlers: Array<() => void> = [];
  const documentHandlers: { click: Array<(event: Event) => void>; input: Array<(event: Event) => void> } = { click: [], input: [] };
  const rendered: Array<{ hash: string; shopState: AppShopState }> = [];
  let renders = 0;
  let menuToggles = 0;
  const root = new FakeDom("div", { id: "app" });
  activeRoot = root;
  const storage: StorageLike = {
    getItem: () => { if (options.storageThrows) throw new Error("storage denied"); return options.stored ?? null; },
    setItem: () => { if (options.storageThrows) throw new Error("storage denied"); },
  };
  const shopState = createAppShopState({
    hash: options.hash,
    getStorage: () => storage,
    ...(options.lookup ? { lookup: options.lookup } : {}),
    applyUrl: (href) => {
      if (location.hash === href) return;
      location.hash = href;
      const mode = options.hashChange ?? "manual";
      if (mode === "sync") for (const handler of hashHandlers) handler();
      else if (mode === "async") setTimeout(() => { for (const handler of hashHandlers) handler(); }, 0);
    },
  });
  const base: typeof renderApp = options.realRender
    ? renderApp
    : (async () => { rendered.push({ hash: location.hash, shopState }); });
  const env: AppEnv = {
    root: root as unknown as HTMLElement,
    hash: () => location.hash,
    selector: () => root.querySelector("section.ds-shop-selector") as unknown as Element | null,
    onHashChange: (handler) => { hashHandlers.push(handler); },
    onDocument: (type, handler) => { documentHandlers[type].push(handler); },
    toggleMenu: () => { menuToggles += 1; },
    render: (async (renderRoot, hash, get, state) => {
      renders += 1;
      await base(renderRoot, hash, get, state);
    }) as typeof renderApp,
  };
  const app = createAppBootstrap(shopState, env);
  return {
    app, shopState, env, root, location, rendered, storage,
    renderCount: () => renders,
    clickHandlers: () => documentHandlers.click.length,
    inputHandlers: () => documentHandlers.input.length,
    hashHandlers: () => hashHandlers.length,
    menuToggleCount: () => menuToggles,
    html: () => root.innerHTML,
    find: (selector: string) => root.querySelector(selector),
    read: (selector: string) => root.querySelectorAll(selector),
    dispatch: (type: "click" | "input", target: FakeDom) => { for (const handler of documentHandlers[type]) handler({ target } as unknown as Event); },
    fireHashChange: () => { for (const handler of hashHandlers) handler(); },
    setHash: (hash: string) => { location.hash = hash; for (const handler of hashHandlers) handler(); },
  };
}

type Harness = ReturnType<typeof harness>;

const found = (shopNo: string) => async () => ({ outcome: "FOUND" as const, shopNo });
/** FOUND не несёт причины (успешный Lookup); остальные исходы — несут. */
const outcome = (value: ShopLookupOutcome, shopNo = "9108") => async () => ({
  outcome: value,
  shopNo,
  ...(value === "FOUND" ? {} : { reason: value }),
});

const tick = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`Не дождались: ${label}`);
}

function typeShopNo(h: Harness, value: string): void {
  const input = h.find("#ds-shop-input");
  if (!input) throw new Error("Поле ShopNo не найдено в DOM");
  input.value = value;
  h.dispatch("input", input);
}

function clickCheck(h: Harness): void {
  const button = h.find('[data-action="shop-check"]');
  if (!button) throw new Error("Кнопка проверки не найдена в DOM");
  h.dispatch("click", button);
}

/* ---------- BOOT-01…BOOT-04: запуск ---------- */

describe("BOOT-01…BOOT-04 — запуск приложения", () => {
  test("BOOT-01: без ShopNo — один AppShopState, аналитика заблокирована", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#overview", realRender: true });
    await h.app.start();
    expect(stub.urls).toHaveLength(0);
    expect(h.shopState.getState().selectedShopNo).toBeNull();
    expect(h.html()).toContain('data-state="SHOP_SELECTION_REQUIRED"');
  });

  test("BOOT-02: ShopNo в URL — кандидат загружен, Lookup не запускается", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#overview?shop=9108", realRender: true });
    await h.app.start();
    expect(h.shopState.getState().inputShopNo).toBe("9108");
    expect(h.shopState.getState().selectedShopNo).toBeNull();
    expect(stub.urls).toHaveLength(0);
  });

  test("BOOT-03: ShopNo из storage — кандидат восстановлен, не подтверждён", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#overview", stored: "8888", realRender: true });
    await h.app.start();
    expect(h.shopState.getState().inputShopNo).toBe("8888");
    expect(h.shopState.getState().selectedShopNo).toBeNull();
    expect(stub.urls).toHaveLength(0);
  });

  test("BOOT-04: некорректный ShopNo в URL — блокировка без fallback", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#overview?shop=12", realRender: true });
    await h.app.start();
    expect(h.shopState.getState().urlShopInvalid).toBe(true);
    expect(h.shopState.getState().selectedShopNo).toBeNull();
    expect(stub.urls).toHaveLength(0);
    expect(h.html()).toContain("Параметр магазина в адресе некорректен");
  });
});

/* ---------- BOOT-05…BOOT-10: ввод и Lookup ---------- */

describe("BOOT-05…BOOT-10 — ввод и Lookup", () => {
  test("BOOT-05: ввод меняет draft, Lookup не запускается", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#overview", realRender: true });
    await h.app.start();
    h.app.handleInput("9108");
    expect(h.shopState.getState().inputShopNo).toBe("9108");
    expect(h.shopState.getState().selectedShopNo).toBeNull();
    expect(stub.urls).toHaveLength(0);
  });

  test("BOOT-06: явный Lookup вызывает существующий lookupShop", async () => {
    const stub = installFetch({ "7745": "FOUND" });
    const h = harness({ hash: "#overview", realRender: true });
    await h.app.start();
    await h.app.handleCheck();
    expect(stub.urls.filter((url) => url.includes("/api/multi-shop/shops/7745"))).toHaveLength(1);
  });

  test("BOOT-07: FOUND 7745 — обычный рендер 7745", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#history/all", lookup: found("7745"), realRender: true });
    await h.app.start();
    await h.app.handleCheck();
    expect(h.shopState.getState().selectedShopNo).toBe("7745");
    expect(h.location.hash).toContain("shop=7745");
    expect(stub.legacy().length).toBeGreaterThan(0);
    expect(h.html()).toContain("Таблица истории");
  });

  test("BOOT-08: FOUND 9108 — READ_MODEL_NOT_READY, legacy не запускается", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#history/all", lookup: found("9108"), realRender: true });
    await h.app.start();
    await h.app.handleCheck();
    expect(h.shopState.getState().selectedShopNo).toBe("9108");
    expect(h.location.hash).toContain("shop=9108");
    expect(stub.legacy()).toHaveLength(0);
    expect(h.html()).toContain('data-state="READ_MODEL_NOT_READY"');
    expect(h.html()).not.toContain("Таблица истории");
  });

  test("BOOT-09: NOT_FOUND — статус без доступа к аналитике", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#overview", lookup: outcome("NOT_FOUND"), realRender: true });
    await h.app.start();
    await h.app.handleCheck();
    expect(h.shopState.getState().lookupStatus).toBe("NOT_FOUND");
    expect(h.shopState.getState().selectedShopNo).toBeNull();
    expect(stub.legacy()).toHaveLength(0);
  });

  test("BOOT-10: UNAVAILABLE и ERROR — ошибка корректна, приложение не падает", async () => {
    for (const value of ["UNAVAILABLE", "ERROR"] as const) {
      const stub = installFetch();
      const h = harness({ hash: "#overview", lookup: outcome(value), realRender: true });
      await h.app.start();
      await h.app.handleCheck();
      expect(h.shopState.getState().lookupStatus).toBe(value);
      expect(h.shopState.getState().selectedShopNo).toBeNull();
      expect(stub.legacy()).toHaveLength(0);
    }
  });
});

/* ---------- BOOT-11…BOOT-15: навигация и обработчики ---------- */

describe("BOOT-11…BOOT-15 — навигация и обработчики", () => {
  test("BOOT-11: смена hash — состояние синхронизировано до рендера", async () => {
    const h = harness({ hash: "#overview" });
    await h.app.start();
    h.setHash("#history?shop=9108");
    expect(h.shopState.getState().inputShopNo).toBe("9108");
    expect(h.shopState.getState().selectedShopNo).toBeNull();
    expect(h.rendered.at(-1)!.shopState).toBe(h.shopState);
  });

  test("BOOT-12: Back/Forward — состояние соответствует URL", async () => {
    const h = harness({ hash: "#overview?shop=7745", lookup: found("7745") });
    await h.app.start();
    await h.app.handleCheck();
    expect(h.shopState.getState().selectedShopNo).toBe("7745");

    h.setHash("#overview");
    expect(h.shopState.getState().selectedShopNo).toBeNull();
    expect(h.shopState.getState().inputShopNo).toBe("7745");

    h.setHash("#overview?shop=9108");
    expect(h.shopState.getState().selectedShopNo).toBeNull();
    expect(h.shopState.getState().inputShopNo).toBe("9108");
  });

  test("BOOT-13: успешный Lookup меняет hash — без цикла и повторного Lookup", async () => {
    let lookups = 0;
    const h = harness({ hash: "#history/all", lookup: async () => { lookups += 1; return { outcome: "FOUND" as const, shopNo: "7745" }; } });
    await h.app.start();
    const before = h.renderCount();
    await h.app.handleCheck();
    expect(lookups).toBe(1);
    expect(h.renderCount()).toBe(before + 1);
    h.fireHashChange();
    await tick();
    expect(h.renderCount()).toBe(before + 1);
  });

  test("BOOT-14: несколько переходов — один экземпляр состояния", async () => {
    const h = harness({ hash: "#overview" });
    await h.app.start();
    for (const hash of ["#history", "#quality", "#forecast", "#overview"]) h.setHash(hash);
    expect(h.renderCount()).toBe(5);
    for (const entry of h.rendered) expect(entry.shopState).toBe(h.shopState);
  });

  test("BOOT-15: повторный start не дублирует обработчики", async () => {
    const h = harness({ hash: "#overview" });
    await h.app.start();
    await h.app.start();
    expect(h.clickHandlers()).toBe(1);
    expect(h.inputHandlers()).toBe(1);
    expect(h.hashHandlers()).toBe(1);
    const before = h.renderCount();
    h.setHash("#history");
    expect(h.renderCount()).toBe(before + 1);
  });
});

/* ---------- BOOT-16…BOOT-18: гонки, storage, изоляция ---------- */

describe("BOOT-16…BOOT-18 — гонки, storage и изоляция данных", () => {
  test("BOOT-16: Lookup во время навигации — устаревший результат не меняет состояние", async () => {
    let release!: (value: { outcome: "FOUND"; shopNo: string }) => void;
    const pending = new Promise<{ outcome: "FOUND"; shopNo: string }>((resolve) => { release = resolve; });
    const h = harness({ hash: "#overview?shop=7745", lookup: async () => pending });
    await h.app.start();
    const run = h.app.handleCheck();
    h.setHash("#overview?shop=9108");
    release({ outcome: "FOUND", shopNo: "7745" });
    await run;
    expect(h.shopState.getState().inputShopNo).toBe("9108");
    expect(h.shopState.getState().selectedShopNo).toBeNull();
  });

  test("BOOT-17: storage недоступен — приложение не падает, Guard работает", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#overview", storageThrows: true, lookup: found("7745"), realRender: true });
    await h.app.start();
    await h.app.handleCheck();
    expect(h.shopState.getState().selectedShopNo).toBe("7745");
    expect(stub.legacy().length).toBeGreaterThan(0);
  });

  test("BOOT-18: подтверждён 7745 → 9108 — старые данные не показываются", async () => {
    const stub = installFetch();
    let current = "7745";
    const h = harness({ hash: "#history/all", lookup: async () => ({ outcome: "FOUND" as const, shopNo: current }), realRender: true });
    await h.app.start();
    await h.app.handleCheck();
    expect(h.shopState.getState().selectedShopNo).toBe("7745");
    expect(h.html()).toContain("Таблица истории");
    const legacyBefore = stub.legacy().length;

    current = "9108";
    h.app.handleInput("9108");
    await h.app.handleCheck();
    expect(h.shopState.getState().selectedShopNo).toBe("9108");
    expect(h.location.hash).toContain("shop=9108");
    expect(stub.legacy().length).toBe(legacyBefore);
    expect(h.html()).toContain('data-state="READ_MODEL_NOT_READY"');
    expect(h.html()).not.toContain("Таблица истории");
    expect(h.html()).not.toContain("Магазин 7745");
  });
});

/* ---------- SW-01…SW-05: fail-closed смена магазина ---------- */

describe("SW-01…SW-05 — fail-closed смена магазина", () => {
  test("SW-01: FOUND 9108 закрывает аналитику 7745 до hashchange", async () => {
    const stub = installFetch();
    let current = "7745";
    const h = harness({ hash: "#history/all?shop=7745", lookup: async () => ({ outcome: "FOUND" as const, shopNo: current }), realRender: true });
    await h.app.start();
    clickCheck(h);
    await until(() => h.renderCount() === 2, "рендер 7745");
    expect(h.shopState.getState().selectedShopNo).toBe("7745");
    expect(h.html()).toContain("Таблица истории");
    const legacyBefore = stub.legacy().length;

    current = "9108";
    typeShopNo(h, "9108");
    clickCheck(h);
    await until(() => h.renderCount() === 3, "защитный рендер 9108");

    // hashchange намеренно ещё НЕ отправлялся
    expect(h.shopState.getState().selectedShopNo).toBe("9108");
    expect(h.location.hash).toContain("shop=9108");
    expect(h.html()).toContain('data-state="READ_MODEL_NOT_READY"');
    expect(h.html()).not.toContain("Таблица истории");
    expect(h.html()).not.toContain("Магазин 7745");
    expect(stub.legacy().length).toBe(legacyBefore);
    expect(h.renderCount()).toBe(3);

    h.fireHashChange();
    await tick();
    await tick();
    expect(h.html()).toContain('data-state="READ_MODEL_NOT_READY"');
    expect(stub.legacy().length).toBe(legacyBefore);
    expect(h.renderCount()).toBe(3);
  });

  test("SW-02: поздний результат старого рендера не возвращает аналитику 7745", async () => {
    const stub = installFetch({}, { deferOverview: true });
    let current = "7745";
    const h = harness({ hash: "#history/all", lookup: async () => ({ outcome: "FOUND" as const, shopNo: current }), realRender: true });
    await h.app.start();

    clickCheck(h);                                                        // FOUND 7745 → рендер висит на Overview
    await until(() => stub.urls.some((url) => url.includes("/api/v1/overview")), "Overview стартовал");
    const legacyStarted = stub.legacy().length;

    current = "9108";
    typeShopNo(h, "9108");
    clickCheck(h);                                                        // FOUND 9108 → немедленная блокировка
    await until(() => h.html().includes("READ_MODEL_NOT_READY"), "блокирующий экран");
    expect(h.html()).not.toContain("Таблица истории");

    stub.releaseOverview();                                               // поздний ответ старого запроса
    await tick(); await tick(); await tick();

    expect(h.html()).toContain('data-state="READ_MODEL_NOT_READY"');
    expect(h.html()).not.toContain("Таблица истории");
    expect(stub.legacy().length).toBe(legacyStarted);                     // history/coverage не запускались
    expect(stub.urls.filter((url) => url.includes("/api/v1/history"))).toHaveLength(0);
  });

  test("SW-03: hashchange до продолжения handleCheck — без двойного рендера", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#history/all", lookup: found("9108"), realRender: true, hashChange: "sync" });
    await h.app.start();
    expect(h.renderCount()).toBe(1);

    clickCheck(h);
    await until(() => h.renderCount() >= 2, "рендер после FOUND");
    await tick(); await tick();

    expect(h.renderCount()).toBe(2);                                      // повторного рендера нет
    expect(h.shopState.getState().selectedShopNo).toBe("9108");
    expect(h.location.hash).toContain("shop=9108");
    expect(h.html()).toContain('data-state="READ_MODEL_NOT_READY"');
    expect(stub.legacy()).toHaveLength(0);
  });

  test("SW-04: парный hashchange после защитного рендера не даёт лишней загрузки", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#history/all", lookup: found("9108"), realRender: true });
    await h.app.start();
    clickCheck(h);
    await until(() => h.html().includes("READ_MODEL_NOT_READY"), "блокирующий экран");
    const rendersAfterBlock = h.renderCount();

    h.fireHashChange();
    await tick(); await tick();
    expect(h.renderCount()).toBe(rendersAfterBlock);
    expect(stub.legacy()).toHaveLength(0);
    expect(h.html()).toContain('data-state="READ_MODEL_NOT_READY"');

    h.setHash("#quality?shop=9108");                                      // обычная навигация продолжает работать
    await until(() => h.renderCount() === rendersAfterBlock + 1, "навигация");
    expect(h.html()).toContain('data-state="READ_MODEL_NOT_READY"');
  });

  test("SW-05: подтверждение 7745 запускает обычную аналитику", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#history/all?shop=7745", lookup: found("7745"), realRender: true });
    await h.app.start();
    clickCheck(h);
    await until(() => h.renderCount() === 2, "рендер 7745");

    expect(h.shopState.getState().selectedShopNo).toBe("7745");
    expect(h.html()).toContain("Таблица истории");
    expect(h.html()).not.toContain("READ_MODEL_NOT_READY");
    expect(stub.legacy().length).toBeGreaterThan(0);
    expect(h.renderCount()).toBe(2);
  });
});

/* ---------- DOM-01…DOM-06: реальные DOM-события ---------- */

describe("DOM-01…DOM-06 — реальные DOM-события Shop Selector", () => {
  test("DOM-01: ввод через input меняет draft без Lookup и без аналитики", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#history/all?shop=7745", lookup: found("7745"), realRender: true });
    await h.app.start();
    const rendersBefore = h.renderCount();

    typeShopNo(h, "9108");

    expect(h.shopState.getState().inputShopNo).toBe("9108");
    expect(h.shopState.getState().selectedShopNo).toBeNull();
    expect(stub.urls).toHaveLength(0);
    expect(h.renderCount()).toBe(rendersBefore);
  });

  test("DOM-02: клик по кнопке (вложенный target) запускает ровно один Lookup", async () => {
    installFetch();
    let lookups = 0;
    const h = harness({ hash: "#overview", lookup: async (shopNo) => { lookups += 1; return { outcome: "FOUND" as const, shopNo }; }, realRender: true });
    await h.app.start();

    const button = h.find('[data-action="shop-check"]');
    if (!button) throw new Error("кнопка не найдена");
    const nested = button.append(new FakeDom("span"));
    h.dispatch("click", nested);

    await until(() => lookups === 1, "Lookup по клику");
    expect(lookups).toBe(1);
  });

  test("DOM-03: CHECKING отображается до завершения Lookup", async () => {
    const stub = installFetch();
    let release!: (value: { outcome: "FOUND"; shopNo: string }) => void;
    const pending = new Promise<{ outcome: "FOUND"; shopNo: string }>((resolve) => { release = resolve; });
    const h = harness({ hash: "#history/all", lookup: async () => pending, realRender: true });
    await h.app.start();
    const rendersBefore = h.renderCount();

    clickCheck(h);

    const status = h.find(".ds-shop-status");
    expect(status?.getAttribute("data-status")).toBe("CHECKING");
    expect(status?.getAttribute("aria-busy")).toBe("true");
    expect(h.find('[data-action="shop-check"]')?.hasAttribute("disabled")).toBe(true);
    expect(h.renderCount()).toBe(rendersBefore);                          // полного рендера нет
    expect(stub.urls).toHaveLength(0);

    release({ outcome: "FOUND", shopNo: "7745" });
    await until(() => h.renderCount() === rendersBefore + 1, "рендер после FOUND");
    expect(h.find(".ds-shop-status")?.getAttribute("data-status")).toBe("FOUND");
  });

  test("DOM-04: результаты Lookup обновляют статус и не оставляют старую причину", async () => {
    const cases: Array<[ShopLookupOutcome, string, string, boolean]> = [
      ["FOUND", "FOUND", "Магазин найден", false],
      ["NOT_FOUND", "NOT_FOUND", "Магазин не найден", true],
      ["INVALID", "INVALID", "Некорректный номер", false],
      ["UNAVAILABLE", "UNAVAILABLE", "Источник временно недоступен", true],
      ["ERROR", "ERROR", "Не удалось проверить", true],
    ];
    for (const [value, status, text, hasReason] of cases) {
      installFetch();
      const h = harness({ hash: "#history/all?shop=7745", lookup: outcome(value), realRender: true });
      await h.app.start();

      typeShopNo(h, value === "INVALID" ? "12" : "9108");
      clickCheck(h);
      await until(() => h.find(".ds-shop-status")?.getAttribute("data-status") === status, `статус ${value}`);

      const statusEl = h.find(".ds-shop-status");
      expect(statusEl?.textContent).toContain(text);
      expect(statusEl?.getAttribute("aria-busy")).toBe("false");
      expect(h.find(".ds-shop-reason") !== null).toBe(hasReason);

      typeShopNo(h, "7745");                                              // новая попытка очищает причину
      expect(h.find(".ds-shop-reason")).toBeNull();
      expect(h.find(".ds-shop-status")?.getAttribute("data-status")).toBe("NOT_CHECKED");
    }
  });

  test("DOM-05: повторный start не дублирует DOM-обработчики", async () => {
    installFetch();
    let lookups = 0;
    const h = harness({ hash: "#overview", lookup: async (shopNo) => { lookups += 1; return { outcome: "FOUND" as const, shopNo }; }, realRender: true });
    await h.app.start();
    await h.app.start();

    expect(h.clickHandlers()).toBe(1);
    expect(h.inputHandlers()).toBe(1);
    expect(h.hashHandlers()).toBe(1);

    clickCheck(h);
    await until(() => lookups === 1, "единственный Lookup");
    expect(lookups).toBe(1);

    typeShopNo(h, "8888");
    expect(h.shopState.getState().inputShopNo).toBe("8888");
    expect(h.clickHandlers()).toBe(1);
    expect(h.inputHandlers()).toBe(1);
  });

  test("DOM-06: посторонние события не влияют на ShopState и Lookup", async () => {
    const stub = installFetch();
    let lookups = 0;
    const h = harness({ hash: "#history/all?shop=7745", lookup: async (shopNo) => { lookups += 1; return { outcome: "FOUND" as const, shopNo }; }, realRender: true });
    await h.app.start();
    clickCheck(h);
    await until(() => h.renderCount() === 2, "рендер 7745");
    const before = h.shopState.getState();

    h.dispatch("click", new FakeDom("div", { class: "outside" }));                     // клик вне контейнера
    h.dispatch("input", new FakeDom("input", { id: "other", value: "9999" }));         // постороннее поле
    h.dispatch("click", h.find("[data-ds-menu]")!);                                    // меню Sidebar
    const pageButton = h.find("#ds-page-prev");
    if (pageButton) h.dispatch("click", pageButton);                                   // действие страницы

    expect(lookups).toBe(1);                                                           // только первый подтверждающий Lookup
    expect(h.menuToggleCount()).toBe(1);
    expect(h.shopState.getState()).toEqual(before);
    expect(h.shopState.getState().selectedShopNo).toBe("7745");
    expect(stub.legacy().length).toBeGreaterThan(0);
  });
});
