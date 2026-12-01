import { isCalendarDate } from "./extraction-api";

export const DEFAULT_METRIC_PROFILE_ID = "qty_orders_delivered";
export const DEFAULT_HISTORY_LIMIT = 1000;
export const MAX_HISTORY_LIMIT = 5000;

export interface ReadModelQuery {
  metricProfileId: string;
  from: string | null;
  to: string | null;
  limit: number;
}

export type ReadModelQueryResult = { ok: true; value: ReadModelQuery } | { ok: false; code: string };

/** Валидация query-параметров Read Model: метрика по умолчанию объявлена явно, диапазон полуоткрытый. */
export function parseReadModelQuery(query: Record<string, string | undefined>, options: { range: boolean; limit: boolean }): ReadModelQueryResult {
  const rawMetric = query.metricProfileId;
  const metricProfileId = rawMetric === undefined || rawMetric === "" ? DEFAULT_METRIC_PROFILE_ID : String(rawMetric);
  let from: string | null = null;
  let to: string | null = null;
  if (options.range) {
    from = query.from === undefined || query.from === "" ? null : String(query.from);
    to = query.to === undefined || query.to === "" ? null : String(query.to);
    if (from !== null && !isCalendarDate(from)) return { ok: false, code: "INVALID_FROM" };
    if (to !== null && !isCalendarDate(to)) return { ok: false, code: "INVALID_TO" };
    if (from !== null && to !== null && from >= to) return { ok: false, code: "INVALID_RANGE" };
  }
  let limit = DEFAULT_HISTORY_LIMIT;
  if (options.limit && query.limit !== undefined && query.limit !== "") {
    const parsed = Number(query.limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_HISTORY_LIMIT) return { ok: false, code: "INVALID_LIMIT" };
    limit = parsed;
  }
  return { ok: true, value: { metricProfileId, from, to, limit } };
}
