// FE-4.5: RENDER-CANCEL RC-01…RC-16 — отмена запросов на уровне жизненного цикла рендера.
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { createAppBootstrap, type AppEnv } from "../../src/web/app-bootstrap";
import { createAppShopState } from "../../src/web/app-shop-state";
import { renderApp } from "../../src/web/app-render";
import { ApiClientError, ApiRequestAbortedError, api, isRequestAborted } from "../../src/web/api/client";
import { loadResult } from "../../src/web/app-result";
import type { ShopLookupOutcome } from "../../src/web/api/shop-lookup";
import { FakeDom } from "./helpers/dom";

/* ---------- Глобальные DOM-фейки ---------- */

const originalElement = (globalThis as { Element?: unknown }).Element;
const originalDocument = (globalThis as { document?: unknown }).document;
let activeRoot: FakeDom | null = null;
(globalThis as { Element?: unknown }).Element = FakeDom;
(globalThis as { document?: unknown }).document = { getElementById: () => activeRoot };
afterAll(() => {
  (globalThis as { Element?: unknown }).Element = originalElement;
  (globalThis as { document?: unknown }).document = originalDocument;
});

/* ---------- Управляемый fetch: signal, pending, abort ---------- */

interface PendingCall {
  url: string;
  signal: AbortSignal | undefined;
  aborted: boolean;
  settled: boolean;
  settle: (response: Response) => void;
}
interface FetchControl { calls: PendingCall[]; restore: () => void }

let control: FetchControl | null = null;

const abortError = (): Error => { const error = new Error("aborted"); error.name = "AbortError"; return error; };

function installFetch(options: { cooperative?: boolean } = {}): FetchControl {
  control?.restore();
  const original = globalThis.fetch;
  const calls: PendingCall[] = [];
  const cooperative = options.cooperative ?? true;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal ?? undefined;
    return new Promise<Response>((resolve, reject) => {
      const call: PendingCall = {
        url: String(input),
        signal,
        aborted: false,
        settled: false,
        settle: (response) => { if (!call.settled) { call.settled = true; resolve(response); } },
      };
      calls.push(call);
      if (signal?.aborted) { call.aborted = true; call.settled = true; reject(abortError()); return; }
      signal?.addEventListener("abort", () => {
        call.aborted = true;
        if (cooperative && !call.settled) { call.settled = true; reject(abortError()); }
      }, { once: true });
    });
  }) as unknown as typeof fetch;
  control = { calls, restore: () => { globalThis.fetch = original; } };
  return control;
}

afterEach(() => { control?.restore(); control = null; });
afterAll(() => { control?.restore(); });

/* ---------- Envelope-фейки ---------- */

const META = { generatedAt: "2026-06-02T00:00:00Z", readOnly: true } as const;
const ok = (data: unknown, source: string) => ({ status: "ok", data, meta: { ...META, source } });
const na = (source: string, reason: string) => ({ status: "not_available", data: null, meta: { ...META, source, reason } });
const overviewData = {
  shopNo: "7745", timezone: "Europe/Moscow", metric: "qty_orders_delivered", sliceId: 20624,
  history: { days: 3, firstDate: "2026-06-01", lastDate: "2026-06-02", lastValue: 1500, completeness: "COMPLETE" },
  shadow: { snapshots: 0, pending: 0, reconciled: 0, fallbacks: 0, invalids: 0, candidate: "c", baseline: "b", horizons: [1], available: false },
  replay: { snapshots: 0, available: false },
  provenance: { freshness: "MATCH", manifestStatus: "OK", fileChecksum: "f", normalizedChecksum: "n" },
};
const historyData = {
  points: [{ date: "2026-06-01", value: 1000 }, { date: "2026-06-02", value: 1001 }],
  from: "2026-06-01", to: "2026-06-02", totalPoints: 2, returnedPoints: 2, semantics: "PROVISIONAL",
  summary: { sum: 2001, average: 1000, max: 1001, min: 1000, calendarDays: 2, observationDays: 2, missingDays: 0, complete: true, truncated: false, formula: "sum" },
  requested: { from: null, to: null }, available: { from: "2024-06-01", to: "2026-06-02" }, rangeClamped: false,
};
const coverageData = { firstDate: "2024-06-01", lastDate: "2026-06-02", days: 700, gaps: 0, duplicateDates: 0, nullValues: 0, nullPolicy: "REJECTED", completeness: "COMPLETE", missingDates: [], gapIntervals: [], maxGapLength: 0, fillRatio: 0.99, fillRatioFormula: "obs/cal" };

