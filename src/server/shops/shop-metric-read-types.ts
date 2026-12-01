import type { CanonicalOperation, MetricSemanticsStatus } from "./metric-profile";
import type { TimezoneStatus } from "./time-dimension";

/** Контракт чтения фактических дневных данных магазина из M3-хранилища (Stage 1). */

export interface JobMetricObservationsQuery {
  runId: string;
  shopNo: string;
  metricProfileIds: string[];
  from?: string | null;
  to?: string | null;
  limit?: number;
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
  observationsCount: number;
  /** Всего строк под фильтром без LIMIT: нужно для корректного truncated/nextFrom. */
  totalObservations: number;
  truncated: boolean;
  nextFrom: string | null;
  observations: MetricObservationRow[];
  gaps: string[];
  quality: ShopMetricQualityCheck[];
}

export type MetricReadCode =
  | "INVALID_SHOPNO"
  | "INVALID_RUN_ID"
  | "METRIC_PROFILE_NOT_FOUND"
  | "JOB_NOT_FOUND"
  | "NO_DATA";

export type JobMetricObservationsResult = { ok: true; data: JobMetricObservations } | { ok: false; code: MetricReadCode };

export interface ShopMetricSeriesQuery {
  shopNo: string;
  metricProfileId: string;
  from?: string | null;
  to?: string | null;
  limit?: number;
}

/** Полный контракт серии: поля задания, snapshot, наблюдений и обязательных проверок. */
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
  observations: MetricObservationRow[];
  jobFinishedAt: string | null;
  truncated: boolean;
  nextFrom: string | null;
  gaps: string[];
  quality: ShopMetricQualityCheck[];
}

export type ShopMetricSeriesResult = { ok: true; series: ShopMetricSeries } | { ok: false; code: MetricReadCode };
