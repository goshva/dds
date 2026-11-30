/**
 * FE-4.4.3.2: dispatch существующих страниц (кроме ветки Forecast) вынесен из `app-render.ts`.
 *
 * Здесь только загрузка источников и построение содержимого; решение о доступе к аналитике
 * принимает Guard в `app-render.ts`, а запись DOM остаётся за переданным `render`.
 */
import { errorState, type TrustedHtml } from "./components";
import { api } from "./api/client";
import type { ApiResult } from "./api/client";
import { block, loadResult } from "./app-result";
import type { SourceStatus } from "./app-shell";
import { dataQualityPage } from "./pages/data-quality";
import { historyEmpty, historyPage, type CoverageDto, type HistoryDto } from "./pages/history";
import { overviewPage, type OverviewView } from "./pages/overview";
import { provenancePage } from "./pages/provenance";
import { forecastQualityPage, type QualityDto } from "./pages/forecast-quality";
import { forecastDiagnosticsInvalid, forecastDiagnosticsLoading, forecastDiagnosticsPage, type ForecastErrorsDto } from "./pages/forecast-diagnostics";
import { diagnosticsParams, forecastParams, rangeToQuery, type PageKey, type Route } from "./routing";

export interface Overview extends OverviewView {
  shadow: { snapshots: number; pending: number; reconciled: number; fallbacks: number; invalids: number; candidate: string; baseline: string; horizons: number[]; available: boolean };
  replay: { snapshots: number; available: boolean };
}
export interface ShadowForecasts { totals: { snapshots: number; pending: number; reconciled: number }; errorsByMode: { shadow: number; replay: number; unknown: number }; manifestStatus: string; items: Array<{ mode: string; modelId: string; horizon: number; originDate: string; targetDate: string; forecastValue: number | null; status: string }> }

/** Форма записи кэша истории: состоянием владеет `app-render.ts`. */
export interface HistoryCacheEntry {
  history: HistoryDto;
  coverage: CoverageDto | null;
  range: string;
  from: string;
  to: string;
  sourceStatus: SourceStatus;
}

export interface CommonRenderInput {
  route: Route;
  page: PageKey;
  get: typeof api.get;
  overview: ApiResult<Overview>;
  updatedAt: string | null;
  sourceStatus: SourceStatus;
  /** Индекс страницы истории на момент рендера (кэш может его сбросить через `onHistory`). */
  historyPageIndex: number;
  /** Запись кэша истории; возвращает фактический индекс после возможного сброса пагинации. */
  onHistory: (entry: HistoryCacheEntry) => number;
  /** Единственная точка записи DOM: контент + метаданные Topbar. */
  render: (content: TrustedHtml, updatedAt: string | null, sourceStatus: SourceStatus) => void;
}

/** Загрузка и отрисовка не-Forecast страницы: источники независимы, сбой одного не блокирует другой. */
export async function renderCommonPage(input: CommonRenderInput): Promise<void> {
  const { route, page, get, overview, updatedAt, sourceStatus, historyPageIndex, onHistory, render } = input;

  if (page === "forecast-quality") {
    const { mode, horizon } = forecastParams(route);
    const quality = await loadResult(get<QualityDto>("/api/v1/forecasts/quality", { mode, horizon }));
    render(block(quality, () => forecastQualityPage({ data: (quality as { data: QualityDto }).data, mode, horizon })), updatedAt, sourceStatus);
    return;
  }

  if (page === "forecast-diagnostics") {
    const { mode, horizon, invalid } = diagnosticsParams(route);
    if (invalid) { render(forecastDiagnosticsInvalid(route.range, route.from), updatedAt, "NOT_AVAILABLE"); return; }
    render(forecastDiagnosticsLoading(), updatedAt, sourceStatus);
    const [quality, errors] = await Promise.all([
      loadResult(get<QualityDto>("/api/v1/forecasts/quality", { mode, horizon })),
      loadResult(get<ForecastErrorsDto>("/api/v1/forecasts/errors", { mode })),
    ]);
    const generatedAt =
      quality.status === "ok" || quality.status === "not_available"
        ? quality.meta.generatedAt
        : errors.status === "ok" || errors.status === "not_available"
          ? errors.meta.generatedAt
          : updatedAt;
    render(forecastDiagnosticsPage({ mode, horizon, quality, errors, generatedAt }), updatedAt, sourceStatus);
    return;
  }

  const lastDate = overview.status === "ok" ? overview.data.history.lastDate : null;
  const query = rangeToQuery(route.range, route.from, route.to, lastDate);
  if (query.error) {
    render(errorState({ title: "Некорректный диапазон", detail: query.error, code: "INVALID_RANGE" }), null, "PARTIAL");
    return;
  }

  // B1: shadow-запрос только для Overview. B3: при range === "all" полный ряд совпадает с history.
  const [history, coverage, fullHistoryResult, shadowResult] = await Promise.all([
    loadResult(get<HistoryDto>("/api/v1/history", { limit: 1000, from: query.from, to: query.to })),
    loadResult(get<CoverageDto>("/api/v1/history/coverage")),
    route.range === "all" ? Promise.resolve(null) : loadResult(get<HistoryDto>("/api/v1/history", { limit: 1000 })),
    page === "overview" ? loadResult(get<ShadowForecasts>("/api/v1/shadow/forecasts", { limit: 20 })) : Promise.resolve(null),
  ]);
  const fullHistory = fullHistoryResult ?? history;
  const shadowForOverview: ApiResult<ShadowForecasts> = shadowResult ?? { status: "not_available", data: null, meta: { generatedAt: "", source: "shadow_jsonl", readOnly: true, reason: "SHADOW_NOT_LOADED" } };

  if (page === "history") {
    const content = block(history, () => {
      const data = (history as { data: HistoryDto }).data;
      const cov = coverage.status === "ok" ? (coverage as { data: CoverageDto }).data : null;
      // B4: пустой успешный ответ тоже кэшируется — иначе rerender из кэша
      // уходит в fallback и теряет статус источника.
      const pageIndex = onHistory({ history: data, coverage: cov, range: route.range, from: route.from, to: route.to, sourceStatus });
      if (!data.returnedPoints) return historyEmpty();
      return historyPage({ history: data, coverage: cov, activeRange: route.range, from: route.from, to: route.to, page: pageIndex });
    });
    render(content, updatedAt, sourceStatus);
    return;
  }

  if (page === "quality") {
    render(block(coverage, () => {
      const cov = (coverage as { data: CoverageDto }).data;
      const points = fullHistory.status === "ok" ? (fullHistory as { data: HistoryDto }).data.points : [];
      return dataQualityPage({ coverage: cov, points });
    }), updatedAt, sourceStatus);
    return;
  }

  if (page === "provenance") {
    render(block(overview, () => provenancePage((overview as { data: Overview }).data)), updatedAt, sourceStatus);
    return;
  }

  render(block(overview, () => overviewPage((overview as { data: Overview }).data, history, shadowForOverview)), updatedAt, sourceStatus);
}
