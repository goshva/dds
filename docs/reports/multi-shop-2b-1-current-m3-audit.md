# MULTI-SHOP-2B.1 — АУДИТ ТЕКУЩЕЙ РЕАЛИЗАЦИИ M3

**Дата:** 2026-11-30
**Ветка:** `feature/multi-shop-2-extraction`
**HEAD:** `3876b3082f9507c07639a6852626553be41c535e` (проверен `git rev-parse HEAD`)
**Режим:** только чтение. Production-код, данные, БД, `.env`, API не изменялись. Сетевых запросов — 0.

Аудит выполнен по фактическому коду HEAD, а не по прежним отчётам. Все ссылки — на файлы и функции репозитория.

---

## 1. Карта модулей M3

| Модуль | Строк | Роль | Экспорты |
|---|---:|---|---|
| `src/server/shops/shop-identity.ts` | 43 | Канонизация ShopNo | `ShopNo`, `ShopFieldType`, `normalizeShopNo`, `toSourceShopNo`, `matchesShopNo` |
| `src/server/shops/source-profile.ts` | 38 | Реестр источников | `SourceProfile`, `listSourceProfiles`, `getProfileByDatasetId`, `getActiveSourceProfile` |
| `src/server/shops/superset-adapter.ts` | 190 | Preflight/fetch/verify | `prepareSourceInput`, `createSupersetAdapter`, `MULTI_SHOP_DB_DEFAULT`, `parseTimestamp`, `isRealIsoDateTime` |
| `src/server/shops/superset-http.ts` | 93 | HTTP/ошибки/retry | `HttpTransport`, `SupersetHttpError`, `ChartApiError`, `callWithRetry`, `extractStatus`, `defaultTransport` |
| `src/server/shops/retry-context.ts` | 35 | Контекст повторов | `RetryContext`, `RetryCounters`, `createRetryContext`, `registerRetry`, `countersSum` |
| `src/server/shops/jobs-schema.ts` | 94 | Схема SQLite | `SCHEMA_VERSION`, `OBSERVATION_METRICS`, `migrate`, `observationHash`, `normalizeObservation`, `JOB_STATUSES` |
| `src/server/shops/jobs-store.ts` | 186 | Хранилище заданий | `JobsStore`, `NormalizedObservation`, `JobRecord`, `VerifyExpectation`, `VerifyResult`; методы `createJob`, `createJobExclusive`, `getJob`, `listJobs`, `updateJob`, `appendEvent`, `listEvents`, `saveObservations`, `saveQuality`, `listQuality`, `verifyStorage`, `readObservations`, `finalizeJob`, `markFinalizationFailed`, `recoverInterrupted`, `close` |
| `src/server/shops/jobs-runner.ts` | 173 | Очередь и исполнение | `Runner`, `SourceAdapter`, `PreflightInput`, `PreflightReport`, `FetchResult`, `PageResult`, `RunOptions`, `CancelledError`, `createRunner` |
| `src/server/shops/jobs-finalize.ts` | 61 | Терминальные статусы | `TERMINAL_STATUSES`, `finalizeJobInDb`, `markFinalizationFailedInDb`, `FinalizationError` |
| `src/server/shops/jobs-runner-finalize.ts` | 56 | Финализатор runner | `createFinalizer`, `FinalizerOptions` |
| `src/server/shops/extraction-api.ts` | 136 | HTTP-маршруты заданий | `multiShopRoutes`, `MultiShopApiDeps`, `validateJobInput`, `isCalendarDate` |
| `src/server/shops/shop-lookup.ts` | 68 | Lookup магазина | `createShopLookupService`, `interpretLookupResponse`, `ShopLookupService`, `ShopLookupResult`, `ShopLookupCode` |
| `src/server/shops/index.ts` | 33 | Композиция | `createMultiShopApi`, `multiShopStore`, `MULTI_SHOP_DB_DEFAULT` |

**Вызывающие компоненты:** `src/server/app.ts:6` монтирует `createMultiShopApi()` при `MULTI_SHOP_DISABLED !== "1"`; `src/server/routes.ts` — 9 read-model маршрутов (не M3).

---

## 2. Shop Identity

**Фактический контракт** (`shop-identity.ts:1-43`):

