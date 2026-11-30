// FE-4.4.3.2: интеграция renderApp с AppShopState и Data Isolation Guard (SRI-01…SRI-15).
import { describe, expect, test } from "bun:test";

import { handleAppClick, renderApp, rerenderHistoryFromCache } from "../../src/web/app-render";
import { createAppShopState } from "../../src/web/app-shop-state";
import type { ApiResult } from "../../src/web/api/client";
import { confirmedShopState } from "./helpers/shop-state";

const META = { generatedAt: "2026-06-02T00:00:00.000Z", source: "shadow_jsonl", readOnly: true } as const;
const ok = <T>(data: T): ApiResult<T> => ({ status: "ok", data, meta: { ...META } });
const notAvailable = (reason: string): ApiResult<never> => ({ status: "not_available", data: null, meta: { ...META, reason } });

const overviewResult = (): ApiResult<unknown> => ok({
  shopNo: "7745", timezone: "Europe/Moscow", metric: "qty_orders_delivered", sliceId: 20624,
  history: { days: 3, firstDate: "2026-06-01", lastDate: "2026-06-02", lastValue: 1500, completeness: "COMPLETE" },
  shadow: { snapshots: 0, pending: 0, reconciled: 0, fallbacks: 0, invalids: 0, candidate: "c", baseline: "b", horizons: [1], available: false },
  replay: { snapshots: 0, available: false },
  provenance: { freshness: "MATCH", manifestStatus: "OK", fileChecksum: "f", normalizedChecksum: "n" },
});

const historyResult = (points = 3): ApiResult<unknown> => ok({
  points: Array.from({ length: points }, (_, index) => ({ date: `2026-06-0${index + 1}`, value: 1000 + index })),
  from: "2026-06-01", to: "2026-06-03", totalPoints: points, returnedPoints: points, semantics: "PROVISIONAL",
  summary: { sum: 3000, average: 1000, max: 1002, min: 1000, calendarDays: points, observationDays: points, missingDays: 0, complete: true, truncated: false, formula: "sum" },
  requested: { from: null, to: null }, available: { from: "2024-06-01", to: "2026-06-02" }, rangeClamped: false,
});

const coverageResult = (): ApiResult<unknown> => ok({ firstDate: "2024-06-01", lastDate: "2026-06-02", days: 700, gaps: 0, duplicateDates: 0, nullValues: 0, nullPolicy: "REJECTED", completeness: "COMPLETE", missingDates: [], gapIntervals: [], maxGapLength: 0, fillRatio: 0.99, fillRatioFormula: "obs/cal" });

interface Bench { root: { innerHTML: string }; urls: string[]; get: never }

function bench(): Bench {
  const urls: string[] = [];
  const get = ((path: string) => {
    urls.push(path);
    if (path.includes("/overview")) return Promise.resolve(overviewResult());
    if (path.includes("/history/coverage")) return Promise.resolve(coverageResult());
    if (path.includes("/shadow/forecasts")) return Promise.resolve(notAvailable("SHADOW_STORE_EMPTY"));
    return Promise.resolve(historyResult());
  }) as never;
  return { urls, root: { innerHTML: "" }, get };
}

const root = (b: Bench): HTMLElement => b.root as unknown as HTMLElement;
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

async function withFetchCount<T>(run: () => Promise<T>): Promise<{ value: T; calls: number }> {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => { calls++; return Promise.reject(new Error("network must not be used")); }) as unknown as typeof fetch;
  try { return { value: await run(), calls }; } finally { globalThis.fetch = original; }
}

describe("FE-4.4.3.2 SRI-01…SRI-03 — отсутствие подтверждения блокирует аналитику", () => {
  test("SRI-01: renderApp без ShopState → SHOP_SELECTION_REQUIRED, ноль legacy GET", async () => {
    const b = bench();
    const { calls } = await withFetchCount(() => renderApp(root(b), "#overview", b.get));
    expect(b.urls).toHaveLength(0);
    expect(calls).toBe(0);
    expect(b.root.innerHTML).toContain('data-state="SHOP_SELECTION_REQUIRED"');
    expect(b.root.innerHTML).toContain("Магазин не подтверждён");
  });

  test("SRI-02: ShopState с selected null → SHOP_SELECTION_REQUIRED, ноль legacy GET", async () => {
    const b = bench();
    const state = createAppShopState({ hash: "#overview?shop=7745" });   // предварительный номер не подтверждён
    await renderApp(root(b), "#overview", b.get, state);
    expect(b.urls).toHaveLength(0);
    expect(b.root.innerHTML).toContain('data-state="SHOP_SELECTION_REQUIRED"');
  });

  test("SRI-03: input 7745, selected null → legacy заблокирован", async () => {
    const b = bench();
    const state = createAppShopState({ hash: "#overview" });            // fallback даёт черновик 7745
    expect(state.getState().inputShopNo).toBe("7745");
    expect(state.getState().selectedShopNo).toBeNull();
    await renderApp(root(b), "#overview", b.get, state);
    expect(b.urls).toHaveLength(0);
    expect(b.root.innerHTML).toContain("Магазин не подтверждён");
  });
});

