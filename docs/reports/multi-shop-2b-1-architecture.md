# MULTI-SHOP-2B.1 — ЦЕЛЕВАЯ АРХИТЕКТУРА

**Дата:** 2026-11-30 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `3876b3082f9507c07639a6852626553be41c535e`
**Режим:** проектирование. Production-код не изменялся.

---

## 1. Принципы

1. **Четыре независимых слоя:** Shop Identity ≠ Source Profile ≠ Metric Profile ≠ Forecast Profile. Смешение запрещено.
2. **Техническая доступность ≠ семантика ≠ готовность прогноза.** Три независимые оси статусов.
3. **Никакой ложной готовности:** `SOURCE_AVAILABLE` не означает собранные данные; `HISTORY_READY` не означает `CONFIRMED`; `METRIC_CONFIRMED` не означает `FORECAST_READY`.
4. **Только зарегистрированные метрики.** Фронтенд не передаёт SQL, выражение, dataset или произвольное имя метрики; сервер выбирает из реестра.
5. **ShopNo — обязательное измерение** всех данных, где нужна изоляция.
6. **7745 legacy-контур не ломается:** default-поведение без `shopNo` сохраняется; новый контур включается явно.
7. **Модули ≤ 200 строк**; новая абстракция вводится только при доказанной необходимости.
8. **Ограничения Superset не скрываются:** адаптер явно различает колонки, saved metrics, временные поля и гранулярности.

---

## 2. Компонентная диаграмма

```mermaid
flowchart TB
  subgraph FE["Frontend"]
    UI["renderApp / Shop Selector"]
  end

  subgraph API["Backend API"]
    RM["Read Model API (9 маршрутов, shop-scoped)"]
    EX["Extraction API (/api/multi-shop/*)"]
    LK["Lookup API (/api/multi-shop/shops/:shopNo)"]
    CAT["Shop Catalog / Capabilities"]
  end

  subgraph PROFILES["Профили (доверенные, только сервер)"]
    SI["Shop Identity"]
    SP["Source Profile"]
    MP["Metric Profile Registry"]
    FP["Forecast Profile Registry"]
  end

  subgraph M3["M3 Extraction"]
    AD["Superset Adapter"]
    JR["Jobs Runner"]
    JS["Jobs Store (SQLite)"]
    QG["Quality Gate"]
  end

  subgraph BUILD["Canonical / Forecast"]
    CB["Canonical Builder"]
    CD["Canonical Dataset (per shop)"]
    FC["Forecasting Core / Shadow"]
  end

  subgraph SRC["Источники"]
    SS["Superset dataset 3035 (saved metrics, date_supply)"]
    L77["Legacy 7745: canonical CSV + shadow JSONL + forecasting.sqlite"]
  end

  UI --> RM
  UI --> LK
  UI --> EX
  UI --> CAT
  RM --> SI
  RM --> SP
  RM --> MP
  RM --> CD
  RM --> L77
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

**Границы:** профили (`PROFILES`) не знают о HTTP; M3 не знает о UI; Read Model не строит данные, а читает canonical/legacy; Forecast Profile не запускает extraction.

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
  participant RM as Read Model

  UI->>API: POST /jobs {shopNo, sourceProfileId, metricProfileIds, from, to, timeField, timeGrain}
  API->>SI: normalizeShopNo(shopNo)
  SI-->>API: ShopNo | INVALID_SHOPNO
  API->>SP: resolve(sourceProfileId, shopNo)
  SP-->>API: profile {datasetId, shopField, timeFields, grains}
  API->>MP: resolve(metricProfileIds, profile)
  MP-->>API: metrics [{id, kind: column|saved, unit, aggregates, semanticsStatus}]
  API->>API: validate(timeField ∈ profile.timeFields, timeGrain ∈ profile.grains ∩ metric.grains)
  API->>JR: create(job config + idempotencyKey)
  JR->>AD: preflight(input)
  AD->>SS: POST /chart/data (COUNT/MIN/MAX)
  SS-->>AD: totals
  JR->>AD: fetch(pages)
  AD->>SS: POST /chart/data (metrics + groupby shopno/timeField + P1D)
  SS-->>AD: rows (daily buckets)
  AD->>AD: matchesShopNo → foreignRecords
  JR->>QG: verify(rows, expected, shopNo, timeField, grain)
  QG-->>JR: QualityReport
  JR->>CB: build(observations, metric profiles, provenance)
  CB-->>RM: canonical dataset (per shop/metric)
  RM-->>UI: shop-scoped read model
```

---

## 4. Ответственность компонентов

| Компонент | Отвечает | Не отвечает |
|---|---|---|
| Shop Identity | нормализация/сравнение ShopNo | метрики, прогнозы, датасеты |
| Source Profile | dataset, поля, допустимые времена/граны, адаптер, лимиты | бизнес-смысл метрики |
| Metric Profile | определение, единица, агрегация, граны, семантика, canonical-совместимость | запуск extraction |
| Forecast Profile | требования к истории, модель, горизонты, готовность | сбор данных |
| Superset Adapter | построение запросов, парсинг, изоляция, ошибки | бизнес-решения |
| Jobs Runner | очередь, статусы, отмена, retry, идемпотентность | хранение canonical |
| Jobs Store | задания, наблюдения, события, quality | трансформация метрик |
| Quality Gate | полнота, изоляция, календарь, NULL, дубли | семантика |
| Canonical Builder | дневной ряд по магазину/метрике, provenance | прогноз |
| Read Model | shop-scoped чтение canonical/legacy | запись данных |
| Forecast Profile | готовность прогноза | фактические данные |

