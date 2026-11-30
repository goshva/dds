import { createHash } from "node:crypto";

import type { MetricProfile, TimeGrain } from "./metric-profile";
import type { SourceProfile } from "./source-profile";
import type { TimezoneStatus } from "./time-dimension";

/** Неизменяемый снимок конфигурации задания: изменение реестра профилей не меняет смысл созданного Job. */
export interface JobConfigSnapshot {
  shopNo: string;
  sourceProfileId: string;
  sourceProfileVersion: string;
  metricProfileIds: string[];
  metricProfileVersions: Record<string, string>;
  datasetId: number;
  metricName: string;
  timeField: string;
  timeGrain: TimeGrain;
  timezone: string;
  timezoneStatus: TimezoneStatus;
  from: string | null;
  to: string | null;
  queryParams: { rowLimit: number; pageSize: number };
  configVersion: string;
  idempotencyKey: string;
}

export interface SnapshotRequest {
  shopNo: string;
  from: string | null;
  to: string | null;
  timeField: string;
  timeGrain: TimeGrain;
  idempotencyKey: string;
}

/**
 * Рекурсивная стабильная сериализация: ключи сортируются на КАЖДОМ уровне,
 * поэтому вложенные metricProfileVersions и queryParams учитываются полностью.
 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
}

/** Глубокая заморозка: вложенные объекты и массивы также становятся неизменяемыми. */
export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function hashOf(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

/** Заморозка снимка до создания задания: версии профилей фиксируются на момент создания. */
export function freezeSnapshot(
  request: SnapshotRequest,
  source: SourceProfile,
  metrics: readonly MetricProfile[],
  options: { pageSize: number; rowLimit: number },
): JobConfigSnapshot {
  if (metrics.length === 0) throw new Error("SNAPSHOT_REQUIRES_METRIC");
  const identity = {
    shopNo: request.shopNo,
    sourceProfileId: source.id,
    sourceProfileVersion: source.version,
    metricProfileIds: metrics.map((metric) => metric.metricProfileId).sort(),
    metricProfileVersions: Object.fromEntries(metrics.map((metric) => [metric.metricProfileId, metric.version])),
    datasetId: source.datasetId,
    metricName: metrics[0]!.metricName,
    timeField: request.timeField,
    timeGrain: request.timeGrain,
    timezone: source.timezone,
    timezoneStatus: source.timezoneStatus,
    from: request.from,
    to: request.to,
    queryParams: { rowLimit: options.rowLimit, pageSize: options.pageSize },
  };
  return deepFreeze({ ...identity, configVersion: `ms2b2-${hashOf(identity).slice(0, 16)}`, idempotencyKey: request.idempotencyKey });
}

/** Хеш снимка: детерминирован и учитывает вложенные поля; используется для доказательства неизменяемости. */
export function snapshotHash(snapshot: JobConfigSnapshot): string {
  return hashOf(snapshot);
}

export function serializeSnapshot(snapshot: JobConfigSnapshot): string {
  return JSON.stringify(snapshot);
}

export function deserializeSnapshot(raw: string | null): JobConfigSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as JobConfigSnapshot;
    return parsed && typeof parsed === "object" && typeof parsed.configVersion === "string" ? deepFreeze(parsed) : null;
  } catch {
    return null;
  }
}
