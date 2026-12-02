import type { CanonicalOperation, MetricSemanticsStatus } from "./metric-profile";
import type { TimezoneStatus } from "./time-dimension";

/** Контракт чтения фактических дневных данных магазина из M3-хранилища. */

export interface JobMetricObservationsQuery {
  runId: string;
  shopNo: string;
  metricProfileIds: string[];
  from?: string | null;
  to?: string | null;
  limit?: number;
  cursor?: string | null;
}

export interface MetricObservationRow {
  date: string;
  value: number | null;
  unit: string;
  metricProfileId: string;
  semanticsStatus: MetricSemanticsStatus;
  sourceTsMs: number | null;
  dateSource: string;
}

export interface ShopMetricQualityCheck {
  name: string;
  status: string;
  details: string | null;
}

export interface JobMetricObservations {
  runId: string;
  shopNo: string;
  metricProfileIds: string[];
  requestedFrom: string | null;
  requestedTo: string | null;
  firstDate: string | null;
  lastDate: string | null;
  /** Строк на текущей странице (историческое имя, равно pageObservationsCount). */
  observationsCount: number;
  /** Строк на текущей странице. */
  pageObservationsCount: number;
  /** Всего строк по полным фильтрам (run + shop + metric + окно), не зависит от страницы. */
  totalObservations: number;
  truncated: boolean;
  /**
   * Legacy-продолжение по дате. `null` при `truncated = true` означает, что продолжение возможно
   * только через `nextCursor` (на последней дате страницы есть ещё строки).
   */
  nextFrom: string | null;
  /** Токен продолжения; выпускается только для корректной последней даты и одной метрики. */
  nextCursor: string | null;
  observations: MetricObservationRow[];
  gaps: string[];
  quality: ShopMetricQualityCheck[];
}

export type MetricReadCode =
  | "INVALID_SHOPNO"
  | "INVALID_RUN_ID"
  | "INVALID_CURSOR"
  | "CURSOR_MISMATCH"
  | "METRIC_PROFILE_NOT_FOUND"
  | "JOB_NOT_FOUND"
  | "NO_DATA";

export type JobMetricObservationsResult = { ok: true; data: JobMetricObservations } | { ok: false; code: MetricReadCode };

export interface ShopMetricSeriesQuery {
  shopNo: string;
  metricProfileId: string;
  /** Фиксация запуска: продолжение страниц не должно переключаться на другой runId. */
  runId?: string | null;
  /** Курсор продолжения: фиксирует runId, магазин, метрику, окно и позицию. */
  cursor?: string | null;
  from?: string | null;
  to?: string | null;
  limit?: number;
}

export interface ShopMetricSeries {
  shopNo: string;
  runId: string;
  jobStatus: string;
  jobKind: string;
  datasetId: number | null;
  metricProfileId: string;
  metricName: string;
  unit: string;
  semanticsStatus: MetricSemanticsStatus;
  canonicalOperation: CanonicalOperation;
  forecastEligible: boolean;
  timeField: string | null;
  timeGrain: string | null;
  timezone: string | null;
  timezoneStatus: TimezoneStatus;
  configVersion: string | null;
  requestedFrom: string | null;
  requestedTo: string | null;
  firstDate: string | null;
  lastDate: string | null;
  observationsCount: number;
  pageObservationsCount: number;
  totalObservations: number;
  observations: MetricObservationRow[];
  jobFinishedAt: string | null;
  truncated: boolean;
  nextFrom: string | null;
  nextCursor: string | null;
  gaps: string[];
  quality: ShopMetricQualityCheck[];
}

export type ShopMetricSeriesResult = { ok: true; series: ShopMetricSeries } | { ok: false; code: MetricReadCode };

/** Сводка всей серии выбранного запуска: не зависит от page limit. */
export interface ShopMetricSummary {
  shopNo: string;
  runId: string;
  jobStatus: string;
  jobKind: string;
  datasetId: number | null;
  metricProfileId: string;
  metricName: string;
  unit: string;
  semanticsStatus: MetricSemanticsStatus;
  canonicalOperation: CanonicalOperation;
  forecastEligible: boolean;
  timeField: string | null;
  timeGrain: string | null;
  timezone: string | null;
  timezoneStatus: TimezoneStatus;
  configVersion: string | null;
  requestedFrom: string | null;
  requestedTo: string | null;
  firstDate: string | null;
  lastDate: string | null;
  /** Общее количество наблюдений серии. */
  observationsCount: number;
  totalObservations: number;
  lastObservation: MetricObservationRow | null;
  jobFinishedAt: string | null;
  quality: ShopMetricQualityCheck[];
}

export type ShopMetricSummaryResult = { ok: true; summary: ShopMetricSummary } | { ok: false; code: MetricReadCode };
