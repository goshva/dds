# MULTI-SHOP-2B.1 — ПЛАН РЕАЛИЗАЦИИ STAGE 2B.2–2B.4

**Дата:** 2026-11-30 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `3876b3082f9507c07639a6852626553be41c535e`
**Режим:** план. Ничего не реализовано и не изменено.

Общее правило: production-файлы ≤ 200 строк; каждая стадия — отдельная приёмка; 7745 не ломается; `MULTI_SHOP_DISABLED=1` остаётся аварийным выключателем.

---

## 1. Последовательность и зависимости

```text
2B.2 (M3 Saved Metric Support)  ──►  2B.3 (Canonical Builder & Quality Gate)  ──►  2B.4 (Shop-scoped Read Model)
        │                                        │                                        │
        └── метрики + время + схема              └── canonical + quality                   └── API + capabilities + UI
```

2B.3 требует стабильного `observation` из 2B.2; 2B.4 требует canonical из 2B.3. Параллелить нельзя.

---

## 2. Stage 2B.2 — M3 Saved Metric Support

### 2.1 Цель
Научить M3 читать Superset **saved metrics** и **дневную гранулярность** (`date_supply/P1D`) для произвольного магазина, сохранив изоляцию и обратную совместимость.

### 2.2 Новые файлы

| Файл | Содержание |
|---|---|
| `src/server/shops/metric-profile.ts` | реестр `MetricProfile`, `getMetricProfile`, `listMetricProfiles`, `resolveMetricsForSource` |
| `src/server/shops/time-dimension.ts` | `TimeGrain`, `resolveTimeDimension(profile, field, grain)` |

### 2.3 Изменяемые файлы

| Файл | Изменение |
|---|---|
| `source-profile.ts` | добавить `defaultTimeField`, `dailyTimeField`, `supportedTimeFields`, `supportedGrains`, `timezone`, `version`, `metricProfileIds`; сохранить текущие поля |
| `superset-adapter.ts` | `PreflightInput`: `sourceProfileId`, `metricProfileIds`, `timeField`, `timeGrain`; preflight проверяет saved metrics; fetch строит `metrics: [metricName]` и `extras.time_grain_sqla` |
| `jobs-runner.ts` | `PreflightInput` расширяется; `FetchResult` дополняется `metricProfileIds` |
| `extraction-api.ts` | `validateJobInput` принимает новые поля; `datasetId` — только из профиля |
| `jobs-schema.ts` | аддитивные колонки `source_profile_id`, `metric_profile_ids`, `time_field`, `time_grain`, `config_version`, `idempotency_key` |
| `jobs-store.ts` | запись/чтение новых колонок; поиск по `idempotency_key` |
| `app.ts` | без изменений (маршруты уже смонтированы) |

### 2.4 Ключевые функции

```ts
// metric-profile.ts
export function getMetricProfile(id: string): MetricProfile | null;
export function resolveMetricsForSource(source: SourceProfile, ids: string[]): { ok: true; metrics: MetricProfile[] } | { ok: false; code: string };

// time-dimension.ts
export function resolveTimeDimension(profile: SourceProfile, field: string, grain: TimeGrain): { ok: true; dim: TimeDimension } | { ok: false; code: string };

// superset-adapter.ts
export function buildSavedMetricQuery(input: PreparedSourceInput, metrics: MetricProfile[], dim: TimeDimension): ChartQuery;
```

### 2.5 Запрос к Superset

```json
{
  "datasource": { "id": 3035, "type": "table" },
  "queries": [{
    "time_range": "2026-11-23 : 2026-11-30",
    "granularity": "date_supply",
    "filters": [{ "col": "shopno", "op": "IN", "val": ["9108"] }],
    "extras": { "time_grain_sqla": "P1D", "having": "", "where": "" },
    "columns": ["shopno"],
    "metrics": ["qty_orders_delivered"],
    "row_limit": 100,
    "is_timeseries": true
  }],
  "result_format": "json",
  "result_type": "full"
}
```

Правило: `metricName` берётся из реестра; `columns` всегда включает `shopField` для изоляции.

### 2.6 Тесты

| ID | Сценарий | Ожидание |
|---|---|---|
| 2B.2-T1 | saved metric принят | `rowcount > 0`, нет `UNKNOWN_METRIC` |
| 2B.2-T2 | неизвестная метрика | `METRIC_PROFILE_NOT_FOUND` |
| 2B.2-T3 | метрика не из профиля источника | `METRIC_NOT_ALLOWED_FOR_SOURCE` |
| 2B.2-T4 | неподдерживаемое время | `TIME_FIELD_NOT_SUPPORTED` |
| 2B.2-T5 | неподдерживаемая гранулярность | `GRAIN_NOT_SUPPORTED` |
| 2B.2-T6 | `datasetId` из тела | игнорируется / 400 |
| 2B.2-T7 | изоляция магазина | `foreignRecords = 0` |
| 2B.2-T8 | идемпотентность | повторный ключ → тот же job |
| 2B.2-T9 | SQL/expression в теле | отклонено |
| 2B.2-T10 | 7745 регрессия | прежний контур не затронут |

