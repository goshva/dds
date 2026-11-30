# MULTI-SHOP-2B.1 — ЦЕЛЕВАЯ АРХИТЕКТУРА

**Дата:** 2026-11-30 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `1c1fdf79a882b971594d5894128b8a9ddcc3a5a7`
**Режим:** проектирование. Production-код не изменялся.
**Статус:** гармонизировано в Stage 2B.1.1; решения D-1…D-8 учтены как утверждённые.

---

## 1. Принципы

1. **Четыре независимых слоя:** Shop Identity ≠ Source Profile ≠ Metric Profile ≠ Forecast Profile.
2. **Три независимые оси:** техническая доступность ≠ семантика ≠ готовность данных/прогноза.
3. **Никакой ложной готовности:** `SOURCE_AVAILABLE` ≠ собранные данные; `HISTORY_READY` ≠ `CONFIRMED`; `FORECAST_READY` требует `CONFIRMED`.
4. **Только зарегистрированные метрики.** Фронтенд не передаёт SQL, expression, dataset или произвольное имя; сервер выбирает из реестра.
5. **ShopNo — обязательное измерение** данных, где нужна изоляция.
6. **Legacy 7745 не меняется:** `/api/v1/*` остаётся как есть; новый контур — отдельный namespace.
7. **Модули ≤ 200 строк**; абстракция — только при доказанной необходимости.
8. **Ограничения Superset не скрываются:** адаптер различает колонки, saved metrics, временные поля и гранулярности.

---

## 2. Компонентная диаграмма

```mermaid
flowchart TB
  subgraph FE["Frontend"]
    UI["renderApp / Shop Selector"]
  end

  subgraph API["Backend API"]
    LEG["Legacy /api/v1/* (9 аналитических, 7745, без изменений)"]
    HL["/api/health (инфраструктурный)"]
    RM["Multi-Shop Read Model /api/multi-shop/shops/:shopNo/read-model/*"]
    EX["Extraction API /api/multi-shop/jobs, /preflight"]
    LK["Lookup /api/multi-shop/shops/:shopNo"]
    CAT["Capabilities"]
  end

  subgraph PROFILES["Профили (доверенные, только сервер)"]
    SI["Shop Identity"]
    SP["Source Profile"]
    MP["Metric Profile Registry (qty_orders_delivered)"]
    FP["Forecast Profile Registry"]
  end

  subgraph M3["M3 Extraction"]
    AD["Superset Adapter"]
    JR["Jobs Runner"]
    JS["Jobs Store (SQLite, immutable snapshot)"]
    QG["Quality Gate"]
  end

  subgraph BUILD["Canonical / Forecast"]
    CB["Canonical Builder (operation = NONE)"]
    CD["Canonical Dataset (per shop/metric)"]
    FC["Forecasting Core / Shadow"]
  end

  subgraph SRC["Источники"]
    SS["Superset dataset 3035: saved metric qty_orders_delivered, date_supply"]
    L77["Legacy 7745: canonical CSV + shadow JSONL + forecasting.sqlite"]
  end

  UI --> LEG
  UI --> RM
  UI --> LK
  UI --> EX
  UI --> CAT
  LEG --> L77
  RM --> SI
  RM --> SP
  RM --> MP
  RM --> CD
  EX --> SI
  EX --> SP
  EX --> MP
  EX --> JR
  JR --> AD
  AD --> SS
  JR --> JS
  JR --> QG
  QG --> CB
  CB --> CD
  CD --> FC
  FP --> RM
  FP --> FC
```

**Границы:** профили не знают о HTTP; M3 не знает о UI; новый Read Model не читает legacy 7745 и не делает fallback; Forecasting не запускает extraction.

---

## 3. Поток обработки данных

