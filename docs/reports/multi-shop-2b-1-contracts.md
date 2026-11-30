# MULTI-SHOP-2B.1 — СПЕЦИФИКАЦИЯ КОНТРАКТОВ

**Дата:** 2026-11-30 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `3876b3082f9507c07639a6852626553be41c535e`
**Режим:** проектирование. TypeScript-интерфейсы ниже — документация, не production-код.

Все примеры используют магазины 7745 и 9108; значения иллюстративные, не реальные данные.

---

## 1. Shop Identity

**Назначение:** единственная точка нормализации и сравнения ShopNo.

```ts
type ShopNo = string & { readonly __brand: "ShopNo" }; // 1..12 цифр, без ведущих нулей
type ShopFieldType = "integer" | "string";

function normalizeShopNo(raw: unknown): ShopNo | null;
function toSourceShopNo(shopNo: ShopNo, type: ShopFieldType): number | string | null;
function matchesShopNo(actual: unknown, expected: ShopNo, type: ShopFieldType): boolean;
```

**Инварианты:**
- `normalizeShopNo` возвращает `null` для пустых/нечисловых/длиннее 12 цифр.
- `toSourceShopNo` для `integer` возвращает `null`, если ShopNo имеет ведущий ноль.
- `matchesShopNo` сравнивает с учётом типа поля (`"7745"` vs `7745`).

**Ошибки:** `INVALID_SHOP_NO`, `SHOP_NO_NOT_REPRESENTABLE_IN_PROFILE`.

**Пример:** `normalizeShopNo("7745") → "7745"`; `toSourceShopNo("7745", "integer") → 7745`; `toSourceShopNo("09108", "integer") → null`.

---

## 2. Source Profile

**Назначение:** описание доверенного источника Superset и его возможностей.

```ts
interface SourceProfile {
  id: string;                       // "darkstore-3035"
  datasetId: number;                // 3035
  sourceName: string;               // "mart_mixed.darkstore_3035"
  shopField: string;                // "shopno"
  shopFieldType: ShopFieldType;     // "integer"
  defaultTimeField: string;         // "date_order"
  dailyTimeField: string;           // "date_supply"
  supportedTimeFields: string[];    // ["date_order","date_supply","date_supply_double",...]
  supportedGrains: TimeGrain[];     // ["day","week","month"]
  metricProfileIds: string[];       // ["qty_orders_delivered", ...]
  timezone: string;                 // "Europe/Moscow"
  enabled: boolean;
  version: string;                  // "v1"
}
```

**Инварианты:**
- `datasetId` уникален среди включённых профилей.
- `defaultTimeField` и `dailyTimeField` ∈ `supportedTimeFields`.
- `dailyTimeField` обязателен, если `supportedGrains` включает `"day"`.
- `shopField` и `shopFieldType` неизменяемы без новой версии профиля.

**Валидация:** `datasetId > 0`; `supportedGrains.length > 0`; `timezone` — IANA.

**Ошибки:** `SOURCE_PROFILE_NOT_FOUND`, `SOURCE_PROFILE_DISABLED`, `TIME_FIELD_NOT_SUPPORTED`, `GRAIN_NOT_SUPPORTED`.

**Пример:** `darkstore-3035`: `defaultTimeField="date_order"`, `dailyTimeField="date_supply"`, `supportedGrains=["day"]`.

---

## 3. Metric Profile

**Назначение:** доверенное описание метрики, её семантики и допустимых способов чтения.

```ts
type MetricKind = "column" | "superset_saved_metric";
type MetricSemanticsStatus = "PROVISIONAL" | "CONFIRMED" | "NOT_CONFIRMED" | "NOT_VERIFIED";

interface MetricProfile {
  id: string;                       // "qty_orders_delivered"
  displayName: string;              // "Доставленные заказы"
  kind: MetricKind;                 // "superset_saved_metric"
  datasetId: number;                // 3035
  metricName: string;               // "qty_orders_delivered"
  savedMetricId?: number;           // если подтверждён
  unit: string;                     // "orders"
  aggregation: "SUM" | "COUNT" | "RATIO";
  allowedTimeFields: string[];      // ["date_supply"]
  allowedGrains: TimeGrain[];       // ["day"]
  semanticsStatus: MetricSemanticsStatus;
  semanticsNote: string;            // "SQL: ...; атрибуция не подтверждена"
  canonicalEligible: boolean;       // true → может попасть в canonical
  version: string;
}
```

