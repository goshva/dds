# MULTI-SHOP-2B.1 — ПЛАН РЕАЛИЗАЦИИ STAGE 2B.2–2B.4

**Дата:** 2026-11-30 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `1c1fdf79a882b971594d5894128b8a9ddcc3a5a7`
**Режим:** план. Ничего не реализовано.
**Статус:** гармонизировано в Stage 2B.1.1; решения D-1…D-8 учтены.

Общие правила: production-файлы ≤ 200 строк; каждая стадия — отдельная приёмка; legacy 7745 не ломается; `MULTI_SHOP_DISABLED=1` — аварийный выключатель; пилот магазинов строго 7745 → 9108 → 8889 (D-7).

---

## 1. Последовательность и зависимости

```text
2B.2 (M3 Saved Metric Support)  ──►  2B.3 (Canonical Builder & Quality Gate)  ──►  2B.4 (Multi-Shop Read Model)
```

2B.3 требует наблюдений 2B.2; 2B.4 требует canonical 2B.3. Параллелить нельзя. Frontend Integration — отдельный последующий этап (вне 2B).

---

## 2. Stage 2B.2 — M3 Saved Metric Support

### 2.1 Scope (только это)

- метрика: **только** `qty_orders_delivered`;
- Saved Metric идентифицируется по `datasetId + metricName`;
- Source Profile для dataset 3035;
- `date_supply/P1D` в пилотном режиме;
- Metric Profile Registry;
- Time Dimension;
- immutable Job snapshot;
- аддитивное расширение Jobs Schema;
- проверка изоляции `shopno`;
- тесты на mock-ответах;
- регрессия 7745.

### 2.2 Вне scope

Canonical Builder; массовый сбор; 8889; дополнительные метрики (`qty_orders_*`, `share_*`, `sum_*`); прогнозирование; изменение legacy `/api/v1/*`.

### 2.3 Новые файлы

| Файл | Содержание |
|---|---|
| `src/server/shops/metric-profile.ts` | реестр `MetricProfile` (только `qty_orders_delivered`), `getMetricProfile`, `resolveMetricsForSource` |
| `src/server/shops/time-dimension.ts` | `TimeGrain`, `TimeFieldStatus`, `TimezoneStatus`, `resolveTimeDimension` |
| `src/server/shops/job-snapshot.ts` | `JobConfigSnapshot`, `freezeSnapshot`, `snapshotHash` |

### 2.4 Изменяемые файлы

| Файл | Изменение |
|---|---|
| `source-profile.ts` | + `defaultTimeField`, `dailyTimeField`, `supportedTimeFields`, `timeFieldStatus`, `supportedGrains`, `timezone`, `timezoneStatus`, `metricProfileIds`, `version` |
| `superset-adapter.ts` | preflight/fetch: saved metric по имени; `timeField`/`timeGrain` из snapshot; `groupBy: [shopField]` |
| `jobs-runner.ts` | `PreflightInput` расширяется snapshot-полями |
| `extraction-api.ts` | `validateJobInput`: `sourceProfileId`, `metricProfileIds`, `timeField`, `timeGrain`, `idempotencyKey`; `datasetId` — только из профиля |
| `jobs-schema.ts` | аддитивные колонки snapshot + идемпотентность |
| `jobs-store.ts` | запись/чтение snapshot; поиск по `idempotency_key`; `retryOfJobId` |

### 2.5 Ключевые функции

```ts
export function getMetricProfile(id: string): MetricProfile | null;
export function resolveMetricsForSource(source: SourceProfile, ids: string[]): { ok: true; metrics: MetricProfile[] } | { ok: false; code: string };
export function resolveTimeDimension(profile: SourceProfile, field: string, grain: TimeGrain): { ok: true; dim: TimeDimension } | { ok: false; code: string };
export function freezeSnapshot(req: ExtractionJobRequest, source: SourceProfile, metrics: MetricProfile[]): JobConfigSnapshot;
export function buildSavedMetricQuery(snapshot: JobConfigSnapshot, metric: MetricProfile): ChartQuery;
```

### 2.6 Запрос к Superset (пилот)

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

Правило: `metricName` — из реестра; `columns` всегда включает `shopField`.

### 2.7 Тесты

| ID | Сценарий | Ожидание |
|---|---|---|
| 2B.2-T1 | saved metric принят | `rowcount > 0`, нет `UNKNOWN_METRIC` |
| 2B.2-T2 | неизвестная метрика | `METRIC_PROFILE_NOT_FOUND` |
| 2B.2-T3 | метрика не из профиля | `METRIC_NOT_ALLOWED_FOR_SOURCE` |
| 2B.2-T4 | неподдерживаемое время | `TIME_FIELD_NOT_SUPPORTED` |
| 2B.2-T5 | неподдерживаемая гранулярность | `GRAIN_NOT_SUPPORTED` |
| 2B.2-T6 | `datasetId` в теле | игнорируется / 400 |
| 2B.2-T7 | изоляция магазина | `foreignRecords = 0` |
| 2B.2-T8 | идемпотентность | повторный ключ → тот же результат |
| 2B.2-T9 | SQL/expression в теле | отклонено |
| 2B.2-T10 | snapshot неизменяем | смена реестра не меняет job |
| 2B.2-T11 | 7745 регрессия | legacy не затронут |

