# MULTI-SHOP-2B.1 — АУДИТ ТЕКУЩЕЙ РЕАЛИЗАЦИИ M3

**Дата:** 2026-11-30
**Ветка:** `feature/multi-shop-2-extraction`
**HEAD:** `1c1fdf79a882b971594d5894128b8a9ddcc3a5a7` (проверен `git rev-parse HEAD`)
**Режим:** только чтение. Production-код, данные, БД, `.env`, API не изменялись. Сетевых запросов — 0.
**Статус:** документ гармонизирован в Stage 2B.1.1; статусы приведены к единому набору (см. §14).

Аудит выполнен по фактическому коду HEAD, а не по прежним отчётам. Все ссылки — на файлы и функции репозитория.

---

## 1. Карта модулей M3

| Модуль | Строк | Роль | Экспорты |
|---|---:|---|---|
| `src/server/shops/shop-identity.ts` | 43 | Канонизация ShopNo | `ShopNo`, `ShopFieldType`, `normalizeShopNo`, `toSourceShopNo`, `matchesShopNo` |
| `src/server/shops/source-profile.ts` | 38 | Реестр источников | `SourceProfile`, `listSourceProfiles`, `getProfileByDatasetId`, `getActiveSourceProfile` |
| `src/server/shops/superset-adapter.ts` | 190 | Preflight/fetch | `prepareSourceInput`, `createSupersetAdapter`, `MULTI_SHOP_DB_DEFAULT`, `parseTimestamp`, `isRealIsoDateTime`, `SourceInputError` |
| `src/server/shops/superset-http.ts` | 93 | HTTP/ошибки/retry | `HttpTransport`, `SupersetHttpError`, `ChartApiError`, `callWithRetry`, `extractStatus`, `defaultTransport` |
| `src/server/shops/retry-context.ts` | 35 | Контекст повторов | `RetryContext`, `RetryCounters`, `createRetryContext`, `registerRetry`, `countersSum` |
| `src/server/shops/jobs-schema.ts` | 94 | Схема SQLite | `SCHEMA_VERSION`, `OBSERVATION_METRICS`, `migrate`, `observationHash`, `normalizeObservation`, `JOB_STATUSES`, `JobStatus` |
| `src/server/shops/jobs-store.ts` | 186 | Хранилище заданий | `JobsStore`, `NormalizedObservation`, `JobRecord`, `VerifyExpectation`, `VerifyResult`; методы `createJob`, `createJobExclusive`, `getJob`, `listJobs`, `updateJob`, `appendEvent`, `listEvents`, `saveObservations`, `saveQuality`, `listQuality`, `verifyStorage`, `readObservations`, `finalizeJob`, `markFinalizationFailed`, `recoverInterrupted`, `close` |
| `src/server/shops/jobs-runner.ts` | 173 | Очередь и исполнение | `Runner`, `SourceAdapter`, `PreflightInput`, `PreflightReport`, `FetchResult`, `PageResult`, `RunOptions`, `CancelledError`, `createRunner` |
| `src/server/shops/jobs-finalize.ts` | 61 | Терминальные статусы | `TERMINAL_STATUSES`, `finalizeJobInDb`, `markFinalizationFailedInDb`, `FinalizationError` |
| `src/server/shops/jobs-runner-finalize.ts` | 56 | Финализатор runner | `createFinalizer`, `FinalizerOptions` |
| `src/server/shops/extraction-api.ts` | 136 | HTTP-маршруты заданий | `multiShopRoutes`, `MultiShopApiDeps`, `validateJobInput`, `isCalendarDate` |
| `src/server/shops/shop-lookup.ts` | 68 | Lookup магазина | `createShopLookupService`, `interpretLookupResponse`, `ShopLookupService`, `ShopLookupResult`, `ShopLookupCode` |
| `src/server/shops/index.ts` | 33 | Композиция | `createMultiShopApi`, `multiShopStore`, `MULTI_SHOP_DB_DEFAULT` |