**Инварианты:**
- `kind="superset_saved_metric"` ⇒ `metricName` непустой и принадлежит реестру.
- `semanticsStatus="CONFIRMED"` ⇒ `semanticsNote` содержит ссылку на подтверждающий документ.
- `canonicalEligible=true` ⇒ `semanticsStatus ∈ {"PROVISIONAL","CONFIRMED"}`.
- Метрика не может быть прочитана, если `allowedTimeFields` не пересекается с профилем источника.

**Безопасность:** SQL/выражение saved metric **не** принимается от клиента; только `id` из реестра.

**Ошибки:** `METRIC_PROFILE_NOT_FOUND`, `METRIC_NOT_ALLOWED_FOR_SOURCE`, `METRIC_TIME_FIELD_MISMATCH`, `METRIC_SEMANTICS_NOT_CONFIRMED`.

**Пример:** `qty_orders_delivered` — `kind="superset_saved_metric"`, `semanticsStatus="PROVISIONAL"`, `allowedTimeFields=["date_supply"]`, `allowedGrains=["day"]`.

---

## 4. Forecast Profile

**Назначение:** описание пригодности данных к прогнозированию; не влияет на извлечение фактов.

```ts
interface ForecastProfile {
  id: string;
  metricProfileId: string;
  minHistoryDays: number;
  maxGapDays: number;
  allowedGrains: TimeGrain[];
  model: string;                    // "replay" | "shadow" | ...
  enabled: boolean;
  version: string;
}
```

**Инварианты:** `enabled=true` требует `MetricProfile.semanticsStatus="CONFIRMED"`; `minHistoryDays > 0`; `allowedGrains ⊆ MetricProfile.allowedGrains`.

**Ошибки:** `FORECAST_PROFILE_NOT_FOUND`, `FORECAST_SEMANTICS_NOT_CONFIRMED`, `FORECAST_INSUFFICIENT_HISTORY`.

**Пример:** для 7745 `enabled=true`; для 9108 `enabled=false` до подтверждения семантики.

---

## 5. Extraction Job

**Назначение:** единица работы по извлечению данных.

```ts
interface ExtractionJobRequest {
  shopNo: ShopNo;
  sourceProfileId: string;
  metricProfileIds: string[];
  from: string;                     // ISO date, inclusive
  to: string;                       // ISO date, exclusive
  timeField: string;
  timeGrain: TimeGrain;
  pageSize?: number;
  idempotencyKey?: string;
}

interface ExtractionJob {
  id: string;
  request: ExtractionJobRequest;
  configVersion: string;
  status: JobStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  pages: number;
  rowsReceived: number;
  observations: number;
  foreignRecords: number;
  qualityReportId: string | null;
  error: string | null;
}
```

**Валидация:** `from < to`; `to - from ≤ 366` дней; `timeField ∈ SourceProfile.supportedTimeFields`; `timeGrain ∈ SourceProfile.supportedGrains ∩ MetricProfile.allowedGrains`; `metricProfileIds ⊆ SourceProfile.metricProfileIds`.

**Инварианты:** `shopNo` обязателен; `datasetId` **не** принимается от клиента (берётся из профиля); `idempotencyKey` уникален в пределах `(shopNo, sourceProfileId, metricProfileIds, from, to, timeField, timeGrain, configVersion)`.

**Ошибки:** `INVALID_JOB_REQUEST`, `JOB_ALREADY_ACTIVE`, `JOB_IDEMPOTENCY_CONFLICT`, `METRIC_NOT_ALLOWED_FOR_SOURCE`, `TIME_FIELD_NOT_SUPPORTED`.