function responseFor(url: string): Response {
  const body = url.includes("/api/v1/overview") ? ok(overviewData, "overview")
    : url.includes("/api/v1/history/coverage") ? ok(coverageData, "coverage")
      : url.includes("/api/v1/history") ? ok(historyData, "history")
        : na("none", "NOT_LOADED");
  return new Response(JSON.stringify(body), { status: 200 });
}

const tick = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

/** Завершает все pending-запросы валидными envelope, чтобы рендеры завершились. */
async function settleAll(calls: PendingCall[]): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const pending = calls.filter((call) => !call.settled);
    for (const call of pending) call.settle(responseFor(call.url));
    if (pending.length === 0 && calls.every((call) => call.settled)) return;
    await tick();
  }
}

/* ---------- Harness ---------- */

type Lookup = (shopNo: string) => Promise<{ outcome: ShopLookupOutcome; shopNo: string; reason?: string }>;
const foundLookup: Lookup = async (shopNo) => ({ outcome: "FOUND", shopNo });

function harness(options: { hash: string; lookup?: Lookup }) {
  const location = { hash: options.hash };
  const hashHandlers: Array<() => void> = [];
  const root = new FakeDom("div", { id: "app" });
  activeRoot = root;
  const shopState = createAppShopState({
    hash: location.hash,
    getStorage: () => null,
    ...(options.lookup ? { lookup: options.lookup } : {}),
    applyUrl: (href) => { if (location.hash !== href) location.hash = href; },   // без авто-hashchange
  });
  const env: AppEnv = {
    root: root as unknown as HTMLElement,
    hash: () => location.hash,
    selector: () => root.querySelector("section.ds-shop-selector") as unknown as Element | null,
    onHashChange: (handler) => { hashHandlers.push(handler); },
    onDocument: () => undefined,
    toggleMenu: () => undefined,
    render: renderApp,
  };
  const app = createAppBootstrap(shopState, env);
  return { app, shopState, root, location, hashHandlers, html: () => root.innerHTML };
}

type Harness = ReturnType<typeof harness>;

async function confirm(h: Harness, shopNo: string): Promise<void> {
  h.shopState.setInput(shopNo);
  await h.shopState.check();
}

const overviewCalls = (calls: PendingCall[]): PendingCall[] => calls.filter((call) => call.url.includes("/api/v1/overview"));
const historyCalls = (calls: PendingCall[]): PendingCall[] => calls.filter((call) => call.url.includes("/api/v1/history") && !call.url.includes("coverage"));
const coverageCalls = (calls: PendingCall[]): PendingCall[] => calls.filter((call) => call.url.includes("/api/v1/history/coverage"));

/* ---------- RC-01…RC-09: навигация и изоляция ---------- */

