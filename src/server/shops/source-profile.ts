import type { ShopFieldType } from "./shop-identity";
import type { TimeGrain } from "./metric-profile";
import type { TimeFieldStatus, TimezoneStatus } from "./time-dimension";

/** Единое описание источника: имена полей, временные возможности и версия берутся только отсюда. */
export interface SourceProfile {
  id: string;
  datasetId: number;
  sourceName: string;
  shopField: string;
  shopFieldType: ShopFieldType;
  /** Legacy-поле колоночного контура; не подменяет dailyTimeField. */
  timeField: string;
  defaultTimeField: string;
  dailyTimeField: string;
  supportedTimeFields: string[];
  timeFieldStatus: Record<string, TimeFieldStatus>;
  supportedGrains: TimeGrain[];
  timezone: string;
  timezoneStatus: TimezoneStatus;
  metricProfileIds: string[];
  version: string;
}

/** Подтверждённый профиль dataset 3035 (shopno: Nullable(Int32)); date_supply — дневной пилот (D-2). */
const DARKSTORE_3035: SourceProfile = Object.freeze<SourceProfile>({
  id: "darkstore-3035",
  datasetId: 3035,
  sourceName: "mart_mixed.darkstore_time_click",
  shopField: "shopno",
  shopFieldType: "integer",
  timeField: "date_order",
  defaultTimeField: "date_order",
  dailyTimeField: "date_supply",
  supportedTimeFields: ["date_order", "date_supply"],
  timeFieldStatus: { date_order: "TECHNICALLY_SUPPORTED", date_supply: "DAILY_GRAIN_VERIFIED" },
  supportedGrains: ["day"],
  timezone: "Europe/Moscow",
  timezoneStatus: "ASSUMED",
  metricProfileIds: ["qty_orders_delivered"],
  version: "v1",
});

/** Registry профилей: дубликаты datasetId не допускаются. */
const REGISTRY: readonly SourceProfile[] = Object.freeze([DARKSTORE_3035]);

/** Профили только для чтения: вызывающий код не может изменить конфигурацию источника. */
export function listSourceProfiles(): readonly SourceProfile[] {
  return REGISTRY;
}

/** Профиль по datasetId. Неизвестный или некорректный dataset — null (fallback на 3035 запрещён). */
export function getProfileByDatasetId(datasetId: number): SourceProfile | null {
  if (!Number.isSafeInteger(datasetId) || datasetId <= 0) return null;
  return REGISTRY.find((profile) => profile.datasetId === datasetId) ?? null;
}

/** Профиль по стабильному id: используется API Saved Metric вместо datasetId от клиента. */
export function getProfileById(profileId: string): SourceProfile | null {
  return REGISTRY.find((profile) => profile.id === profileId) ?? null;
}

/** Активный (единственный подтверждённый) профиль текущего контура. */
export function getActiveSourceProfile(): SourceProfile {
  return DARKSTORE_3035;
}