**Вызывающие компоненты:** `src/server/app.ts:6,70-72` монтирует `createMultiShopApi()` при `MULTI_SHOP_DISABLED !== "1"`; `src/server/routes.ts` — legacy-маршруты (не M3).

---

## 2. Shop Identity

**Фактический контракт** (`shop-identity.ts:1-43`):

```ts
type ShopNo = string & { readonly __brand: "ShopNo" };
type ShopFieldType = "integer" | "string";
normalizeShopNo(value: unknown): ShopNo | null;       // ^\d{3,6}$
toSourceShopNo(shopNo: ShopNo, type: ShopFieldType): number | string | null;
matchesShopNo(actual: unknown, expected: ShopNo, type: ShopFieldType): boolean;
```

**Инварианты:** 3–6 цифр; ведущие нули значимы как строка, но для `integer` значение с ведущим нулём не представимо → `null`; `matchesShopNo` сравнивает с учётом типа поля.

**Потребители:** `prepareSourceInput` (`superset-adapter.ts:50-58`), `shop-lookup.ts:31`, `jobs-runner.ts`.

**Тесты:** `tests/server/shop-identity.test.ts`, `tests/server/shop-lookup.test.ts`, `tests/server/multi-shop-lookup.test.ts`.

**Вывод:** контракт полностью переиспользуем, изменений не требует.

---

## 3. Source Profile

**Фактический контракт** (`source-profile.ts:4-10`):

```ts
interface SourceProfile {
  id: string;
  datasetId: number;
  shopField: string;
  timeField: string;
  shopFieldType: ShopFieldType;
}
```

**Реестр:** единственный профиль `DARKSTORE_3035` (`source-profile.ts:13-19`): `datasetId=3035`, `shopField="shopno"`, `timeField="date_order"`, `shopFieldType="integer"`. `REGISTRY` заморожен; `getProfileByDatasetId` не делает fallback на 3035.

**Ограничения:**
1. Нет `defaultTimeField`, `dailyTimeField`, `supportedTimeFields`, `supportedGrains`, `timezone`, `metricProfileIds`, `version`.
2. `timeField` жёстко `date_order` — для дневной агрегации нужен `date_supply` (D-2).
3. Нет статуса проверки временных полей (D-2, §4.3 задания).

**Тесты:** `tests/server/source-profile.test.ts`, `tests/server/multi-shop.test.ts`.

---

## 4. Superset Adapter

### 4.1 Preflight (`superset-adapter.ts:119-143`)

- `prepareSourceInput` → `SourceInputError` (`SOURCE_PROFILE_NOT_FOUND`/`INVALID_SHOPNO`/`INVALID_SHOPNO_FOR_PROFILE`).
- Запрос `COUNT(*)` + `COUNT(DISTINCT timeField)` + `MIN/MAX(timeField)` по фильтру магазина.
- `fieldsAvailable` проверяет колонки `METRICS` и `timeField`; `sourceAvailable = missingFields.length === 0`.
- Возвращает `totalRawRows`, `uniqueTimestamps`, `firstTs`, `lastTs`, `warnings`.

### 4.2 Fetch (`superset-adapter.ts:146-186`)

- `simple(column, aggregate, label)` (`:19`) — **только физические колонки**.
- `METRICS = ["qty_collected","restr_orders","was_collected","darkkitchen_ordered"]` (`:12`).
- Пагинация `row_offset`/`row_limit`, `orderby` по `timeField`.
- Построчная проверка `matchesShopNo` → `foreignRecords`; дубликаты по `normalizeObservation` → `droppedDuplicates`.

**Ключевой разрыв:** Saved Metric `qty_orders_delivered` не поддерживается: `simple()` строит `SIMPLE`-выражение по колонке; механизма передачи сохранённого имени метрики нет. Preflight проверяет только колонки, поэтому saved metric не видит.

**Тесты:** `tests/server/superset-adapter.test.ts`, `multi-shop-retry-isolation.test.ts`.

---

## 5. HTTP / Retry

**`superset-http.ts`:** `HttpTransport` (`authenticate`, `get`, `post`), `SupersetHttpError`, `ChartApiError`, `callWithRetry` (3 попытки, backoff, 429/5xx), `extractStatus`, `defaultTransport`.