describe("FE-4.5 RC-01…RC-09 — отмена при навигации", () => {
  test("RC-01: навигация во время Overview отменяет запрос", async () => {
    const h = harness({ hash: "#history/all", lookup: foundLookup });
    await confirm(h, "7745");
    const { calls } = installFetch();

    const renderA = h.app.render();
    const [a] = overviewCalls(calls);
    expect(a).toBeDefined();
    expect(a.aborted).toBe(false);

    const renderB = h.app.render();
    expect(a.aborted).toBe(true);
    const [, b] = overviewCalls(calls);
    expect(b).toBeDefined();
    expect(b.aborted).toBe(false);

    await settleAll(calls);
    await renderA;
    await renderB;
  });

  test("RC-02/RC-03: навигация во время History/Coverage отменяет всю группу", async () => {
    const h = harness({ hash: "#history/all", lookup: foundLookup });
    await confirm(h, "7745");
    const { calls } = installFetch();

    const renderA = h.app.render();
    overviewCalls(calls)[0].settle(responseFor("/api/v1/overview"));
    await tick();
    const [historyA] = historyCalls(calls);
    const [coverageA] = coverageCalls(calls);
    expect(historyA).toBeDefined();
    expect(coverageA).toBeDefined();
    expect(historyA.aborted).toBe(false);
    expect(coverageA.aborted).toBe(false);

    const renderB = h.app.render();
    expect(historyA.aborted).toBe(true);        // RC-02
    expect(coverageA.aborted).toBe(true);       // RC-03

    await settleAll(calls);
    await renderA;
    await renderB;
  });

  test("RC-04: 7745 → 9108 отменяет всю группу и не запускает legacy для 9108", async () => {
    const h = harness({ hash: "#history/all", lookup: foundLookup });
    await confirm(h, "7745");
    const { calls } = installFetch();

    const renderA = h.app.render();
    overviewCalls(calls)[0].settle(responseFor("/api/v1/overview"));
    await tick();
    const legacyA = calls.filter((call) => call.url.includes("/api/v1/"));
    const pendingA = legacyA.filter((call) => !call.settled);
    expect(legacyA.length).toBeGreaterThanOrEqual(3);
    expect(pendingA.length).toBeGreaterThanOrEqual(2);        // History + Coverage ещё в полёте

    h.shopState.setInput("9108");
    await h.app.handleCheck();

    for (const call of pendingA) expect(call.aborted).toBe(true);
    const newLegacy = calls.filter((call) => call.url.includes("/api/v1/") && !legacyA.includes(call));
    expect(newLegacy).toHaveLength(0);
    expect(h.shopState.getState().selectedShopNo).toBe("9108");
    await renderA;
  });

  test("RC-05: Forecast — оба параллельных GET отменяются", async () => {
    const h = harness({ hash: "#forecast/replay/1", lookup: foundLookup });
    await confirm(h, "7745");
    const { calls } = installFetch();

    const renderA = h.app.render();
    const [forecasts] = calls.filter((call) => call.url.includes("/api/v1/forecasts"));
    const [reconciliations] = calls.filter((call) => call.url.includes("/api/v1/shadow/reconciliations"));
    expect(forecasts).toBeDefined();
    expect(reconciliations).toBeDefined();
    expect(forecasts.aborted).toBe(false);
    expect(reconciliations.aborted).toBe(false);

    const renderB = h.app.render();
    expect(forecasts.aborted).toBe(true);
    expect(reconciliations.aborted).toBe(true);

    await settleAll(calls);
    await renderA;
    await renderB;
  });

  test("RC-06: Forecast Quality — запрос страницы отменяется", async () => {
    const h = harness({ hash: "#forecast-quality/replay/1", lookup: foundLookup });
    await confirm(h, "7745");
    const { calls } = installFetch();

    const renderA = h.app.render();
    overviewCalls(calls)[0].settle(responseFor("/api/v1/overview"));
    await tick();
    const [quality] = calls.filter((call) => call.url.includes("/api/v1/forecasts/quality"));
    expect(quality).toBeDefined();
    expect(quality.aborted).toBe(false);

    const renderB = h.app.render();
    expect(quality.aborted).toBe(true);

    await settleAll(calls);
    await renderA;
    await renderB;
  });

  test("RC-07: A → B → C — отменены A и B, C актуален", async () => {
    const h = harness({ hash: "#history/all", lookup: foundLookup });
    await confirm(h, "7745");
    const { calls } = installFetch();

    const renderA = h.app.render();
    const renderB = h.app.render();
    const renderC = h.app.render();
    const overviews = overviewCalls(calls);
    expect(overviews).toHaveLength(3);
    expect(overviews[0].aborted).toBe(true);
    expect(overviews[1].aborted).toBe(true);
    expect(overviews[2].aborted).toBe(false);

    await settleAll(calls);
    await renderA;
    await renderB;
    await renderC;
  });

  test("RC-08: поздний результат отменённого запроса не меняет DOM", async () => {
    const h = harness({ hash: "#history/all", lookup: foundLookup });
    await confirm(h, "7745");
    const { calls } = installFetch({ cooperative: false });   // stub игнорирует abort

    const renderA = h.app.render();
    const [a] = overviewCalls(calls);
    const renderB = h.app.render();
    expect(a.aborted).toBe(true);

    a.settle(responseFor("/api/v1/overview"));                 // поздний ответ старого рендера
    await tick();
    await tick();

    expect(historyCalls(calls)).toHaveLength(0);               // старый рендер не пошёл дальше
    expect(h.html()).not.toContain("Таблица истории");

    await renderA;
    await settleAll(calls);
    await renderB;
  });

  test("RC-09: отмена не превращается в TIMEOUT/NETWORK_ERROR", async () => {
    const h = harness({ hash: "#history/all", lookup: foundLookup });
    await confirm(h, "7745");
    const { calls } = installFetch();

    const renderA = h.app.render();
    const renderB = h.app.render();                            // отменяет A
    await tick();

    expect(h.html()).not.toContain("Превышено время");
    expect(h.html()).not.toContain("Не удалось связаться");
    expect(h.html()).not.toContain("Ошибка источника");

    await renderA;
    await settleAll(calls);
    await renderB;
  });
});

/* ---------- RC-10…RC-16: границы отмены ---------- */