describe("FE-4.4.3.2 SRI-04…SRI-08 — подтверждённый магазин и полный каркас", () => {
  test("SRI-04: FOUND 7745 → обычная аналитика работает", async () => {
    const b = bench();
    await renderApp(root(b), "#history/all", b.get, await confirmedShopState("7745"));
    expect(b.urls.filter((url) => url.includes("/overview"))).toHaveLength(1);
    expect(b.urls.filter((url) => url.endsWith("/api/v1/history"))).toHaveLength(1);
    expect(b.root.innerHTML).toContain("Таблица истории");
  });

  test("SRI-05: FOUND 9108 → READ_MODEL_NOT_READY, ноль legacy GET (включая Forecast)", async () => {
    const b = bench();
    const state = await confirmedShopState("9108");
    const { calls } = await withFetchCount(() => renderApp(root(b), "#forecast/replay/1", b.get, state));
    expect(b.urls).toHaveLength(0);
    expect(calls).toBe(0);
    expect(b.root.innerHTML).toContain('data-state="READ_MODEL_NOT_READY"');
    expect(b.root.innerHTML).not.toContain("Снапшоты прогнозов");
  });

  test("SRI-06: подтверждённый 9108 отображается в Topbar", async () => {
    const b = bench();
    await renderApp(root(b), "#overview", b.get, await confirmedShopState("9108"));
    expect(b.urls).toHaveLength(0);
    expect(b.root.innerHTML).toContain("Магазин 9108");
    expect(b.root.innerHTML).toContain("<strong>9108</strong>");
    expect(b.root.innerHTML).not.toContain("Магазин 7745");
    expect(b.root.innerHTML).not.toContain("не подтверждён");
  });

  test("SRI-07: подтверждён 7745 → Topbar показывает 7745 и ровно один селектор", async () => {
    const b = bench();
    await renderApp(root(b), "#history/all", b.get, await confirmedShopState("7745"));
    expect(b.root.innerHTML).toContain("Магазин 7745");
    expect(count(b.root.innerHTML, "ds-shop-selector")).toBe(1);
  });

  test("SRI-08: блокирующий экран — полный AppShell, один Sidebar, один селектор", async () => {
    const b = bench();
    await renderApp(root(b), "#history/all", b.get, await confirmedShopState("9108"));
    expect(b.urls).toHaveLength(0);
    const html = b.root.innerHTML;
    expect(html).toContain('class="ds-app"');
    expect(count(html, 'class="ds-sidebar"')).toBe(1);
    expect(count(html, 'class="ds-topbar"')).toBe(1);
    expect(count(html, "ds-shop-selector")).toBe(1);
    expect(html).toContain("ds-content");
  });
});