**`retry-context.ts`:** один `RetryContext` на runId; счётчики `loginRetries/metadataRetries/fetchRetries/totalRetries`; `authenticated` — повторная аутентификация после успеха не выполняется.

**Ограничение:** `callWithRetry` применяется и к data-запросу; для bounded preflight нужен режим без retry (Stage 2A использовал `SqlLabClient.post` напрямую).

---

## 6. Jobs Schema / Store

**Таблицы** (`jobs-schema.ts:31-91`): `extraction_jobs`, `shop_observations`, `extraction_events`, `extraction_quality`; миграции идемпотентны (`IF NOT EXISTS`), версия регистрируется в `schema_migrations` (`:70-90`).

**`extraction_jobs`:** `id`, `shop_no`, `dataset_id`, `requested_from`, `requested_to`, `page_size`, `status`, `started_at`, `finished_at`, `rows_received`, `observations_count`, `pages_count`, `error_message`, `created_at`.

**`shop_observations`:** `id`, `run_id`, `shop_no`, `ts_ms`, `ts_iso`, `rows_total`, 4 legacy-метрики, `observation_hash`, `created_at`; уникальный индекс `(run_id, observation_hash)`.

**Статусы** (`jobs-schema.ts:93`): `QUEUED`, `PREFLIGHT`, `RUNNING`, `NORMALIZING`, `SAVING`, `VERIFYING`, `SUCCESS`, `PARTIAL`, `NO_DATA`, `FAILED`, `CANCELLED`, `INTERRUPTED`.

**Ограничения:**
1. `OBSERVATION_METRICS` фиксированы 4 колонками; `observationHash` использует их.
2. Нет `source_profile_id`, `source_profile_version`, `metric_profile_ids`, `metric_profile_versions`, `time_field`, `time_grain`, `timezone`, `timezone_status`, `config_version`, `idempotency_key`.
3. Нет immutable snapshot конфигурации (D-8/§4.8 задания).

**Тесты:** `multi-shop-storage-api.test.ts`, `multi-shop-jobs.test.ts`, `multi-shop-jobs-verification.test.ts`, `multi-shop-finalization.test.ts`, `multi-shop-migration.test.ts`.

---

## 7. Jobs Runner

**Контракты** (`jobs-runner.ts:38-50`):

```ts
interface SourceAdapter {
  preflight(input: PreflightInput, options?): Promise<PreflightReport>;
  fetch(input: PreflightInput, options): Promise<FetchResult>;
}
interface Runner {
  createJob(input: PreflightInput & { pageSize: number }): string;
  createJobId(): string;
  run(jobId: string): Promise<void>;
  cancel(jobId: string): boolean;
  finalizationErrors(): string[];
  pending(): number;
}
```

**Поток:** `PREFLIGHT` → `RUNNING` → `NORMALIZING` → `SAVING` → `VERIFYING` → `SUCCESS/PARTIAL/NO_DATA/FAILED/CANCELLED/INTERRUPTED`.

**Механика:** цепочка `chain.then` (`:56-68`), `queued`, `CancelledError`, `createFinalizer`; `foreignRecords` → `FAILED/MIXED_DATA` (`:125-126`); `NO_DATA` при 0 наблюдений (`:162`). Сверка хранилища — `JobsStore.verifyStorage` (`jobs-store.ts:128-172`).

**Ограничения:** нет `idempotencyKey`, `configVersion`, `metricProfileId`, `timeField`, `timeGrain`; нет ссылки на quality/canonical.

**Тесты:** `multi-shop-jobs.test.ts`, `multi-shop-jobs-hardening.test.ts`, `multi-shop-concurrent-jobs.test.ts`.

---

## 8. Extraction API

**Маршруты** (`extraction-api.ts:45-136`):

