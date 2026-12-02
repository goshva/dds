/** Разбор дневной метки Chart API: числовая полночь UTC либо строковая bucket-дата. */

import { isCalendarDate } from "./calendar-date";

/** Метка не соответствует подтверждённому формату: обработка останавливается (fail closed). */
export class SavedMetricTimestampError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = "SavedMetricTimestampError"; this.code = code; }
}

export type DailyBucketSource = "bucket_label" | "chart_epoch_utc_midnight" | "missing" | "invalid" | "ambiguous_time" | "ambiguous_zone" | "out_of_period";
export interface DailyBucketPeriod { from: string | null; to: string | null }
export interface DailyBucket { date: string | null; tsMs: number | null; source: DailyBucketSource }

function withinPeriod(date: string, tsMs: number | null, source: DailyBucketSource, period: DailyBucketPeriod): DailyBucket {
  if (period.from && date < period.from) return { date: null, tsMs, source: "out_of_period" };
  if (period.to && date >= period.to) return { date: null, tsMs, source: "out_of_period" };
  return { date, tsMs, source };
}

/** Числовая метка: принимается только целый ms-timestamp ровно на 00:00:00.000 UTC внутри периода. */
function parseEpochMidnight(value: number, period: DailyBucketPeriod): DailyBucket {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return { date: null, tsMs: null, source: "invalid" };
  if (value < 1e12) return { date: null, tsMs: null, source: "invalid" }; // секунды вместо миллисекунд
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { date: null, tsMs: null, source: "invalid" };
  if (date.getUTCHours() !== 0 || date.getUTCMinutes() !== 0 || date.getUTCSeconds() !== 0 || date.getUTCMilliseconds() !== 0) {
    return { date: null, tsMs: value, source: "ambiguous_time" };
  }
  return withinPeriod(date.toISOString().slice(0, 10), value, "chart_epoch_utc_midnight", period);
}

/** Строковая метка: принимается календарно корректная дата без времени либо ISO-полночь UTC. */
function parseBucketLabel(text: string, period: DailyBucketPeriod): DailyBucket {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) return isCalendarDate(dateOnly[0]!) ? withinPeriod(dateOnly[0]!, null, "bucket_label", period) : { date: null, tsMs: null, source: "invalid" };
  const iso = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  if (!iso) return { date: null, tsMs: null, source: "invalid" };
  const [, date, hours, minutes, seconds = "00", zone] = iso;
  if (!isCalendarDate(date!)) return { date: null, tsMs: null, source: "invalid" };
  if (hours !== "00" || minutes !== "00" || seconds !== "00") return { date: null, tsMs: null, source: "ambiguous_time" };
  if (zone !== undefined && zone !== "Z" && !/^[+-]00:?00$/.test(zone)) return { date: null, tsMs: null, source: "ambiguous_zone" };
  const ms = Date.parse(zone ? text : `${date}T00:00:00Z`);
  return withinPeriod(date!, Number.isNaN(ms) ? null : ms, "bucket_label", period);
}

/**
 * Числовая метка преобразуется в календарную дату только при точном соответствии
 * исследованному формату (ms, полночь UTC, внутри периода). Таймзона ClickHouse не утверждается.
 */
export function parseDailyBucket(value: unknown, period: DailyBucketPeriod = { from: null, to: null }): DailyBucket {
  if (value === null || value === undefined || value === "") return { date: null, tsMs: null, source: "missing" };
  if (typeof value === "number") return parseEpochMidnight(value, period);
  if (typeof value !== "string") return { date: null, tsMs: null, source: "invalid" };
  return parseBucketLabel(value.trim(), period);
}