### 2.7 Безопасность
- Клиент не передаёт SQL, expression, datasetId.
- `timeField`/`timeGrain` валидируются по профилям.
- Ответ проверяется построчно на `shopno`.

### 2.8 Критерии приёмки
1. `POST /api/multi-shop/jobs` с saved metric и `date_supply/day` создаёт job и извлекает дневные данные.
2. Все проверки 2B.2-T1…T10 зелёные.
3. 7745 не затронут; `MULTI_SHOP_DISABLED=1` отключает контур.
4. Production ≤ 200 строк/файл; `bunx tsc --noEmit` зелёный.

### 2.9 Откат
Новые колонки — аддитивные с `NULL`; код читает их только при наличии; откат = отключение `MULTI_SHOP_DISABLED=1` и возврат предыдущего коммита. Данные не удаляются.

---

## 3. Stage 2B.3 — Canonical Builder & Quality Gate

### 3.1 Цель
Преобразовать сохранённые наблюдения в канонический дневной ряд и подтвердить полноту.

### 3.2 Новые файлы

| Файл | Содержание |
|---|---|
| `src/server/shops/canonical-builder.ts` | `buildCanonical(observations, metricProfile, provenance): CanonicalDataset` |
| `src/server/shops/quality-gate.ts` | `runQualityGate(dataset, expectations): QualityReport` |
| `src/server/shops/canonical-store.ts` | запись/чтение `data/processed/forecasting/<shop>/canonical_daily_<metric>.csv` |

### 3.3 Алгоритм
1. Сгруппировать наблюдения по календарному дню (`date_supply` → `YYYY-MM-DD`).
2. Суммировать аддитивные значения; ratio — не агрегировать без знаменателя.
3. NULL сохранять как `null`, не заменять нулём.
4. Проверить дубли дат → `CANONICAL_DUPLICATE_DATES`.
5. Проверить календарные пропуски → `calendarGaps`.
6. Записать canonical + provenance.

### 3.4 Quality Gate
`foreignRecords`, `duplicateDates`, `nullDates`, `calendarGaps`, `paginationComplete`, `countsMatch`, `reproducibleHash`, `valueTypesValid`.

**Разделение:** техническая полнота (этот gate) ≠ бизнес-подтверждение (`MetricProfile.semanticsStatus`).

### 3.5 Тесты

| ID | Сценарий | Ожидание |
|---|---|---|
| 2B.3-T1 | повторный запуск | canonical не дублируется, hash совпадает |
| 2B.3-T2 | пропущенный день | `calendarGaps > 0`, день не заполняется нулём |
| 2B.3-T3 | дубли дат | `CANONICAL_DUPLICATE_DATES` |
| 2B.3-T4 | NULL | `null` сохраняется |
| 2B.3-T5 | NULL во времени | `NULL_TIME_VALUE` |
| 2B.3-T6 | чужой магазин | `ISOLATION_VIOLATION` |
| 2B.3-T7 | неполная пагинация | `paginationComplete=false` → `FAIL` |
| 2B.3-T8 | воспроизводимость | hash совпадает при повторной сборке из тех же наблюдений |
| 2B.3-T9 | 9108, 7 дней | 7 строк, 0 пропусков (по данным Stage 2A) |
| 2B.3-T10 | 7745 | canonical 7745 не перезаписывается |

### 3.6 Критерии приёмки
1. Canonical строится для 9108 из реальных наблюдений 2B.2.
2. Quality gate различает PASS/PARTIAL/FAIL.
3. Существующий canonical 7745 не изменяется.
4. Тесты 2B.3-T1…T10 зелёные.

### 3.7 Откат
Canonical-файлы новых магазинов удаляются вручную; 7745 не затрагивается; код отключается флагом.

---

## 4. Stage 2B.4 — Shop-scoped Read Model

### 4.1 Цель
Добавить `shopNo` во все девять read-model маршрутов с полной изоляцией и обратной совместимостью.

### 4.2 Изменяемые файлы

| Файл | Изменение |
|---|---|
| `src/server/routes.ts` | `parseShopNo(query)`; передача `shopNo` в модели |
| `src/server/services/read-models.ts` | shop-scoped источники |
| `src/server/services/forecasting-read-models.ts` | shop-scoped shadow/forecast |
| `src/server/sources.ts` | `canonicalPath(shopNo)`, `shadowDir(shopNo)`, `sqlitePath()`; 7745 default |
| `src/server/api.ts` | `meta.shopNo`, `meta.shopDefaulted` |
| `src/web/*` | передача `shopNo` из AppShopState (отдельная FE-приёмка) |

### 4.3 Правила
- Без `shopNo` → 7745 + `meta.shopNo="7745"`, `meta.shopDefaulted=true`.
- Неизвестный магазин → `UNKNOWN_SHOP` (400), без fallback.
- Данные магазина без canonical → `not_available` с причиной (`HISTORY_NOT_READY`/`METRIC_NOT_CONFIRMED`).
- Каждый ответ содержит `meta.shopNo`.
- Capabilities вычисляются сервером.