**Пример:** `{shopNo:"9108", sourceProfileId:"darkstore-3035", metricProfileIds:["qty_orders_delivered"], from:"2026-11-23", to:"2026-11-30", timeField:"date_supply", timeGrain:"day"}`.

---

## 6. Superset Saved Metric

**Назначение:** безопасное чтение saved metric через Chart API.

```ts
interface SavedMetricRef {
  metricName: string;               // "qty_orders_delivered"
  metricId?: number;                // если найден и стабилен
  datasetId: number;
}

interface ChartQuery {
  datasetId: number;
  metric: SavedMetricRef;
  timeField: string;
  timeGrain: "day" | "week" | "month";
  from: string;
  to: string;
  shopField: string;
  shopValue: number | string;
  groupBy: string[];                // ["shopno"] для изоляции
}
```

**Правила построения запроса:** `expressionType` не используется для saved metric; `metric` передаётся как сохранённое имя; `groupBy` включает `shopField` для проверки изоляции; `extras.time_grain_sqla` задаётся по `timeGrain`.

**Валидация ответа:** `result[0].data` — массив; каждая строка содержит `shopField`; `matchesShopNo` для всех строк; `status` не `failed`; `error` отсутствует.

**Ошибки:** `UNKNOWN_METRIC`, `METRIC_NOT_FOUND`, `INVALID_RESPONSE`, `ISOLATION_VIOLATION`.

**Примечание:** numeric `savedMetricId` в `datasets.detail.json` не подтверждён как стабильный ключ; до подтверждения использовать `metricName` + `datasetId`.

---

## 7. Time Dimension

**Назначение:** формализация временного поля и гранулярности.

```ts
type TimeGrain = "day" | "week" | "month";
type TimeFieldKind = "event" | "business_date";

interface TimeDimension {
  field: string;                    // "date_supply"
  kind: TimeFieldKind;              // "business_date"
  grain: TimeGrain;                 // "day"
  timezone: string;                 // "Europe/Moscow"
  nullPolicy: "reject" | "bucket_unknown";
  supported: boolean;
}
```

**Инварианты:** `grain="day"` требует `kind="business_date"`; `nullPolicy="reject"` запрещает NULL-метки; `timezone` — IANA.

**Правила:** `date_order` — `event`, `grain` любой; `date_supply` — `business_date`, `grain="day"` (подтверждено Stage 2A для 9108). `date_supply_double` — `business_date`, но не подтверждён.

**Ошибки:** `TIME_FIELD_NOT_SUPPORTED`, `GRAIN_NOT_SUPPORTED`, `NULL_TIME_VALUE`, `TIMEZONE_MISMATCH`.

---

## 8. Canonical Dataset

**Назначение:** канонический дневной ряд для магазина и метрики.

```ts
interface CanonicalDataset {
  shopNo: ShopNo;
  metricProfileId: string;
  sourceProfileId: string;
  timeField: string;
  timezone: string;
  rows: CanonicalRow[];
  provenance: CanonicalProvenance;
}

interface CanonicalRow {
  date: string;                     // YYYY-MM-DD
  value: number | null;
  unit: string;
  observationHash: string;
}

interface CanonicalProvenance {
  jobId: string;
  configVersion: string;
  metricProfileVersion: string;
  sourceProfileVersion: string;
  generatedAt: string;
  sourceDatasetId: number;
  sourceSliceId?: number;
}
```

**Инварианты:** `rows` уникальны по `date`; `date` — календарная дата; `value` — число или `null`; `observationHash` воспроизводим.

**Ошибки:** `CANONICAL_DUPLICATE_DATES`, `CANONICAL_INVALID_DATE`, `CANONICAL_EMPTY`.

**Формат хранения:** CSV `data/processed/forecasting/<shopNo>/canonical_daily_<metric>.csv` с колонками `date,value,unit,observation_hash`; альтернатива — SQLite-таблица (решение открыто).