### 2.8 Безопасность

Клиент не передаёт SQL, expression, datasetId, `metricName`; `timeField`/`timeGrain` валидируются; ответ проверяется построчно; snapshot без секретов.

### 2.9 Критерии приёмки

1. Job с saved metric и `date_supply/day` извлекает дневные данные для 9108.
2. Тесты 2B.2-T1…T11 зелёные (mock-ответы).
3. Legacy `/api/v1/*` не изменён; 7745 не затронут.
4. Production ≤ 200 строк/файл; `bunx tsc --noEmit` зелёный.

### 2.10 Откат

Колонки аддитивные (`NULL` для старых записей); откат = предыдущий коммит + `MULTI_SHOP_DISABLED=1`; данные не удаляются.

---

## 3. Stage 2B.3 — Canonical Builder & Quality Gate

### 3.1 Scope

- canonical дневного ряда 9108;
- отсутствие повторной агрегации Saved Metric (`canonicalOperation = NONE`);
- NULL и calendar gaps;
- дубли;
- provenance;
- качество;
- защита canonical 7745 от перезаписи.

Прогнозная готовность остаётся `FORECAST_DISABLED`.

### 3.2 Новые файлы

| Файл | Содержание |
|---|---|
| `src/server/shops/canonical-builder.ts` | `buildCanonical(observations, metricProfile, snapshot): CanonicalDataset` |
| `src/server/shops/quality-gate.ts` | `runQualityGate(dataset, expectations): QualityReport` |
| `src/server/shops/canonical-store.ts` | чтение/запись `data/processed/forecasting/<shopNo>/canonical_daily_<metric>.csv` |

### 3.3 Алгоритм (без повторного суммирования)

1. Получить дневные значения из Superset (уже агрегированы Saved Metric).
2. Проверить уникальность `(shopNo, metricProfileId, date)`.
3. Сохранить значение как есть — **не суммировать**.
4. NULL сохранить как `null`.
5. Пропущенные дни не заполнять; зафиксировать `calendarGaps`.
6. Сохранить provenance и `semanticsStatus=PROVISIONAL`.

### 3.4 Тесты

| ID | Сценарий | Ожидание |
|---|---|---|
| 2B.3-T1 | повторный запуск | canonical не дублируется, hash совпадает |
| 2B.3-T2 | пропущенный день | `calendarGaps > 0`, день не заполняется нулём |
| 2B.3-T3 | дубли дат | `CANONICAL_DUPLICATE_DATES` (без суммирования) |
| 2B.3-T4 | NULL | `null` сохраняется |
| 2B.3-T5 | NULL во времени | `NULL_TIME_VALUE` → rejected/quarantine |
| 2B.3-T6 | чужой магазин | `ISOLATION_VIOLATION` |
| 2B.3-T7 | неполная пагинация | `paginationComplete=false` → `FAIL` |
| 2B.3-T8 | воспроизводимость | hash совпадает при повторной сборке |
| 2B.3-T9 | 9108, 7 дней | 7 строк, 0 пропусков |
| 2B.3-T10 | 7745 | canonical 7745 не перезаписывается |
| 2B.3-T11 | нет повторного SUM | дневное значение равно ответу Superset |

### 3.5 Критерии приёмки

1. Canonical строится для 9108 из наблюдений 2B.2.
2. Дневные значения не суммируются повторно.
3. Quality Gate различает PASS/PARTIAL/FAIL и не меняет семантику.
4. Canonical 7745 не изменяется.

### 3.6 Откат

Canonical новых магазинов удаляется вручную; 7745 не затрагивается; код отключается флагом.

---

## 4. Stage 2B.4 — Multi-Shop Read Model

### 4.1 Scope

- отдельный Multi-Shop Read Model namespace `/api/multi-shop/shops/:shopNo/read-model/*`;
- получение данных по `shopNo`;
- capabilities;
- отсутствие fallback;
- полная изоляция;
- legacy `/api/v1/*` остаётся неизменным;
- 7745 — регрессионный эталон; 9108 — первый новый магазин; 8889 — после отдельной приёмки.

### 4.2 Новые/изменяемые файлы