describe("FE-4.4.3.2 SRI-09…SRI-12 — смена магазина и кэш истории", () => {
  test("SRI-09: старое содержимое истории не отображается после блокировки", async () => {
    const b = bench();
    const state = await confirmedShopState("7745");
    await renderApp(root(b), "#history/all", b.get, state);
    expect(b.root.innerHTML).toContain("Таблица истории");
    const callsBeforeBlock = b.urls.length;
    state.setInput("9108");
    await state.check();
    await renderApp(root(b), "#history/all", b.get, state);
    expect(b.urls.length).toBe(callsBeforeBlock);              // блокировка не выполняет legacy GET
    expect(b.root.innerHTML).not.toContain("Таблица истории");
    expect(b.root.innerHTML).toContain("READ_MODEL_NOT_READY");
  });

  test("SRI-10: поздний ответ старого запроса не вставляет аналитику 7745", async () => {
    let release!: (value: ApiResult<unknown>) => void;
    const pending = new Promise<ApiResult<unknown>>((resolve) => { release = resolve; });
    const urls: string[] = [];
    const get = ((path: string) => {
      urls.push(path);
      if (path.includes("/overview")) return pending;
      if (path.includes("/history/coverage")) return Promise.resolve(coverageResult());
      if (path.includes("/shadow/forecasts")) return Promise.resolve(notAvailable("SHADOW_STORE_EMPTY"));
      return Promise.resolve(historyResult());
    }) as never;
    const state = await confirmedShopState("7745");
    const b = bench();
    const run = renderApp(root(b), "#history/all", get, state);
    state.setInput("9108");                                   // магазин меняется, ответ 7745 ещё в пути
    await state.check();
    release(overviewResult());
    await run;
    // До смены магазина успел стартовать только /api/v1/overview: поздний этап загрузки не запускается.
    expect(urls.filter((url) => url.includes("/api/v1/overview"))).toHaveLength(1);
    expect(urls.filter((url) => url !== "/api/v1/overview")).toHaveLength(0);
    expect(b.root.innerHTML).toContain("READ_MODEL_NOT_READY");
    expect(b.root.innerHTML).not.toContain("Таблица истории");
    expect(b.root.innerHTML).not.toContain("Магазин 7745");
  });

  test("SRI-11: повторный history render при 9108 не использует historyCache", async () => {
    const b = bench();
    const state = await confirmedShopState("7745");
    await renderApp(root(b), "#history/all", b.get, state);
    expect(b.root.innerHTML).toContain("Таблица истории");
    const callsAfterLoad = b.urls.length;
    state.setInput("9108");
    await state.check();
    rerenderHistoryFromCache(() => { throw new Error("fallback не ожидается"); });
    expect(b.urls.length).toBe(callsAfterLoad);               // из кэша запросов не бывает
    expect(b.root.innerHTML).not.toContain("Таблица истории");
    expect(b.root.innerHTML).toContain("READ_MODEL_NOT_READY");
  });

  test("SRI-12: пагинация при 9108 не показывает legacy-данные", async () => {
    const b = bench();
    const state = await confirmedShopState("7745");
    await renderApp(root(b), "#history/all", b.get, state);
    expect(b.root.innerHTML).toContain("Таблица истории");
    state.setInput("9108");
    await state.check();

    const globals = globalThis as { Element?: unknown; document?: unknown };
    const originalElement = globals.Element;
    const originalDocument = globals.document;
    class FakeElement {
      constructor(readonly id: string) {}
      closest(): FakeElement { return this; }
    }
    globals.Element = FakeElement;
    globals.document = { getElementById: () => null };
    try {
      const handled = handleAppClick(new FakeElement("ds-page-next") as unknown as EventTarget, () => { throw new Error("fallback не ожидается"); });
      expect(handled).toBe(true);
    } finally {
      globals.Element = originalElement;
      globals.document = originalDocument;
    }
    expect(b.root.innerHTML).not.toContain("Таблица истории");
    expect(b.root.innerHTML).toContain("READ_MODEL_NOT_READY");
  });
});

describe("FE-4.4.3.2 SRI-13…SRI-15 — черновик, URL и возврат к 7745", () => {
  test("SRI-13: изменение только input при selected 7745 сохраняет legacy-доступ", async () => {
    const b = bench();
    const state = await confirmedShopState("7745");
    state.setInput("9108");                                   // черновик не является активным магазином
    expect(state.getState().selectedShopNo).toBe("7745");
    await renderApp(root(b), "#history/all", b.get, state);
    expect(b.urls.length).toBeGreaterThan(0);
    expect(b.root.innerHTML).toContain("Таблица истории");
    expect(b.root.innerHTML).toContain("Магазин 7745");
  });

  test("SRI-14: urlShopInvalid отображается через blocking renderer", async () => {
    const b = bench();
    const state = createAppShopState({ hash: "#overview?shop=12" });
    expect(state.getState().urlShopInvalid).toBe(true);
    await renderApp(root(b), "#overview", b.get, state);
    expect(b.urls).toHaveLength(0);
    expect(b.root.innerHTML).toContain("Параметр магазина в адресе некорректен");
    expect(b.root.innerHTML).toContain('role="alert"');
  });

  test("SRI-15: переход от блокировки обратно к FOUND 7745 восстанавливает обычный рендер", async () => {
    const state = await confirmedShopState("7745");
    const first = bench();
    await renderApp(root(first), "#history/all", first.get, state);
    expect(first.root.innerHTML).toContain("Таблица истории");

    state.setInput("9108");
    await state.check();
    const blocked = bench();
    await renderApp(root(blocked), "#history/all", blocked.get, state);
    expect(blocked.root.innerHTML).toContain("READ_MODEL_NOT_READY");

    state.syncFromHash("#history?shop=7745");
    await state.check();
    expect(state.getState().selectedShopNo).toBe("7745");
    const restored = bench();
    await renderApp(root(restored), "#history/all", restored.get, state);
    expect(restored.urls.length).toBeGreaterThan(0);
    expect(restored.root.innerHTML).toContain("Таблица истории");
    expect(restored.root.innerHTML).not.toContain("READ_MODEL_NOT_READY");
  });
});
