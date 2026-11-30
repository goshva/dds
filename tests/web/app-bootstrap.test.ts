// FE-4.4.4: интеграция bootstrap, AppShopState, событий селектора и renderApp (BOOT-01…BOOT-18).
import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { createAppBootstrap, type AppEnv } from "../../src/web/app-bootstrap";
import { createAppShopState, type AppShopState } from "../../src/web/app-shop-state";
import type { ShopLookupOutcome } from "../../src/web/api/shop-lookup";
import type { StorageLike } from "../../src/web/shop-context";

/* ---------- DOM-фейк для делегирования (closest/instanceof Element) ---------- */

const originalElement = (globalThis as { Element?: unknown }).Element;
class FakeElement {
  constructor(private readonly action: string | null = null) {}
  closest(selector: string): FakeElement | null {
    if (selector.includes("shop-check")) return this.action === "shop-check" ? this : null;
    if (selector.includes("data-ds-menu")) return this.action === "menu" ? this : null;
    return null;
  }
}
(globalThis as { Element?: unknown }).Element = FakeElement;

afterAll(() => {
  (globalThis as { Element?: unknown }).Element = originalElement;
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

/* ---------- Fetch stub: считает legacy-вызовы и отдаёт Lookup ---------- */

interface FetchStub { urls: string[]; legacy: () => string[]; restore: () => void }
let fetchStub: FetchStub | null = null;

function installFetch(outcomes: Record<string, ShopLookupOutcome> = {}): FetchStub {
  fetchStub?.restore();
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/api/multi-shop/shops/")) {
      const shopNo = decodeURIComponent(url.split("/").pop() ?? "");
      const outcome = outcomes[shopNo] ?? "NOT_FOUND";
      const code = outcome === "FOUND" ? "SHOP_FOUND" : outcome === "NOT_FOUND" ? "UNKNOWN_SHOP" : outcome === "UNAVAILABLE" ? "SOURCE_UNAVAILABLE" : "INVALID_SHOPNO";
      const status = outcome === "FOUND" ? 200 : outcome === "NOT_FOUND" ? 404 : outcome === "UNAVAILABLE" ? 503 : 400;
      const body = outcome === "FOUND"
        ? { status: "ok", data: { code, shopNo, datasetId: 1 }, meta: { reason: "FOUND" } }
        : { status: "error", error: { code }, meta: { reason: "NOT_FOUND" } };
      return { ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
    }
    const body = analyticsEnvelope(url);
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as Response;
  }) as unknown as typeof fetch;
  const stub: FetchStub = { urls, legacy: () => urls.filter((url) => url.includes("/api/v1/")), restore: () => { globalThis.fetch = original; } };
  fetchStub = stub;
  return stub;
}

beforeEach(() => { fetchStub?.restore(); fetchStub = null; });
afterAll(() => { fetchStub?.restore(); });

/* ---------- Harness ---------- */

interface HarnessOptions {
  hash: string;
  stored?: string | null;
  storageThrows?: boolean;
  lookup?: (shopNo: string) => Promise<{ outcome: ShopLookupOutcome; shopNo: string; reason?: string }>;
  realRender?: boolean;
}

function harness(options: HarnessOptions) {
  const location = { hash: options.hash };
  const listeners: Array<() => void> = [];
  const rendered: Array<{ hash: string; shopState: AppShopState }> = [];
  const storage: StorageLike = {
    getItem: () => { if (options.storageThrows) throw new Error("storage denied"); return options.stored ?? null; },
    setItem: () => { if (options.storageThrows) throw new Error("storage denied"); },
  };
  const root = { innerHTML: "" };
  const env: AppEnv = {
    root: root as unknown as HTMLElement,
    hash: () => location.hash,
    selector: () => null,
    onHashChange: (handler) => { listeners.push(handler); },
    onDocument: () => undefined,
    toggleMenu: () => undefined,
    ...(options.realRender ? {} : { render: async () => { rendered.push({ hash: location.hash, shopState }); } }),
  };
  const shopState = createAppShopState({
    hash: options.hash,
    getStorage: () => storage,
    ...(options.lookup ? { lookup: options.lookup } : {}),
    applyUrl: (href) => {
      if (location.hash === href) return;
      location.hash = href;
      setTimeout(() => { for (const handler of listeners) handler(); }, 0);
    },
  });
  const app = createAppBootstrap(shopState, env);
  return { app, shopState, env, root, location, rendered, storage, setHash: (hash: string) => { location.hash = hash; for (const handler of listeners) handler(); } };
}

const found = (shopNo: string) => async () => ({ outcome: "FOUND" as const, shopNo });
const outcome = (value: ShopLookupOutcome, shopNo = "7745") => async () => ({ outcome: value, shopNo, reason: value });

/* ---------- BOOT-01…BOOT-04: запуск ---------- */

describe("BOOT-01…BOOT-04 — запуск приложения", () => {
  test("BOOT-01: без ShopNo — один AppShopState, аналитика заблокирована", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#overview", realRender: true });
    await h.app.start();
    expect(stub.urls).toHaveLength(0);
    expect(h.shopState.getState().selectedShopNo).toBeNull();
    expect(h.root.innerHTML).toContain('data-state="SHOP_SELECTION_REQUIRED"');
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
    expect(h.root.innerHTML).toContain("Параметр магазина в адресе некорректен");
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
    expect(h.root.innerHTML).toContain("Таблица истории");
  });

  test("BOOT-08: FOUND 9108 — READ_MODEL_NOT_READY, legacy не запускается", async () => {
    const stub = installFetch();
    const h = harness({ hash: "#history/all", lookup: found("9108"), realRender: true });
    await h.app.start();
    await h.app.handleCheck();
    expect(h.shopState.getState().selectedShopNo).toBe("9108");
    expect(h.location.hash).toContain("shop=9108");
    expect(stub.legacy()).toHaveLength(0);
    expect(h.root.innerHTML).toContain('data-state="READ_MODEL_NOT_READY"');
    expect(h.root.innerHTML).not.toContain("Таблица истории");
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
    const before = h.rendered.length;
    await h.app.handleCheck();
    expect(lookups).toBe(1);
    expect(h.rendered.length).toBe(before + 1);
  });

  test("BOOT-14: несколько переходов — один экземпляр состояния", async () => {
    const h = harness({ hash: "#overview" });
    await h.app.start();
    for (const hash of ["#history", "#quality", "#forecast", "#overview"]) h.setHash(hash);
    expect(h.rendered.length).toBe(5);
    for (const entry of h.rendered) expect(entry.shopState).toBe(h.shopState);
  });

  test("BOOT-15: повторный start не дублирует обработчики", async () => {
    const h = harness({ hash: "#overview" });
    await h.app.start();
    await h.app.start();
    const before = h.rendered.length;
    h.setHash("#history");
    expect(h.rendered.length).toBe(before + 1);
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
    expect(h.root.innerHTML).toContain("Таблица истории");
    const legacyBefore = stub.legacy().length;

    current = "9108";
    h.app.handleInput("9108");
    await h.app.handleCheck();
    expect(h.shopState.getState().selectedShopNo).toBe("9108");
    expect(h.location.hash).toContain("shop=9108");
    expect(stub.legacy().length).toBe(legacyBefore);
    expect(h.root.innerHTML).toContain('data-state="READ_MODEL_NOT_READY"');
    expect(h.root.innerHTML).not.toContain("Таблица истории");
    expect(h.root.innerHTML).not.toContain("Магазин 7745");
  });
});