| Файл | Изменение |
|---|---|
| `src/server/shops/read-model-api.ts` | **новый** namespace и маршруты |
| `src/server/shops/shop-catalog.ts` | **новый** capabilities |
| `src/server/shops/read-model-source.ts` | **новый** shop-scoped чтение canonical |
| `src/server/routes.ts` | **не меняется** (legacy) |
| `src/server/sources.ts` | **не меняется** для legacy; новый модуль читает пути по магазину |

### 4.3 Правила

- `shopNo` обязателен в новом namespace; fallback на 7745 запрещён.
- Неизвестный магазин → `UNKNOWN_SHOP`.
- Нет canonical → `not_available` (`HISTORY_NOT_READY`).
- `semanticsStatus=PROVISIONAL` → `forecastAvailable=false`, `forecastReadiness=FORECAST_DISABLED`.
- Legacy `/api/v1/*` и `/api/health` не изменяются.

### 4.4 Тесты

| ID | Сценарий | Ожидание |
|---|---|---|
| 2B.4-T1 | legacy 9 маршрутов | без изменений (байт-в-байт) |
| 2B.4-T2 | `/api/health` | не Read Model, не изменён |
| 2B.4-T3 | новый namespace 9108 | shop-scoped / `not_available` |
| 2B.4-T4 | неизвестный магазин | `UNKNOWN_SHOP` |
| 2B.4-T5 | cross-shop | данные другого магазина недоступны |
| 2B.4-T6 | shadow 7745 | не затронут |
| 2B.4-T7 | capabilities | соответствуют readiness |
| 2B.4-T8 | семантика `PROVISIONAL` | `forecastAvailable=false` |
| 2B.4-T9 | 8889 до приёмки | недоступен/`not_available` |

### 4.5 Критерии приёмки

1. Новый namespace работает для 9108.
2. Legacy `/api/v1/*` не изменился.
3. Изоляция подтверждена.
4. Capabilities не дают ложной готовности.

### 4.6 Откат

Новый namespace отключается флагом; legacy не затрагивается.

---

## 5. Миграционный план (проектирование)

| Объект | Изменение | Обратная совместимость |
|---|---|---|
| `extraction_jobs` | + snapshot-поля и `idempotency_key`, `retry_of_job_id` | `NULL` для старых записей |
| `shop_observations` | без изменений в 2B.2 (4 legacy-колонки) | сохраняются |
| Индексы | `idx_jobs_shop_status`, `idx_jobs_idempotency` | аддитивно |
| Backfill | 7745 → `config_version="legacy-7745"` | только `NULL`-поля |
| canonical | новый каталог на магазин | 7745-файл не перемещается |

Миграции идемпотентны; тестируются на копии SQLite; в Stage 2B.1.1 не создаются.

---

## 6. Матрица будущих тестов (20 сценариев)

| # | Сценарий | Слой | Стадия |
|---|---|---|---|
| 1 | 7745 регрессия (legacy API) | Legacy | 2B.4 |
| 2 | 9108 saved metric + `date_supply/P1D` | Adapter | 2B.2 |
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
| 14 | Повторный запуск (идемпотентность) | Idempotency | 2B.2 |
| 15 | Два параллельных задания одного магазина | Runner | 2B.2 |
| 16 | Два разных магазина | Runner | 2B.2 |
| 17 | Отмена задания | Runner | 2B.2 |
| 18 | Ошибка и восстановление | Runner/Store | 2B.2 |
| 19 | Изменение профиля после создания job | Snapshot | 2B.2 |
| 20 | Прогноз при `PROVISIONAL` | Forecast | 2B.4 |

Полный `bun test` на Stage 2B.1.1 не запускается.

---

## 7. Риски и стоп-условия

| Риск | Митигация | Стоп-условие |
|---|---|---|
| Повторное суммирование дневной Saved Metric | `canonicalOperation=NONE` + тест 2B.3-T11 | остановиться при обнаружении SUM |
| Saved metric недоступна | `datasetId + metricName` из реестра | `UNKNOWN_METRIC` |
| Дневная гранулярность не для всех периодов | bounded preflight | `DAILY_GRAIN_FAILED` |
| Изменение legacy 7745 | legacy не трогаем | отличие ответов |
| Смешение магазинов | `shopno` в группировке + проверка | `ISOLATION_VIOLATION` |
| Ложный прогноз при PROVISIONAL | `forecastEligible=false` | `FORECAST_READY` при PROVISIONAL |
| Файлы > 200 строк | вынос модулей | рефакторинг до кода |
| Миграция ломает схему | аддитивность + тест на копии | не применять миграцию |

---

## 8. Порядок приёмки

1. 2B.2 — saved metric + время + snapshot + схема + тесты.
2. 2B.3 — canonical + quality + тесты (без повторного SUM).
3. 2B.4 — новый namespace + capabilities + изоляция + тесты.
4. Отдельно — Frontend Integration (вне 2B).

Stage 2B.2 не начинать до отдельной приёмки Stage 2B.1.1.