```mermaid
sequenceDiagram
  autonumber
  participant UI as Frontend
  participant API as Extraction API
  participant SI as Shop Identity
  participant SP as Source Profile
  participant MP as Metric Profile
  participant JR as Jobs Runner
  participant AD as Superset Adapter
  participant SS as Superset
  participant QG as Quality Gate
  participant CB as Canonical Builder
  participant RM as Multi-Shop Read Model

  UI->>API: POST /jobs {shopNo, sourceProfileId, metricProfileIds, from, to, timeField, timeGrain, idempotencyKey}
  API->>SI: normalizeShopNo(shopNo)
  SI-->>API: ShopNo | INVALID_SHOPNO
  API->>SP: resolve(sourceProfileId)
  SP-->>API: profile {datasetId, shopField, defaultTimeField, dailyTimeField, supportedGrains, version}
  API->>MP: resolve(metricProfileIds)
  MP-->>API: metric {metricName, kind: superset_saved_metric, canonicalOperation: NONE, semanticsStatus: PROVISIONAL}
  API->>API: validate(timeField, timeGrain) + freeze snapshot (configVersion)
  API->>JR: create(job snapshot + idempotencyKey)
  JR->>AD: preflight(input)
  AD->>SS: POST /chart/data (COUNT/MIN/MAX)
  SS-->>AD: totals
  JR->>AD: fetch(pages)
  AD->>SS: POST /chart/data (metric=qty_orders_delivered, groupby shopno, granularity date_supply, P1D)
  SS-->>AD: daily rows
  AD->>AD: matchesShopNo → foreignRecords
  JR->>QG: verify(rows, expected, shopNo, timeField, grain)
  QG-->>JR: QualityReport (technical/calendar/isolation)
  JR->>CB: build(observations, metric profile, provenance)
  CB->>CB: canonicalOperation = NONE (no re-aggregation)
  CB-->>RM: canonical dataset (per shop/metric)
  RM-->>UI: shop-scoped read model (semanticsStatus = PROVISIONAL)
```

---

## 4. Ответственность компонентов

| Компонент | Отвечает | Не отвечает |
|---|---|---|
| Shop Identity | нормализация/сравнение ShopNo | метрики, прогнозы, датасеты |
| Source Profile | dataset, поля, допустимые времена/граны, адаптер, лимиты | бизнес-смысл метрики |
| Metric Profile | определение, единица, source aggregation, canonical operation, семантика, версия | запуск extraction |
| Forecast Profile | требования к истории, модель, горизонты, готовность | сбор данных |
| Superset Adapter | построение запросов (saved metric), парсинг, изоляция, ошибки | бизнес-решения |
| Jobs Runner | очередь, статусы, отмена, retry, идемпотентность | canonical |
| Jobs Store | задания, наблюдения, события, quality, immutable snapshot | трансформация метрик |
| Quality Gate | техническое качество, календарь, изоляция, дубли | семантику |
| Canonical Builder | дневной ряд (operation = NONE), provenance | прогноз, семантику |
| Multi-Shop Read Model | shop-scoped чтение canonical/агрегатов | запись, legacy 7745 |
| Forecast Profile | готовность прогноза | фактические данные |

---

## 5. Модель статусов (единый набор)

### A. SourceAvailability

```ts
type SourceAvailability = "UNKNOWN" | "AVAILABLE" | "UNAVAILABLE" | "NOT_CONFIGURED";
```

| Значение | Условие |
|---|---|
| `UNKNOWN` | проверка не выполнялась |
| `AVAILABLE` | preflight успешен, поля профиля найдены |
| `UNAVAILABLE` | 401/403/429/5xx/сеть/структура |
| `NOT_CONFIGURED` | нет Source Profile для магазина/датасета |

### B. MetricSemanticsStatus

```ts
type MetricSemanticsStatus = "NOT_ASSESSED" | "PROVISIONAL" | "CONFIRMED" | "NOT_AVAILABLE";
```

| Значение | Условие |
|---|---|
| `NOT_ASSESSED` | проверка не выполнялась (отличается от отрицательного результата) |
| `PROVISIONAL` | техническая доступность подтверждена, бизнес-семантика — нет |
| `CONFIRMED` | письменное подтверждение владельца (формула, атрибуция, единица, фильтры, документ) |
| `NOT_AVAILABLE` | метрика не зарегистрирована/недоступна |