```ts
type ShopNo = string & { readonly __brand: "ShopNo" };
type ShopFieldType = "integer" | "string";
normalizeShopNo(value: unknown): ShopNo | null;       // ^[1-9]\d{2,11}$
toSourceShopNo(shopNo: ShopNo, type: ShopFieldType): number | string | null;
matchesShopNo(actual: unknown, expected: ShopNo, type: ShopFieldType): boolean;
```

**Инварианты:** ведущие нули запрещены; для `integer` значение приводится к `Number`; `matchesShopNo` сравнивает приведённые значения, а не строки.

**Потребители:** `prepareSourceInput` (`superset-adapter.ts:50-58`), `shop-lookup.ts:31`, `jobs-runner.ts`.

**Тесты:** `tests/server/multi-shop-lookup.test.ts`, `tests/server/multi-shop-retry-isolation.test.ts`.

**Ограничение:** контракт полностью переиспользуем, изменений не требует.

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
1. Нет `defaultTimeField`, `dailyGranularityField`, `supportedGrains`, `metrics`.
2. `timeField` жёстко `date_order` — для дневной агрегации нужен `date_supply`.
3. Нет `sourceName`/`table` (только datasetId).

**Тесты:** `tests/server/multi-shop.test.ts` (profile registry, unknown dataset).

---

## 4. Superset Adapter

### 4.1 Preflight (`superset-adapter.ts:119-140`)

```ts
preflight(input: PreflightInput): Promise<PreflightReport>
```

- `prepareSourceInput` → `SourceInputError` (`SOURCE_PROFILE_NOT_FOUND`/`INVALID_SHOPNO`/`INVALID_SHOPNO_FOR_PROFILE`).
- `periodFilters` по `timeField`; `datasetFilters` по `shopField`.
- `POST /chart/data` с `COUNT(*)` + `COUNT(DISTINCT timeField)` + `MIN/MAX(timeField)`.
- Проверка `columns` включает `METRICS` и `timeField`; `sourceAvailable = missingFields.length === 0`.
- Возвращает `totalRows`, `uniqueTimestamps`, `firstTs`, `lastTs`, `warnings`.

### 4.2 Fetch (`superset-adapter.ts:141-186`)

```ts
fetch(input, page): Promise<FetchResult>
```

- `simple(column, "SUM", label)` — **только физические колонки** (`superset-adapter.ts:19`).
- `METRICS = ["qty_collected","restr_orders","was_collected","darkkitchen_ordered"]` (`:12`).
- Пагинация `row_offset`/`row_limit`, `orderby` по `timeField`.
- `verify` — `counts`, `row_balance`, `hash_set`, `time_bounds`, `timestamps`, `counts_consistent`, `pagination_complete`, `retries`.

**Ключевой разрыв:** Saved Metric `qty_orders_delivered` не поддерживается: `simple()` строит `SIMPLE`-выражение по колонке; готового `expressionType: "SQL"`/`label`-контракта нет. Preflight проверяет только колонки, поэтому saved metric не видит.

**Тесты:** `tests/server/multi-shop.test.ts`, `multi-shop-retry-isolation.test.ts`, `multi-shop-hardening.test.ts`.

---

## 5. HTTP / Retry

**`superset-http.ts`:** `HttpTransport` (`authenticate`, `get`, `post`), `SupersetHttpError` (status/transient/retryAfter), `ChartApiError` (result.error), `callWithRetry` (3 попытки, backoff, 429/5xx), `extractStatus`, `defaultTransport` (SupersetClient + SqlLabClient + CSRF).

**`retry-context.ts`:** один `RetryContext` на runId; счётчики `loginRetries/metadataRetries/fetchRetries/totalRetries`; `authenticated` — повторная аутентификация после успеха не выполняется.

**Ограничение:** `callWithRetry` применяется и к data-запросу; для bounded preflight нужен режим без retry (Stage 2A использовал `SqlLabClient.post` напрямую).

---

## 6. Jobs Schema / Store

**Таблицы** (`jobs-schema.ts:32-69`): `extraction_jobs`, `shop_observations`, `extraction_events`, `extraction_quality`.

**Поля `extraction_jobs`:** `run_id PK`, `shop_no`, `dataset_id`, `status`, `from_ts`, `to_ts`, `page_size`, `rows_received`, `observations_count`, `pages_count`, `error_message`, `created_at`, `started_at`, `finished_at`, `retry_counters`, `version`.