| Метод | Путь | Назначение |
|---|---|---|
| POST | `/api/multi-shop/jobs` | создать задание (`201`; `409 JOB_ALREADY_ACTIVE`) |
| GET | `/api/multi-shop/jobs` | список |
| GET | `/api/multi-shop/jobs/:id` | детали |
| GET | `/api/multi-shop/jobs/:id/events` | события |
| GET | `/api/multi-shop/jobs/:id/results` | наблюдения |
| GET | `/api/multi-shop/jobs/:id/quality` | quality |
| GET | `/api/multi-shop/jobs/:id/storage` | проверка хранилища (терминальные статусы) |
| POST | `/api/multi-shop/jobs/:id/cancel` | отмена |
| POST | `/api/multi-shop/preflight` | preflight |
| GET | `/api/multi-shop/shops/:shopNo` | lookup |

**Ограничения:** вход `{ shopNo, datasetId, from, to, pageSize }` (`validateJobInput`, `:30-43`); нет `sourceProfileId`, `metricProfileIds`, `timeField`, `timeGrain`, `idempotencyKey`; `datasetId` берётся из тела (допускает произвольный dataset) — противоречит §4.8 задания.

**Тесты:** `multi-shop-storage-api.test.ts`, `multi-shop-lookup.test.ts`.

---

## 9. Quality

**Проверки хранилища** (`jobs-store.ts:128-172`, `verifyStorage`): `counts_match`, `row_balance`, `hash_set`, `time_bounds`, `recomputed_mismatches`, `sqlite_foreign`, `sqlite_duplicates`; результат `SQLITE_VERIFY_PASS | SQLITE_VERIFY_FAIL | VERIFICATION_INCOMPLETE`. `foreignRecords` → `MIXED_DATA` — `jobs-runner.ts:125-126`.

**Ограничения:** нет проверки дневной гранулярности, календарных пропусков, NULL-политики, дублей дневного ключа, сверки с canonical. Нет разделения технического качества и бизнес-семантики.

---

## 10. Legacy API и Read Model

`src/server/routes.ts:1-127`. **FACT:** зарегистрированы `/api/health` (инфраструктурный) и **9** аналитических GET-маршрутов `/api/v1/*`:

| # | Маршрут | Источник | Тип |
|---|---|---|---|
| — | `/api/health` | — | инфраструктурный (не Read Model) |
| 1 | `/api/v1/overview` | `services.readModels.overview()` | аналитический |
| 2 | `/api/v1/history` | `history()` | аналитический |
| 3 | `/api/v1/history/coverage` | `coverage()` | аналитический |
| 4 | `/api/v1/shadow/forecasts` | `shadowForecasts()` | аналитический |
| 5 | `/api/v1/shadow/reconciliations` | `reconciliations()` | аналитический |
| 6 | `/api/v1/shadow/monitor` | `monitor()` | аналитический |
| 7 | `/api/v1/forecasts/quality` | `forecastsQualityModel()` | аналитический |
| 8 | `/api/v1/forecasts` | `forecastsListModel()` | аналитический |
| 9 | `/api/v1/forecasts/errors` | `forecastErrorsModel()` | аналитический |

**Расхождение (зафиксировано):** задание Stage 2B.1.1 называет «8 аналитических `/api/v1/*` маршрутов». Фактический код содержит **9** (`routes.ts:14-119`). Расхождение не блокирующее; в документах используется фактический перечень (9), а `/api/health` отделён как инфраструктурный и **не** считается Read Model маршрутом. Решение по namespace — §4.7 harmonization-отчёта.

**Общий признак:** все аналитические маршруты читают `src/server/sources.ts` с константами `SHOP_NO="7745"`, `SLICE_ID=20624`, `TARGET_METRIC="qty_orders_delivered"`, `CANONICAL_CSV`, `SHADOW_DIR`, `SQLITE`. Параметра `shopNo` нет.

**Тесты:** `tests/server/ui-2-3.test.ts`, `ui-2-2.test.ts`, `ui-2-4.test.ts`, `ui-2-5.test.ts`, `ui-2-6.test.ts`, `ui-2-7.test.ts`, `ui-2-8.test.ts`.

---

## 11. Sources (7745-привязки)

