# MULTI-SHOP-2B.1 — СПЕЦИФИКАЦИЯ КОНТРАКТОВ

**Дата:** 2026-11-30 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `1c1fdf79a882b971594d5894128b8a9ddcc3a5a7`
**Режим:** проектирование. TypeScript-интерфейсы ниже — документация, не production-код.
**Статус:** гармонизировано в Stage 2B.1.1; решения D-1…D-8 учтены как утверждённые.

Все примеры используют магазины 7745 и 9108; значения иллюстративные.

---

## 1. Shop Identity

**Назначение:** единственная точка нормализации и сравнения ShopNo.

```ts
type ShopNo = string & { readonly __brand: "ShopNo" }; // 3..6 цифр
type ShopFieldType = "integer" | "string";

function normalizeShopNo(raw: unknown): ShopNo | null;
function toSourceShopNo(shopNo: ShopNo, type: ShopFieldType): number | string | null;
function matchesShopNo(actual: unknown, expected: ShopNo, type: ShopFieldType): boolean;
```

**Инварианты:** `normalizeShopNo` возвращает `null` для нечисловых/неверной длины; `toSourceShopNo` для `integer` → `null` при ведущем нуле; `matchesShopNo` сравнивает с учётом типа.

**Ошибки:** `INVALID_SHOPNO`, `INVALID_SHOPNO_FOR_PROFILE`.

**Пример:** `normalizeShopNo("7745") → "7745"`; `toSourceShopNo("7745","integer") → 7745`.

---

## 2. Source Profile

**Назначение:** доверенное описание источника Superset и его возможностей.

```ts
interface SourceProfile {
  id: string;                          // "darkstore-3035"
  datasetId: number;                   // 3035
  sourceName: string;                  // "mart_mixed.darkstore_time_click"
  shopField: string;                   // "shopno"
  shopFieldType: ShopFieldType;        // "integer"
  defaultTimeField: string;            // "date_order" — отдельное измерение
  dailyTimeField: string;              // "date_supply" — дневной пилот (D-2)
  supportedTimeFields: string[];       // подтверждённый/помеченный набор
  timeFieldStatus: Record<string, TimeFieldStatus>;
  supportedGrains: TimeGrain[];        // пилот: ["day"]
  timezone: string;                    // "Europe/Moscow"
  timezoneStatus: TimezoneStatus;      // "ASSUMED" (D-3)
  metricProfileIds: string[];          // ["qty_orders_delivered"]
  version: string;                     // "v1"
}
```

**Инварианты:**
- `defaultTimeField ≠ dailyTimeField` (не подменять одно другим).
- `defaultTimeField`, `dailyTimeField` ∈ `supportedTimeFields`.
- `supportedGrains` содержит `"day"` только если `dailyTimeField` определён.
- `timezoneStatus ≠ "CONFIRMED"` ⇒ `timezone` не используется для сдвига календарных границ (D-3).
- Неподтверждённые временные поля имеют `timeFieldStatus ∈ {"NOT_ASSESSED","TECHNICALLY_SUPPORTED"}`.

**Текущее (`darkstore-3035`):** `dailyTimeField="date_supply"` (`DAILY_GRAIN_VERIFIED`), `defaultTimeField="date_order"` (`TECHNICALLY_SUPPORTED`), `supportedGrains=["day"]`, `timezoneStatus="ASSUMED"`, `version="v1"`.

**Ошибки:** `SOURCE_PROFILE_NOT_FOUND`, `TIME_FIELD_NOT_SUPPORTED`, `GRAIN_NOT_SUPPORTED`.

---

## 3. Metric Profile

**Назначение:** доверенное описание метрики. В Stage 2B.2 регистрируется **только** `qty_orders_delivered` (D-6).

```ts
type MetricKind = "column" | "superset_saved_metric";
type CanonicalOperation = "NONE" | "SUM" | "WEIGHTED_MEAN";

interface MetricProfile {
  metricProfileId: string;             // "qty_orders_delivered"
  datasetId: number;                   // 3035
  metricName: string;                  // "qty_orders_delivered"
  kind: MetricKind;                    // "superset_saved_metric"
  unit: string;                        // "orders"
  semanticsStatus: MetricSemanticsStatus; // "PROVISIONAL" (D-1)
  semanticsNote: string;               // SQL + "атрибуция не подтверждена"
  allowedTimeFields: string[];         // ["date_supply"]
  allowedGrains: TimeGrain[];          // ["day"]
  sourceAggregation: string;           // "COUNT_DISTINCT" (выполняет Superset)
  resultGrain: TimeGrain;              // "day"
  canonicalOperation: CanonicalOperation; // "NONE" (критично, §4.5)
  analysisAggregationAllowed: "SUM_ACROSS_DISJOINT_DAYS" | "NONE";
  canonicalPersistenceAllowed: boolean;   // true — фактические данные можно сохранять
  forecastEligible: boolean;              // false при PROVISIONAL (D-8)
  version: string;                     // "v1"
}
```