**Переходы:** `NOT_ASSESSED → PROVISIONAL` (техническая проверка); `PROVISIONAL → CONFIRMED` (только решение владельца); `* → NOT_AVAILABLE` (метрика исчезла); автоматический переход в `CONFIRMED` по HTTP-успеху **запрещён**. `NOT_VERIFIED` и `NOT_CONFIRMED` как значения этой оси **не используются**.

**Текущее:** `qty_orders_delivered = PROVISIONAL` (D-1).

### C. DataReadiness

```ts
type DataReadiness = "NOT_COLLECTED" | "COLLECTING" | "PARTIAL_HISTORY" | "HISTORY_READY" | "DATA_ERROR";
```

**Переходы:** `NOT_COLLECTED → COLLECTING → PARTIAL_HISTORY → HISTORY_READY`; ошибка → `DATA_ERROR`; `PARTIAL_HISTORY` — история есть, но календарь/период неполны.

### D. ForecastReadiness

```ts
type ForecastReadiness = "FORECAST_DISABLED" | "FORECAST_NOT_READY" | "FORECAST_READY" | "FORECAST_ERROR";
```

**Переходы:** `FORECAST_DISABLED` (нет профиля **или** `semanticsStatus ≠ CONFIRMED`) → `FORECAST_NOT_READY` (профиль есть, условий не хватает) → `FORECAST_READY` (все условия) ; ошибка → `FORECAST_ERROR`.

**Текущее для 9108:** `semanticsStatus = PROVISIONAL`, `forecastReadiness = FORECAST_DISABLED` (D-8).

### E. TimeFieldStatus и TimezoneStatus

```ts
type TimeFieldStatus = "NOT_ASSESSED" | "TECHNICALLY_SUPPORTED" | "DAILY_GRAIN_VERIFIED" | "SEMANTICS_CONFIRMED";
type TimezoneStatus = "NOT_CONFIRMED" | "ASSUMED" | "CONFIRMED";
```

Три независимых уровня для временного поля: техническая поддержка, пригодность для дневной группировки, подтверждение бизнес-семантики (D-2). `date_supply` = `DAILY_GRAIN_VERIFIED`; `date_order` = `TECHNICALLY_SUPPORTED`. Таймзона `Europe/Moscow` = `ASSUMED` (историческая настройка 7745), не `CONFIRMED` (D-3).

### F. JobStatus (существующий M3, без изменений)

```ts
type JobStatus = "QUEUED" | "PREFLIGHT" | "RUNNING" | "NORMALIZING" | "SAVING" | "VERIFYING"
  | "SUCCESS" | "PARTIAL" | "NO_DATA" | "FAILED" | "CANCELLED" | "INTERRUPTED";
```

`jobs-schema.ts:93`. Новые значения не вводятся; маппинг на DataReadiness — в harmonization-отчёте.

---

## 6. Capabilities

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

**Инварианты:** `canonicalAvailable = (dataReadiness === "HISTORY_READY")`; `forecastAvailable = (forecastReadiness === "FORECAST_READY")`; `forecastReadiness ≠ FORECAST_DISABLED` ⇒ `semanticsStatus === "CONFIRMED"`; capabilities не выводятся из номера магазина; нули не подставляются вместо отсутствующих данных.

---

## 7. API-границы

| Контур | Маршруты | Изменения в 2B |
|---|---|---|
| Legacy | `/api/v1/*` (9 аналитических) | **не меняются** (пути, поведение, формат, источники 7745) |
| Инфраструктура | `/api/health` | не Read Model; не меняется |
| Lookup | `/api/multi-shop/shops/:shopNo` | без изменений |
| Extraction | `/api/multi-shop/preflight`, `/api/multi-shop/jobs*` | аддитивное расширение входа |
| Новый Read Model | `/api/multi-shop/shops/:shopNo/read-model/*` | **новый namespace** |

