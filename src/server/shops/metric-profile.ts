/** Реестр бизнес-метрик: только зарегистрированные метрики. SQL/expression от клиента не принимается. */
export type MetricKind = "column" | "superset_saved_metric";
export type MetricSemanticsStatus = "NOT_ASSESSED" | "PROVISIONAL" | "CONFIRMED" | "NOT_AVAILABLE";
export type CanonicalOperation = "NONE" | "SUM" | "WEIGHTED_MEAN";
export type TimeGrain = "day" | "week" | "month";

export interface MetricProfile {
  metricProfileId: string;
  datasetId: number;
  metricName: string;
  kind: MetricKind;
  unit: string;
  semanticsStatus: MetricSemanticsStatus;
  semanticsNote: string;
  allowedTimeFields: string[];
  allowedGrains: TimeGrain[];
  sourceAggregation: string;
  resultGrain: TimeGrain;
  canonicalOperation: CanonicalOperation;
  canonicalPersistenceAllowed: boolean;
  forecastEligible: boolean;
  version: string;
}

/** Зарегистрированная формула Superset; канонический источник семантики метрики. */
export const QTY_ORDERS_DELIVERED_SQL = "COUNT(DISTINCT IF(status_name = 'Успешно завершен', COALESCE(id_general, id_order), NULL))";

/** Stage 2B.2: зарегистрирована ровно одна метрика. Остальные метрики dataset 3035 не добавляются. */
const QTY_ORDERS_DELIVERED: MetricProfile = Object.freeze<MetricProfile>({
  metricProfileId: "qty_orders_delivered",
  datasetId: 3035,
  metricName: "qty_orders_delivered",
  kind: "superset_saved_metric",
  unit: "orders",
  semanticsStatus: "PROVISIONAL",
  semanticsNote: `Superset saved metric: ${QTY_ORDERS_DELIVERED_SQL}; правило атрибуции заказа к дате не подтверждено`,
  allowedTimeFields: ["date_supply"],
  allowedGrains: ["day"],
  sourceAggregation: "COUNT_DISTINCT",
  resultGrain: "day",
  canonicalOperation: "NONE",
  canonicalPersistenceAllowed: true,
  forecastEligible: false,
  version: "v1",
});

const REGISTRY: readonly MetricProfile[] = Object.freeze([QTY_ORDERS_DELIVERED]);

export function listMetricProfiles(): readonly MetricProfile[] {
  return REGISTRY;
}

export function getMetricProfile(metricProfileId: string): MetricProfile | null {
  return REGISTRY.find((profile) => profile.metricProfileId === metricProfileId) ?? null;
}

/** Разрешение набора метрик по ID; дубликаты и неизвестные ID отклоняются. */
export function resolveMetrics(ids: readonly string[]): { ok: true; metrics: MetricProfile[] } | { ok: false; code: string } {
  if (!Array.isArray(ids) || ids.length === 0) return { ok: false, code: "METRIC_PROFILE_REQUIRED" };
  const metrics: MetricProfile[] = [];
  for (const id of ids) {
    const profile = getMetricProfile(id);
    if (!profile) return { ok: false, code: "METRIC_PROFILE_NOT_FOUND" };
    if (metrics.some((metric) => metric.metricProfileId === id)) return { ok: false, code: "METRIC_PROFILE_DUPLICATE" };
    metrics.push(profile);
  }
  return { ok: true, metrics };
}

/** Метрика должна принадлежать dataset источника: кросс-датасетное чтение запрещено. */
export function resolveMetricsForSource(datasetId: number, ids: readonly string[]): { ok: true; metrics: MetricProfile[] } | { ok: false; code: string } {
  const resolved = resolveMetrics(ids);
  if (!resolved.ok) return resolved;
  if (resolved.metrics.some((metric) => metric.datasetId !== datasetId)) return { ok: false, code: "METRIC_NOT_ALLOWED_FOR_SOURCE" };
  return resolved;
}

/** Прогноз запрещён при неподтверждённой семантике (D-8). */
export function forecastEligible(metrics: readonly MetricProfile[]): boolean {
  return metrics.length > 0 && metrics.every((metric) => metric.forecastEligible && metric.semanticsStatus === "CONFIRMED");
}