**Инварианты:**
- `kind="superset_saved_metric"` ⇒ идентификация по `datasetId + metricName`; numeric ID не обязателен.
- `semanticsStatus="CONFIRMED"` ⇒ `semanticsNote` содержит ссылку на подтверждающий документ.
- `forecastEligible=true` ⇒ `semanticsStatus="CONFIRMED"` (D-8).
- `canonicalPersistenceAllowed=true` допускается при `PROVISIONAL` (факты сохранять можно), но **не** даёт `forecastEligible`.
- `canonicalOperation="NONE"` обязателен для `resultGrain="day"` saved metric (нет повторного суммирования).

**Отличие от прежней версии:** `canonicalEligible` удалён как неоднозначный; вместо него — `canonicalPersistenceAllowed` и `forecastEligible`.

**Безопасность:** SQL/expression saved metric не принимается от клиента; только `metricProfileId` из реестра.

**Ошибки:** `METRIC_PROFILE_NOT_FOUND`, `METRIC_NOT_ALLOWED_FOR_SOURCE`, `METRIC_TIME_FIELD_MISMATCH`, `METRIC_SEMANTICS_NOT_CONFIRMED`.

---

## 4. Forecast Profile

**Назначение:** описание пригодности данных к прогнозированию.

```ts
interface ForecastProfile {
  id: string;
  metricProfileId: string;
  minHistoryDays: number | null;       // значение не утверждено (D-4)
  maxGapDays: number | null;
  allowedGrains: TimeGrain[];
  model: string;
  enabled: boolean;                    // false при PROVISIONAL
  version: string;
}
```

**Инварианты:** `enabled=true` ⇒ `MetricProfile.semanticsStatus="CONFIRMED"`; `minHistoryDays=null` ⇒ прогноз не может быть `FORECAST_READY`; `allowedGrains ⊆ MetricProfile.allowedGrains`.

**Текущее для 9108:** `enabled=false` → `forecastReadiness="FORECAST_DISABLED"` (D-8).

**Ошибки:** `FORECAST_PROFILE_NOT_FOUND`, `FORECAST_SEMANTICS_NOT_CONFIRMED`, `FORECAST_INSUFFICIENT_HISTORY`.

---

## 5. Extraction Job

### 5.1 Запрос

```ts
interface ExtractionJobRequest {
  shopNo: ShopNo;
  sourceProfileId: string;
  metricProfileIds: string[];          // пилот: ["qty_orders_delivered"]
  from: string;                        // ISO date, inclusive
  to: string;                          // ISO date, exclusive
  timeField: string;                   // пилот: "date_supply"
  timeGrain: TimeGrain;                // пилот: "day"
  pageSize?: number;
  idempotencyKey: string;              // обязателен
}
```

**Валидация:** `from < to`; период ≤ 366 дней; `timeField ∈ supportedTimeFields`; `timeGrain ∈ supportedGrains ∩ allowedGrains`; `metricProfileIds ⊆ SourceProfile.metricProfileIds`; `datasetId` **не** принимается от клиента.

### 5.2 Immutable snapshot (§4.8)

```ts
interface JobConfigSnapshot {
  sourceProfileId: string;
  sourceProfileVersion: string;
  metricProfileIds: string[];
  metricProfileVersions: Record<string, string>;
  datasetId: number;
  shopNo: ShopNo;
  timeField: string;
  timeGrain: TimeGrain;
  timezone: string;
  timezoneStatus: TimezoneStatus;
  from: string;
  to: string;
  queryParams: { rowLimit: number; pageSize: number };
  configVersion: string;               // общий хеш/версия набора
  idempotencyKey: string;
}
```

**Инварианты:** snapshot неизменяем после создания; изменение реестра профилей не меняет смысл уже созданного Job; секреты (пароли, токены, cookie, CSRF) в snapshot **не** хранятся.

### 5.3 Семантика идемпотентности