**Запрещено:** fallback на 7745 для неизвестного/неподготовленного магазина; добавление `shopNo` в legacy `/api/v1/*`; изменение legacy-источников.

---

## 8. Canonical Builder: правило агрегации (критично)

`qty_orders_delivered` — **Saved Metric**, уже вычисляемая Superset:

```sql
COUNT(DISTINCT IF(status_name = 'Успешно завершен', COALESCE(id_general, id_order), NULL))
```

При группировке `date_supply/P1D` Superset возвращает **дневное** значение.

**Запрещено повторно суммировать дневные значения в Canonical Builder.** `canonicalOperation = NONE`: значение сохраняется как получено. Дубли одной даты — ошибка/quality case, не суммирование по умолчанию. Агрегация по нескольким дням при последующем анализе допустима только как сумма непересекающихся дней и требует отдельного подтверждения.

---

## 9. NULL и календарные пропуски (D-5)

| Случай | Политика |
|---|---|
| NULL в значении метрики | сохраняется как `null`, не заменяется нулём |
| NULL во временном поле | не превращается в дату; rejected/quarantine + счётчик качества |
| Отсутствие календарной даты | остаётся отсутствующей строкой; фиксируется в `calendarGaps` |
| Дублирующая дата | ошибка/quality case; автоматическое суммирование запрещено |
| Отсутствующая страница Extraction | `paginationComplete = false`; quality FAIL |

Интерполяция и фиктивные наблюдения запрещены. Отсутствие записи ≠ нулевое значение.

---

## 10. Обработка ошибок

| Класс | Пример | HTTP/статус |
|---|---|---|
| Identity | `INVALID_SHOPNO` | 400 |
| Profile | `SOURCE_PROFILE_NOT_FOUND` | 404 |
| Metric | `METRIC_PROFILE_NOT_FOUND`, `METRIC_NOT_ALLOWED_FOR_SOURCE` | 404/400 |
| Time | `TIME_FIELD_NOT_SUPPORTED`, `GRAIN_NOT_SUPPORTED` | 400 |
| Source | `SOURCE_UNAVAILABLE` | 503 |
| Isolation | `MIXED_DATA`, `ISOLATION_VIOLATION` | 422 (job FAILED) |
| Data | `NO_DATA` | 200 `not_available` |
| Semantics | `METRIC_NOT_CONFIRMED` | 200 `not_available` |
| Forecast | `FORECAST_NOT_AVAILABLE` | 200 `not_available` |

Правило: отсутствие данных ≠ ошибка; `NULL ≠ 0`; ошибки не раскрывают пути, SQL и секреты.

---

## 11. Совместимость с 7745

| Аспект | Решение |
|---|---|
| Legacy API | `/api/v1/*` не меняется |
| Источники | `CANONICAL_CSV`/`SHADOW_DIR`/SQLite читаются как прежде |
| Canonical | файл 7745 не перемещается и не перезаписывается |
| SQLite | существующие таблицы не меняются в 2B; миграции — отдельно |
| Shadow | контур 7745 не затрагивается |
| Multi-shop | отдельный namespace и отдельные профили |

---

## 12. Безопасность

1. Клиент передаёт только `shopNo`, `sourceProfileId`, `metricProfileIds`, `from`, `to`, `timeField`, `timeGrain`, `idempotencyKey`.
2. `datasetId`, SQL, `metricName`, `shopField` — только из доверенных профилей.
3. `timeField` ∈ `SourceProfile.supportedTimeFields`; `timeGrain` ∈ `supportedGrains ∩ allowedGrains`.
4. Saved metric ссылается на запись реестра; numeric ID не обязателен.
5. Ответ валидируется построчно; `shopno` проверяется в каждой строке.
6. Секреты и сырые ответы не логируются и не сохраняются; snapshot Job не содержит секретов.