`src/server/sources.ts:15-28`:

```ts
SHOP_NO = "7745"; SLICE_ID = 20624; TARGET_METRIC = "qty_orders_delivered";
CANONICAL_CSV = "data/processed/forecasting/7745/canonical_daily_delivered_orders.csv";
SHADOW_DIR = "data/shadow/7745"; SQLITE = "data/forecast/forecasting.sqlite";
```

**Ограничение:** нет параметризации по магазину; `sources.ts` — единственная точка жёсткой привязки к 7745. `src/server/api.ts:17` фиксирует `SEMANTICS_STATUS = "PROVISIONAL"`.

---

## 12. Матрица переиспользования

| Компонент | Переиспользовать как есть | Требует расширения | Требует замены |
|---|---|---|---|
| Shop Identity | ✅ | — | — |
| Source Profile | — | ✅ (`defaultTimeField`, `dailyTimeField`, `supportedTimeFields`, `supportedGrains`, `timezone`, `version`) | — |
| Adapter: preflight | — | ✅ (saved metrics, daily grain) | — |
| Adapter: fetch | — | ✅ (saved metric name, metric registry) | — |
| HTTP / Retry / RetryContext | ✅ | — | — |
| Jobs Schema | — | ✅ (snapshot-поля, идемпотентность) | — |
| Jobs Store | — | ✅ (новые поля/запросы) | — |
| Jobs Runner | — | ✅ (конфиг в задании, idempotency) | — |
| Extraction API | — | ✅ (`sourceProfileId`, `metricProfileIds`, `timeField`, `timeGrain`) | — |
| Quality | — | ✅ (daily, NULL, calendar, canonical) | — |
| Legacy Read Model `/api/v1/*` | ✅ (не менять) | — | — |
| New Multi-Shop Read Model | — | — | ✅ (новый namespace) |
| Sources | — | — | ✅ (параметризация путей) |
| Lookup | ✅ | — | — |

---

## 13. Выводы аудита

1. **M3 — зрелый контур для колонок:** очередь, retry, отмена, изоляция, quality, API, тесты.
2. **Главный разрыв — метрики:** `simple()` и `METRICS` не поддерживают saved metrics.
3. **Второй разрыв — время:** `timeField` жёстко `date_order`; `date_supply/P1D` не поддержан.
4. **Третий разрыв — конфигурация:** нет immutable snapshot и версий профилей (D-8/§4.8).
5. **Четвёртый разрыв — read model:** legacy-маршруты жёстко читают 7745; новый namespace отсутствует.
6. **Изоляция и качество уже есть** — расширять, а не переписывать.
7. **Совместимость 7745** достижима: legacy `/api/v1/*` не меняется; новый контур — отдельный namespace.

---

## 14. Гармонизированные целевые enum (ссылка)

Единый набор для всех документов Stage 2B:

```ts
type SourceAvailability = "UNKNOWN" | "AVAILABLE" | "UNAVAILABLE" | "NOT_CONFIGURED";
type MetricSemanticsStatus = "NOT_ASSESSED" | "PROVISIONAL" | "CONFIRMED" | "NOT_AVAILABLE";
type DataReadiness = "NOT_COLLECTED" | "COLLECTING" | "PARTIAL_HISTORY" | "HISTORY_READY" | "DATA_ERROR";
type ForecastReadiness = "FORECAST_DISABLED" | "FORECAST_NOT_READY" | "FORECAST_READY" | "FORECAST_ERROR";
type TimeFieldStatus = "NOT_ASSESSED" | "TECHNICALLY_SUPPORTED" | "DAILY_GRAIN_VERIFIED" | "SEMANTICS_CONFIRMED";
type TimezoneStatus = "NOT_CONFIRMED" | "ASSUMED" | "CONFIRMED";
type CanonicalOperation = "NONE" | "SUM" | "WEIGHTED_MEAN";
// JobStatus — существующий enum M3, не меняется (jobs-schema.ts:93)
```

Полные таблицы переходов — в `docs/reports/multi-shop-2b-1-1-contract-harmonization.md`.