| Ситуация | Поведение |
|---|---|
| Тот же ключ, job терминален `SUCCESS/PARTIAL/NO_DATA` | вернуть существующий результат (без нового запуска) |
| Тот же ключ, job терминален `FAILED/CANCELLED/INTERRUPTED` | разрешён явный повторный запуск; новый job связан `retryOfJobId` |
| Новый намеренный запуск | новый `idempotencyKey` и/или новый `configVersion` |
| Тот же ключ, активный job | `JOB_ALREADY_ACTIVE` (409) |

Неоднозначность и незаметное переиспользование старого задания запрещены.

### 5.4 Запись Job

```ts
interface ExtractionJob {
  id: string;
  snapshot: JobConfigSnapshot;
  status: JobStatus;                   // существующий enum M3
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  pages: number;
  rowsReceived: number;
  observations: number;
  foreignRecords: number;
  qualityReportId: string | null;
  error: string | null;
  retryOfJobId: string | null;
}
```

---

## 6. Superset Saved Metric

```ts
interface SavedMetricRef {
  datasetId: number;                   // 3035
  metricName: string;                  // "qty_orders_delivered"
  metricId?: number;                   // опционально; стабильность не подтверждена
}

interface ChartQuery {
  datasetId: number;
  metric: SavedMetricRef;
  timeField: string;                   // "date_supply"
  timeGrain: "day" | "week" | "month"; // "day"
  from: string;
  to: string;
  shopField: string;                   // "shopno"
  shopValue: number | string;
  groupBy: string[];                   // ["shopno"] для изоляции
}
```

**Правила:** metric передаётся сохранённым именем; `groupBy` включает `shopField`; `extras.time_grain_sqla` = `P1D` для `day`.

**Валидация ответа:** `result[0].data` — массив; `matchesShopNo` для всех строк; ошибок нет.

**Ошибки:** `UNKNOWN_METRIC`, `METRIC_NOT_FOUND`, `INVALID_RESPONSE`, `ISOLATION_VIOLATION`.

**Примечание:** numeric `metricId` не используется как обязательный ключ до подтверждения стабильности; текущая идентификация — `datasetId + metricName`.

---

## 7. Time Dimension

```ts
type TimeGrain = "day" | "week" | "month";
type TimeFieldRole = "source_timestamp" | "grouping_field";
type TimeFieldStatus = "NOT_ASSESSED" | "TECHNICALLY_SUPPORTED" | "DAILY_GRAIN_VERIFIED" | "SEMANTICS_CONFIRMED";
type TimezoneStatus = "NOT_CONFIRMED" | "ASSUMED" | "CONFIRMED";

interface TimeDimension {
  field: string;                       // "date_supply"
  role: TimeFieldRole;                 // "grouping_field"
  grain: TimeGrain;                    // "day"
  timezone: string;                    // "Europe/Moscow"
  timezoneStatus: TimezoneStatus;      // "ASSUMED"
  fieldStatus: TimeFieldStatus;        // "DAILY_GRAIN_VERIFIED"
  nullPolicy: "reject" | "quarantine";
  supported: boolean;
}
```

**Разведение (D-2, §4.4):** техническая поддержка поля, роль в запросе, гранулярность группировки, подтверждённость бизнес-смысла и таймзона — **разные** характеристики. `date_supply` не объявляется `business_date`; бизнес-смысл и таймзона не подтверждены.

**Поля dataset 3035:** `date_supply` — `DAILY_GRAIN_VERIFIED` (пилот, 9108, 7 дней); `date_order` — `TECHNICALLY_SUPPORTED`; остальные (`date_supply_double`, `date_collect_start_`, `date_collect_start`, `date_collected`, `date_delivery_start`, `order_closed_offline_dttm`) — `NOT_ASSESSED`.

**Ошибки:** `TIME_FIELD_NOT_SUPPORTED`, `GRAIN_NOT_SUPPORTED`, `NULL_TIME_VALUE`.

---

## 8. Canonical Dataset

```ts
interface CanonicalDataset {
  shopNo: ShopNo;
  metricProfileId: string;
  timeField: string;
  timeGrain: TimeGrain;
  timezone: string;
  timezoneStatus: TimezoneStatus;
  semanticsStatus: MetricSemanticsStatus; // PROVISIONAL
  canonicalOperation: CanonicalOperation; // NONE
  rows: CanonicalRow[];
  provenance: CanonicalProvenance;
  quality: QualitySummary;
}

interface CanonicalRow {
  date: string;                        // YYYY-MM-DD
  value: number | null;                // NULL сохраняется как null
  unit: string;                        // "orders"
  observationHash: string;
}

interface CanonicalProvenance {
  jobId: string;
  configVersion: string;
  sourceProfileId: string;
  sourceProfileVersion: string;
  metricProfileVersion: string;
  datasetId: number;
  metricName: string;
  generatedAt: string;
  checksum: string;
}
```