---

## 5. Модель готовности (три оси)

### A. Source Availability

```ts
type SourceAvailability = "AVAILABLE" | "UNAVAILABLE" | "NOT_CONFIGURED";
```

| Значение | Условие |
|---|---|
| `AVAILABLE` | preflight успешен, поля профиля найдены |
| `UNAVAILABLE` | 401/403/429/5xx/сеть/структура |
| `NOT_CONFIGURED` | нет Source Profile для магазина/датасета |

### B. Metric Semantics

```ts
type MetricSemantics = "CONFIRMED" | "PROVISIONAL" | "NOT_CONFIRMED" | "NOT_AVAILABLE";
```

**Переходы:**
- `NOT_CONFIRMED → PROVISIONAL` — техническая проверка (Stage 2A) + найдено определение.
- `PROVISIONAL → CONFIRMED` — **только** письменное решение владельца с документом-подтверждением (атрибуция, единицы, фильтры).
- `NOT_AVAILABLE → *` — после появления метрики в реестре.
- Автоматический переход в `CONFIRMED` по HTTP-успеху **запрещён**.

**Что означает `CONFIRMED`:** утверждённое владельцем определение (SQL), правило атрибуции заказа к временному полю, единица измерения и допустимые фильтры; ссылка на документ/решение.

### C. Data / Forecast Readiness

```ts
type DataReadiness =
  | "NOT_COLLECTED" | "COLLECTING" | "PARTIAL_HISTORY"
  | "HISTORY_READY" | "DATA_ERROR";
type ForecastReadiness =
  | "FORECAST_DISABLED" | "FORECAST_NOT_READY" | "FORECAST_READY" | "FORECAST_ERROR";
```

**Переходы:** `NOT_COLLECTED → COLLECTING → PARTIAL_HISTORY → HISTORY_READY`; при ошибке — `DATA_ERROR`. Прогноз: `FORECAST_DISABLED` без Forecast Profile; `FORECAST_NOT_READY` при недостаточной истории; `FORECAST_READY` при выполнении требований профиля.

### Capabilities (вычисляются на сервере)

```ts
interface Capabilities {
  canViewOverview: boolean;
  canViewHistory: boolean;
  canViewForecasts: boolean;
  canViewReconciliation: boolean;
  canRunShadow: boolean;
  canRunReplay: boolean;
}
```

**Инварианты:** `canViewHistory = (dataReadiness === "HISTORY_READY")`; `canViewForecasts = (forecastReadiness === "FORECAST_READY")`; `canViewOverview` — при любом `SourceAvailability === "AVAILABLE"` **с явной пометкой семантики** (overview может показывать источник без истории).

**Запрещено:** выводить capabilities из названия/номера магазина; показывать нули вместо отсутствующих данных.

---

## 6. Обработка ошибок

| Класс | Пример | HTTP/статус | UI |
|---|---|---|---|
| Identity | `INVALID_SHOPNO` | 400 | сообщение о формате |
| Profile | `SOURCE_PROFILE_NOT_FOUND` | 500/409 | конфигурационная ошибка |
| Metric | `UNKNOWN_METRIC_PROFILE` | 400/409 | метрика не зарегистрирована |
| Time | `UNSUPPORTED_TIME_FIELD`, `UNSUPPORTED_GRAIN` | 400 | недопустимое поле/гранулярность |
| Source | `SOURCE_UNAVAILABLE` | 503 | источник недоступен |
| Isolation | `MIXED_DATA` | 500 (задание FAILED) | критическая ошибка |
| Data | `NO_DATA` | 200 `not_available` | нет данных |
| Semantics | `METRIC_NOT_CONFIRMED` | 200 `not_available` | причина |
| Forecast | `FORECAST_NOT_AVAILABLE` | 200 `not_available` | причина |

**Правило:** отсутствие данных ≠ ошибка; `NULL ≠ 0`; ошибки не раскрывают пути, SQL и секреты.

---

## 7. Совместимость с 7745

| Аспект | Решение |
|---|---|
| API | `/api/v1/*` не меняет семантику; `shopNo` — аддитивный query-параметр; без него — 7745 + `meta.shopNo` |
| Источники | `CANONICAL_CSV`/`SHADOW_DIR`/SQLite читаются как прежде |
| Canonical | старый файл 7745 не перемещается; новые — `data/processed/forecasting/<shop>/` |
| SQLite | существующие таблицы не меняются в 2B.1; миграции — отдельно |
| Shadow | контур 7745 не затрагивается |
| Multi-shop | отдельный контур `/api/multi-shop/*` |

---

## 8. Безопасность

1. Фронтенд передаёт только `shopNo`, `sourceProfileId`, `metricProfileIds`, `from`, `to`, `timeField`, `timeGrain`.
2. `datasetId`, SQL, выражение метрики, `shopField` — только из доверенных профилей.
3. `timeField` проверяется по `profile.timeFields`; `timeGrain` — по пересечению `profile.grains ∩ metric.grains`.
4. Saved metric ссылается на запись реестра, а не на произвольную строку.
5. Ответ валидируется по структуре; `shopno` проверяется в каждой строке.
6. Секреты и сырые ответы не логируются и не сохраняются.