---

## 9. Quality Report

**Назначение:** доказательства полноты и изоляции.

```ts
interface QualityReport {
  jobId: string;
  shopNo: ShopNo;
  checks: QualityCheck[];
  verdict: "PASS" | "PASS_WITH_LIMITATIONS" | "FAIL";
  foreignRecords: number;
  duplicateDates: number;
  nullDates: number;
  calendarGaps: number;
  paginationComplete: boolean;
  countsMatch: boolean;
}

interface QualityCheck {
  name: string;
  passed: boolean;
  details: string;
}
```

**Инварианты:** `verdict="PASS"` требует `foreignRecords=0`, `duplicateDates=0`, `paginationComplete=true`, `countsMatch=true`.

**Ошибки:** `QUALITY_FAILED`, `MIXED_DATA`, `DUPLICATE_DATES`, `CALENDAR_GAP`.

---

## 10. Read Model

**Назначение:** shop-scoped чтение canonical/агрегатов.

```ts
interface ReadModelQuery {
  shopNo: ShopNo;
  metricProfileId: string;
  from: string;
  to: string;
  timeGrain: TimeGrain;
}

interface ReadModelResponse {
  shopNo: ShopNo;
  metricProfileId: string;
  rows: Array<{ date: string; value: number | null }>;
  meta: { generatedAt: string; source: string; semanticsStatus: MetricSemanticsStatus; capabilities: Capabilities };
}
```

**Инварианты:** `shopNo` обязателен; `meta.semanticsStatus` пробрасывается; `capabilities` отражает реальную готовность.

**Ошибки:** `SHOP_NOT_FOUND`, `READ_MODEL_NOT_READY`, `METRIC_NOT_AVAILABLE`.

---

## 11. Capabilities

**Назначение:** единый ответ о готовности магазина.

```ts
interface Capabilities {
  shopNo: ShopNo;
  sourceAvailability: "AVAILABLE" | "UNAVAILABLE" | "UNKNOWN";
  metrics: Array<{
    metricProfileId: string;
    semanticsStatus: MetricSemanticsStatus;
    dataReadiness: "NOT_COLLECTED" | "COLLECTING" | "PARTIAL" | "READY" | "FAILED";
    forecastReadiness: "NOT_CONFIGURED" | "NOT_READY" | "READY";
  }>;
  canonicalAvailable: boolean;
  forecastAvailable: boolean;
}
```

**Инварианты:** `canonicalAvailable=true` ⇒ хотя бы одна метрика `dataReadiness="READY"`; `forecastAvailable=true` ⇒ `forecastReadiness="READY"` и `semanticsStatus="CONFIRMED"`; запрещено выводить `READY` при `semanticsStatus="NOT_CONFIRMED"`.

**Ошибки:** `CAPABILITIES_UNAVAILABLE`.

---

## 12. Сводная таблица ошибок

| Код | Слой | HTTP |
|---|---|---|
| `INVALID_SHOP_NO` | Identity | 400 |
| `SOURCE_PROFILE_NOT_FOUND` | Profile | 404 |
| `METRIC_PROFILE_NOT_FOUND` | Profile | 404 |
| `METRIC_NOT_ALLOWED_FOR_SOURCE` | Profile | 400 |
| `TIME_FIELD_NOT_SUPPORTED` | Profile | 400 |
| `GRAIN_NOT_SUPPORTED` | Profile | 400 |
| `JOB_ALREADY_ACTIVE` | Runner | 409 |
| `JOB_IDEMPOTENCY_CONFLICT` | Runner | 409 |
| `UNKNOWN_METRIC` | Adapter | 422 |
| `ISOLATION_VIOLATION` | Quality | 422 |
| `MIXED_DATA` | Quality | 422 |
| `READ_MODEL_NOT_READY` | Read Model | 409 |
| `FORECAST_SEMANTICS_NOT_CONFIRMED` | Forecast | 409 |