**Поля `shop_observations`:** `run_id`, `shop_no`, `ts`, `metric`, `value`, `row_hash`, `observation_hash`; уникальность `(run_id, observation_hash)`.

**Статусы:** `QUEUED`, `PREFLIGHT`, `RUNNING`, `NORMALIZING`, `SAVING`, `VERIFYING`, `SUCCESS`, `PARTIAL`, `NO_DATA`, `FAILED`, `CANCELLED`, `INTERRUPTED` (`jobs-schema.ts:93`).

**Ограничения:**
1. `OBSERVATION_METRICS` фиксированы 4 колонками; `observationHash` использует их.
2. Нет `metric_profile_id`, `time_field`, `time_grain`, `config_version`, `idempotency_key`.
3. Нет `canonical_dataset`/`quality_report` как сущностей.
4. `foreignRecords`/изоляция — только в `verify` и quality, не в схеме.

**Тесты:** `tests/server/multi-shop-storage-api.test.ts`, `multi-shop-jobs.test.ts`, `multi-shop-jobs-verification.test.ts`, `multi-shop-jobs-finalization.test.ts`, `multi-shop-migration.test.ts`.

---

## 7. Jobs Runner

**Контракты** (`jobs-runner.ts:38-50`):

```ts
interface SourceAdapter {
  preflight(input: PreflightInput, options?: { runId?: string; onRetry?: (event: RetryEvent) => void; retryContext?: RetryContext }): Promise<PreflightReport>;
  fetch(input: PreflightInput, options: { pageSize: number; maxPages: number; onPage: (page: PageResult) => void; isCancelled?: () => boolean; runId?: string; onRetry?: (event: RetryEvent) => void; retryContext?: RetryContext }): Promise<FetchResult>;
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

**Механика:** цепочка `chain.then` (`jobs-runner.ts:56-68`), счётчик `queued`, `CancelledError`, `createFinalizer` (`jobs-runner-finalize.ts`), проверка `foreignRecords` → `FAILED/MIXED_DATA` (`jobs-runner.ts:125-126`), `NO_DATA` при 0 наблюдений (`:162`). Сверка хранилища выполняет `JobsStore.verifyStorage` (`jobs-store.ts:128-172`).

**Ограничения:** нет `idempotencyKey`, `configVersion`, `metricProfileId`, `timeField`, `timeGrain`; нет ссылки на `quality_report`/`canonical`.

**Тесты:** `multi-shop-jobs.test.ts`, `multi-shop-jobs-hardening.test.ts`, `multi-shop-retry-isolation.test.ts`.

---

## 8. Extraction API

**Маршруты** (`extraction-api.ts:20-136`):

| Метод | Путь | Назначение |
|---|---|---|
| POST | `/api/multi-shop/jobs` | создать задание (`201`; `409 JOB_ALREADY_ACTIVE`) |
| GET | `/api/multi-shop/jobs` | список |
| GET | `/api/multi-shop/jobs/:runId` | детали |
| GET | `/api/multi-shop/jobs/:runId/events` | события |
| GET | `/api/multi-shop/jobs/:runId/results` | наблюдения |
| GET | `/api/multi-shop/jobs/:runId/quality` | quality |
| GET | `/api/multi-shop/jobs/:runId/storage` | проверка хранилища (терминальные статусы) |
| POST | `/api/multi-shop/jobs/:runId/cancel` | отмена |
| POST | `/api/multi-shop/preflight` | preflight |
| GET | `/api/multi-shop/shops/:shopNo` | lookup |

**Ограничения:** вход `{ shopNo, datasetId, from, to, pageSize }`; нет `metricProfileIds`, `timeField`, `timeGrain`, `configVersion`; `datasetId` берётся из тела, а не из профиля.

**Тесты:** `multi-shop-storage-api.test.ts`, `multi-shop-lookup.test.ts`.

---

## 9. Quality

**Проверки хранилища** (`jobs-store.ts:128-172`, `verifyStorage`): `counts_match`, `row_balance`, `hash_set`, `time_bounds`, `recomputed_mismatches`, `sqlite_foreign`, `sqlite_duplicates`; результат `SQLITE_VERIFY_PASS | SQLITE_VERIFY_FAIL | VERIFICATION_INCOMPLETE`. `foreignRecords` → `MIXED_DATA` — в `jobs-runner.ts:125-126`.

**Ограничения:** нет проверки дневной гранулярности, календарных пропусков, NULL-политики, сверки с canonical.

---

## 10. Read Model (9 маршрутов)

`src/server/routes.ts:1-55`:

| Маршрут | Источник | Зависимость от 7745 |
|---|---|---|
| `/api/health` | — | нет |
| `/api/v1/overview` | `services.readModels.overview()` | `sources.ts` константы |
| `/api/v1/history` | `history()` | `CANONICAL_CSV` |
| `/api/v1/history/coverage` | `coverage()` | `CANONICAL_CSV` |
| `/api/v1/forecasts/quality` | `quality()` | `SQLITE` |
| `/api/v1/forecasts/errors` | `errors()` | `SQLITE` |
| `/api/v1/forecasts` | `forecasts()` | `SQLITE` |
| `/api/v1/shadow/forecasts` | `shadowForecasts()` | `SHADOW_DIR` |
| `/api/v1/shadow/reconciliations` | `reconciliations()` | `SHADOW_DIR` |
| `/api/v1/shadow/monitor` | `monitor()` | `SHADOW_DIR` |

**Общий признак:** все девять читают `src/server/sources.ts` с константами `SHOP_NO="7745"`, `SLICE_ID=20624`, `TARGET_METRIC="qty_orders_delivered"`, `CANONICAL_CSV`, `SHADOW_DIR`, `SQLITE`. Параметра `shopNo` нет.

**Тесты:** `tests/server/ui-2-3.test.ts`, `tests/server/ui-2-2.test.ts`, `tests/server/ui-2-4.test.ts`, `tests/server/ui-2-5.test.ts`, `tests/server/ui-2-6.test.ts`, `tests/server/ui-2-7.test.ts`, `tests/server/ui-2-8.test.ts`.

---

## 11. Sources (7745-привязки)

`src/server/sources.ts:15-27`:

```ts
SHOP_NO = "7745"; SLICE_ID = 20624; TARGET_METRIC = "qty_orders_delivered";
CANONICAL_CSV = "data/processed/forecasting/7745/canonical_daily_delivered_orders.csv";
SHADOW_DIR = "data/shadow/7745"; SQLITE = "data/forecast/forecasting.sqlite";
```

**Ограничение:** нет параметризации по магазину; `sources.ts` — единственная точка, где жёстко зашит 7745.

---

## 12. Матрица переиспользования

| Компонент | Переиспользовать как есть | Требует расширения | Требует замены |
|---|---|---|---|
| Shop Identity | ✅ | — | — |
| Source Profile | — | ✅ (`defaultTimeField`, `dailyGranularityField`, `supportedGrains`, `metrics`) | — |
| Adapter: preflight | — | ✅ (saved metrics, daily grain) | — |
| Adapter: fetch | — | ✅ (`expressionType: "SQL"`, metric registry) | — |
| Adapter: verify | — | ✅ (daily buckets, NULL, calendar) | — |
| Jobs Schema | — | ✅ (`metric_profile_id`, `time_field`, `time_grain`, `config_version`, `idempotency_key`) | — |
| Jobs Store | — | ✅ (новые поля/запросы) | — |
| Jobs Runner | — | ✅ (конфиг в задании, idempotency) | — |
| Extraction API | — | ✅ (`metricProfileIds`, `timeField`, `timeGrain`) | — |
| Quality | — | ✅ (daily, NULL, calendar, canonical) | — |
| Read Model | — | ✅ (shop-scoped) | — |
| Sources | — | — | ✅ (параметризация) |
| Lookup | ✅ | — | — |

---

## 13. Выводы аудита

1. **M3 — зрелый контур для колонок:** очередь, retry, отмена, изоляция, quality, API, тесты.
2. **Главный разрыв — метрики:** `simple()` и `METRICS` не поддерживают saved metrics; `qty_orders_delivered` не может быть извлечён текущим M3.
3. **Второй разрыв — время:** `timeField` жёстко `date_order`; дневная гранулярность `date_supply/P1D` не поддержана.
4. **Третий разрыв — конфигурация:** нет `metricProfileId`, `timeField`, `timeGrain`, `configVersion` в задании и схеме.
5. **Четвёртый разрыв — read model:** девять маршрутов жёстко читают 7745.
6. **Изоляция и качество уже есть** — их нужно расширить, а не переписывать.
7. **Совместимость 7745** достижима: legacy-путь остаётся, multi-shop — отдельный контур с явным выбором профиля.