### 4.4 Тесты

| ID | Сценарий | Ожидание |
|---|---|---|
| 2B.4-T1 | 9 маршрутов без shopNo | байт-в-байт 7745 + `meta.shopDefaulted` |
| 2B.4-T2 | 7745 с shopNo | идентично 2B.4-T1 |
| 2B.4-T3 | 9108 | shop-scoped / `not_available` |
| 2B.4-T4 | неизвестный магазин | `UNKNOWN_SHOP` |
| 2B.4-T5 | cross-shop | данные другого магазина недоступны |
| 2B.4-T6 | shadow 7745 | не затронут |
| 2B.4-T7 | capabilities | соответствуют readiness |
| 2B.4-T8 | семантика `PROVISIONAL` | `canViewForecasts=false` |

### 4.5 Критерии приёмки
1. Все девять маршрутов принимают `shopNo`.
2. 7745-ответы не изменились (кроме аддитивных `meta`).
3. Изоляция подтверждена тестами.
4. Capabilities не дают ложной готовности.

### 4.6 Откат
`shopNo` — аддитивный параметр; удаление обработки возвращает прежнее поведение. Пути 7745 не меняются.

---

## 5. Миграционный план (только проектирование)

| Объект | Изменение | Обратная совместимость |
|---|---|---|
| `extraction_jobs` | + `source_profile_id`, `metric_profile_ids`, `time_field`, `time_grain`, `config_version`, `idempotency_key` | `NULL` для старых записей; чтение с fallback на дефолты профиля |
| `shop_observations` | + `metric_profile_id` (или view) | 4 legacy-колонки сохраняются |
| Индексы | `idx_jobs_shop_status`, `idx_obs_shop_ts`, `idx_jobs_idempotency` | создаются аддитивно |
| Backfill | 7745 → `config_version="legacy-7745"` | только `NULL`-поля; данные не переписываются |
| canonical | новый каталог на магазин | 7745-файл не перемещается |

**Правила:** миграции идемпотентны (`IF NOT EXISTS`); тестируются на копии SQLite; при несовместимости `schema_migrations` — предупреждение и пропуск регистрации (уже реализовано в `jobs-schema.ts:70-90`).

**В Stage 2B.1 миграции не создаются и не выполняются.**

---

## 6. Сводная матрица будущих тестов (20 сценариев)

| # | Сценарий | Слой | Стадия |
|---|---|---|---|
| 1 | 7745 регрессия | Read Model | 2B.4 |
| 2 | 9108 saved metric + `date_supply/P1D` | Adapter/Canonical | 2B.2/2B.3 |
| 3 | Неизвестный магазин | Identity/API | 2B.4 |
| 4 | Источник недоступен | Adapter | 2B.2 |
| 5 | Метрика отсутствует | Metric Profile | 2B.2 |
| 6 | Семантика `PROVISIONAL` | Capabilities | 2B.4 |
| 7 | Неподдерживаемое время | Time Dimension | 2B.2 |
| 8 | Неверная гранулярность | Time Dimension | 2B.2 |
| 9 | NULL во времени | Quality | 2B.3 |
| 10 | Пропущенные даты | Quality | 2B.3 |
| 11 | Дубликаты | Quality | 2B.3 |
| 12 | Неполная пагинация | Adapter | 2B.2 |
| 13 | Чужой ShopNo | Isolation | 2B.2/2B.3 |
| 14 | Повторный запуск | Idempotency | 2B.2 |
| 15 | Два параллельных задания одного магазина | Runner | 2B.2 |
| 16 | Два разных магазина | Runner | 2B.2 |
| 17 | Отмена задания | Runner | 2B.2 |
| 18 | Ошибка и восстановление | Runner/Store | 2B.2 |
| 19 | Изменение профиля между созданием и выполнением | Config version | 2B.2 |
| 20 | Прогноз при `PROVISIONAL` | Forecast Profile | 2B.4 |

Полный `bun test` на Stage 2B.1 не запускается.

---

## 7. Риски и стоп-условия

| Риск | Митигация | Стоп-условие |
|---|---|---|
| Saved metric недоступна | использовать `metricName` + реестр | остановиться при `UNKNOWN_METRIC` |
| Numeric ID нестабилен | не использовать до подтверждения | — |
| Дневная гранулярность не для всех периодов | bounded preflight | остановиться при `DAILY_GRAIN_FAILED` |
| Регрессия 7745 | default-путь + снапшоты | остановиться при отличии |
| Смешение магазинов | `shopno` в группировке + проверка | `ISOLATION_VIOLATION` |
| Разрастание файлов > 200 строк | вынос модулей | рефакторинг до кода |
| Миграция ломает схему | аддитивные колонки + тест на копии | не применять миграцию |

---

## 8. Порядок приёмки

1. 2B.2 — приёмка: saved metric + время + схема + тесты.
2. 2B.3 — приёмка: canonical + quality + тесты.
3. 2B.4 — приёмка: 9 маршрутов + capabilities + изоляция + тесты.
4. Только после этого — FE-подключение (`shopNo` в запросах) и визуальная приёмка.