**Инварианты:** `rows` уникальны по `date`; `canonicalOperation="NONE"` ⇒ значение не пересчитывается; `semanticsStatus` пробрасывается из Metric Profile; пропущенные дни не заполняются; `value=null` не заменяется нулём.

**Правила Canonical Builder (D-5, §5.2):**
1. Получить дневные значения из Superset.
2. Проверить уникальность `(shopNo, metricProfileId, date)`.
3. Сохранить дневное значение **без повторного SUM**.
4. NULL не заменять нулём.
5. Пропущенные дни не заполнять.
6. Сохранить `calendarGaps`.
7. Сохранить provenance и `semanticsStatus=PROVISIONAL`.
8. Не объявлять dataset готовым к прогнозированию.

**Хранение:** предлагаемый путь `data/processed/forecasting/<shopNo>/canonical_daily_<metric>.csv`; окончательный формат (CSV vs SQLite) — открытое решение, сопоставляется с существующей SQLite Read Model.

**Ошибки:** `CANONICAL_DUPLICATE_DATES`, `CANONICAL_INVALID_DATE`, `CANONICAL_EMPTY`.

---

## 9. Quality Report

```ts
interface QualityReport {
  jobId: string;
  shopNo: ShopNo;
  technical: QualityCheck[];           // counts, pagination, hash, value types
  calendar: { gaps: number; firstDate: string | null; lastDate: string | null; duplicates: number };
  isolation: { foreignRecords: number; checkedRows: number };
  semanticsStatus: MetricSemanticsStatus; // только чтение, не меняется gate'ом
  dataReadiness: DataReadiness;
  forecastReadiness: ForecastReadiness;
  verdict: "PASS" | "PASS_WITH_LIMITATIONS" | "FAIL";
}

interface QualityCheck { name: string; passed: boolean; details: string }
```

**Инварианты:** Quality Gate **не меняет** `MetricSemanticsStatus`; `verdict="PASS"` требует `foreignRecords=0`, `duplicates=0`, `paginationComplete=true`, `countsMatch=true`; `forecastReadiness` не становится `FORECAST_READY` при `PROVISIONAL`.

**Разделение:** техническое качество / полнота календаря / изоляция / подтверждённость семантики / готовность истории / готовность прогноза.

**Ошибки:** `QUALITY_FAILED`, `MIXED_DATA`, `DUPLICATE_DATES`, `CALENDAR_GAP`.

---

## 10. Multi-Shop Read Model

**Namespace:** `/api/multi-shop/shops/:shopNo/read-model/*` (новый; legacy `/api/v1/*` не меняется).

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
  meta: {
    generatedAt: string;
    source: string;
    semanticsStatus: MetricSemanticsStatus;
    dataReadiness: DataReadiness;
    forecastReadiness: ForecastReadiness;
    capabilities: Capabilities;
  };
}
```

**Инварианты:** `shopNo` обязателен; fallback на 7745 запрещён; неизвестный магазин → `UNKNOWN_SHOP`; `semanticsStatus` пробрасывается; данные другого магазина недоступны.

**Ошибки:** `UNKNOWN_SHOP`, `READ_MODEL_NOT_READY`, `METRIC_NOT_AVAILABLE`.

---

## 11. Capabilities

```ts
interface Capabilities {
  shopNo: ShopNo;
  sourceAvailability: SourceAvailability;
  metrics: Array<{
    metricProfileId: string;
    semanticsStatus: MetricSemanticsStatus;
    dataReadiness: DataReadiness;
    forecastReadiness: ForecastReadiness;
  }>;
  canonicalAvailable: boolean;
  forecastAvailable: boolean;
}
```

**Инварианты:** `canonicalAvailable = (dataReadiness === "HISTORY_READY")`; `forecastAvailable = (forecastReadiness === "FORECAST_READY")`; `forecastReadiness ≠ FORECAST_DISABLED` ⇒ `semanticsStatus === "CONFIRMED"`.

**Текущее для 9108:** `semanticsStatus="PROVISIONAL"`, `forecastReadiness="FORECAST_DISABLED"`, `forecastAvailable=false`.

---

## 12. Сводная таблица ошибок

| Код | Слой | HTTP |
|---|---|---|
| `INVALID_SHOPNO` | Identity | 400 |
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
| `UNKNOWN_SHOP` | Read Model | 404 |
