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

/** Стабильная сериализация: порядок ключей фиксирован, секреты в снимок не попадают. */
function stableStringify(value: Record<string, unknown>): string {
  return JSON.stringify(value, Object.keys(value).sort());
}

function hashOf(value: unknown): string {
  return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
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
  return Object.freeze({ ...identity, configVersion: `ms2b2-${hashOf(stableStringify(identity)).slice(0, 16)}`, idempotencyKey: request.idempotencyKey });
}

/** Хеш снимка: используется для доказательства неизменяемости и для ключа идемпотентности. */
export function snapshotHash(snapshot: JobConfigSnapshot): string {
  const { configVersion, idempotencyKey, ...rest } = snapshot;
  return hashOf(stableStringify({ ...rest, configVersion, idempotencyKey }));
}

export function serializeSnapshot(snapshot: JobConfigSnapshot): string {
  return JSON.stringify(snapshot);
}

export function deserializeSnapshot(raw: string | null): JobConfigSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as JobConfigSnapshot;
    return parsed && typeof parsed === "object" && typeof parsed.configVersion === "string" ? parsed : null;
  } catch {
    return null;
  }
}