describe("FE-4.5 RC-10…RC-16 — границы отмены и устойчивость", () => {
  test("RC-10: неудачный Lookup другого ShopNo не отменяет аналитику 7745", async () => {
    const h = harness({ hash: "#history/all", lookup: async (shopNo) => ({ outcome: shopNo === "7745" ? "FOUND" : "NOT_FOUND", shopNo }) });
    await confirm(h, "7745");
    const { calls } = installFetch();

    const renderA = h.app.render();
    const [a] = overviewCalls(calls);
    h.shopState.setInput("9999");
    await h.app.handleCheck();

    expect(a.aborted).toBe(false);
    expect(h.shopState.getState().selectedShopNo).toBe("7745");
    expect(overviewCalls(calls)).toHaveLength(1);

    await settleAll(calls);
    await renderA;
  });

  test("RC-11: изменение только draft не отменяет аналитические запросы", async () => {
    const h = harness({ hash: "#history/all", lookup: foundLookup });
    await confirm(h, "7745");
    const { calls } = installFetch();

    const renderA = h.app.render();
    const [a] = overviewCalls(calls);
    h.app.handleInput("9108");
    await tick();

    expect(a.aborted).toBe(false);
    expect(h.shopState.getState().inputShopNo).toBe("9108");
    expect(h.shopState.getState().selectedShopNo).toBe("7745");

    await settleAll(calls);
    await renderA;
  });

  test("RC-12: подтверждение того же 7745 не создаёт новый рендер и не отменяет запросы", async () => {
    const h = harness({ hash: "#history/all", lookup: foundLookup });
    await confirm(h, "7745");
    const { calls } = installFetch();

    const renderA = h.app.render();
    const [a] = overviewCalls(calls);
    h.shopState.setInput("7745");
    await h.app.handleCheck();

    expect(a.aborted).toBe(false);
    expect(overviewCalls(calls)).toHaveLength(1);

    await settleAll(calls);
    await renderA;
  });

  test("RC-13: timeout без внешнего abort отображается штатно, отмена — control flow", async () => {
    const timeout = await loadResult(Promise.reject(new ApiClientError("TIMEOUT", "Превышено время ожидания ответа")));
    expect(timeout.status).toBe("error");
    if (timeout.status === "error") expect(timeout.error.code).toBe("TIMEOUT");

    const aborted = await loadResult(Promise.reject(new ApiRequestAbortedError())).catch((error) => error);
    expect(isRequestAborted(aborted)).toBe(true);
  });

  test("RC-14: все параллельные запросы группы используют один render signal", async () => {
    const h = harness({ hash: "#history/all", lookup: foundLookup });
    await confirm(h, "7745");
    const { calls } = installFetch();

    // Явный render signal: один AbortController передаётся всем запросам группы через bound get.
    const controller = new AbortController();
    const boundGet: typeof api.get = (path, params, options) =>
      api.get(path, params, { ...options, signal: controller.signal });
    const render = renderApp(h.root as unknown as HTMLElement, "#history/all", boundGet, h.shopState);

    overviewCalls(calls)[0].settle(responseFor("/api/v1/overview"));
    await tick();

    const group = [...historyCalls(calls), ...coverageCalls(calls)];
    expect(group.length).toBeGreaterThanOrEqual(2);
    expect(group.every((call) => !call.aborted)).toBe(true);

    controller.abort();                       // один сигнал отменяет всю группу
    await render.catch(() => undefined);
    for (const call of group) expect(call.aborted).toBe(true);
  });

  test("RC-15: старый finally не очищает активный controller нового рендера", async () => {
    const h = harness({ hash: "#history/all", lookup: foundLookup });
    await confirm(h, "7745");
    const { calls } = installFetch();

    const renderA = h.app.render();
    const renderB = h.app.render();      // отменяет A
    await renderA;                        // finally старого рендера выполнен
    const [, b] = overviewCalls(calls);
    expect(b.aborted).toBe(false);

    const renderC = h.app.render();       // должен отменить B
    expect(b.aborted).toBe(true);

    await settleAll(calls);
    await renderB;
    await renderC;
  });

  test("RC-16: отмена во время Promise.all не создаёт unhandled rejection", async () => {
    let unhandled = 0;
    const onUnhandled = (): void => { unhandled += 1; };
    process.on("unhandledRejection", onUnhandled);
    try {
      const h = harness({ hash: "#history/all", lookup: foundLookup });
      await confirm(h, "7745");
      const { calls } = installFetch();

      const renderA = h.app.render();
      overviewCalls(calls)[0].settle(responseFor("/api/v1/overview"));
      await tick();
      expect(historyCalls(calls).length + coverageCalls(calls).length).toBeGreaterThanOrEqual(2);

      const renderB = h.app.render();     // отменяет группу A во время Promise.all
      await renderA;
      await settleAll(calls);             // завершаем B, чтобы не оставлять pending
      await renderB;
      await tick();

      expect(unhandled).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
