import type { ShopFieldType } from "./shop-identity";

/** Единое описание источника: имена полей и тип сравнения магазина берутся только отсюда. */
export interface SourceProfile {
  id: string;
  datasetId: number;
  shopField: string;
  timeField: string;
  shopFieldType: ShopFieldType;
}

/** Подтверждённый профиль dataset 3035 (shopno: Nullable(Int32), date_order: DateTime64(6)). */
const DARKSTORE_3035: SourceProfile = Object.freeze({
  id: "darkstore-3035",
  datasetId: 3035,
  shopField: "shopno",
  timeField: "date_order",
  shopFieldType: "integer",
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

/** Активный (единственный подтверждённый) профиль текущего контура. */
export function getActiveSourceProfile(): SourceProfile {
  return DARKSTORE_3035;
}
