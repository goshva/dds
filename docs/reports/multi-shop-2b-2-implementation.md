# MULTI-SHOP-2B.2 — IMPLEMENTATION: M3 Saved Metric Support

**Дата:** 2026-11-30 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `e9b5c0229394eb682dc7e25ae33fa708f8fb273e`
**Режим:** реализация + тесты. Legacy `/api/v1/*`, canonical CSV 7745, shadow и legacy-таблицы SQLite не изменялись.
**Статус:** реализация — **DONE**; live-пилот — **BLOCKED** (см. `multi-shop-2b-2-pilot-summary.md`).

---

## 1. Что реализовано

### 1.1 Новые модули

| Файл | Строк | Назначение |
|---|---:|---|
| `src/server/shops/metric-profile.ts` | 81 | Реестр метрик; зарегистрирована только `qty_orders_delivered` (`PROVISIONAL`, `canonicalOperation=NONE`, `forecastEligible=false`) |
| `src/server/shops/time-dimension.ts` | 42 | `TimeFieldStatus`, `TimezoneStatus`, `resolveTimeDimension` (проверка поля и гранулярности) |
| `src/server/shops/job-snapshot.ts` | 90 | `JobConfigSnapshot`, `freezeSnapshot`, `snapshotHash`, сериализация |
| `src/server/shops/metric-observations.ts` | 113 | Таблица `shop_metric_observations`, хеш, запись, независимая сверка |
| `src/server/shops/jobs-runner-metric.ts` | 64 | Этапы SAVE/VERIFY/QUALITY для Saved Metric без повторной агрегации |
| `src/server/shops/saved-metric-adapter.ts` | 193 | Отдельный путь Chart API для Saved Metrics (`date_supply/P1D`, `shopno` в фильтре и группировке) |
| `src/server/shops/jobs-verify-types.ts` | 24 | Вынесенные типы верификации (лимит 200 строк) |

### 1.2 Изменённые модули

| Файл | Строк | Изменение |
|---|---:|---|
| `source-profile.ts` | 66 | `dailyTimeField="date_supply"`, `defaultTimeField="date_order"`, `supportedTimeFields`, `timeFieldStatus`, `supportedGrains`, `timezone`+`timezoneStatus`, `metricProfileIds`, `version`; `getProfileById` |
| `jobs-schema.ts` | 110 | Аддитивные колонки `snapshot_json`, `idempotency_key`, `job_kind`, `retry_of_job_id`; таблица `shop_metric_observations` |
| `jobs-store.ts` | 192 | Snapshot в `JobRecord`, `findByIdempotencyKey`, методы metric-наблюдений; legacy-методы без изменений |
| `jobs-runner.ts` | 194 | `PreflightInput` расширен; `FetchResult.metricObservations`; ветка metric-этапов; legacy-путь сохранён |
| `extraction-api.ts` | 194 | `validateJobInput` принимает `metricProfileIds`/`timeField`/`timeGrain`/`idempotencyKey`; dataset берётся из профиля; идемпотентность |
| `index.ts` | 45 | `createDispatchAdapter`: Saved Metric vs колоночный контур |

Все изменённые и новые production-файлы ≤ 200 строк.

---

## 2. Контракты (реализованные)

- **Metric Profile:** единственная метрика `qty_orders_delivered`; `kind=superset_saved_metric`; `unit=orders`; `semanticsStatus=PROVISIONAL`; `allowedTimeFields=["date_supply"]`; `allowedGrains=["day"]`; `sourceAggregation=COUNT_DISTINCT`; `resultGrain=day`; `canonicalOperation=NONE`; `canonicalPersistenceAllowed=true`; `forecastEligible=false`; `version="v1"`.
- **Time Dimension:** `date_supply` = `DAILY_GRAIN_VERIFIED`; `date_order` = `TECHNICALLY_SUPPORTED`; `timezone=Europe/Moscow` со статусом `ASSUMED` (не подтверждена); `week`/`month` отклоняются.
- **Job snapshot:** `shopNo`, `sourceProfileId`+версия, `metricProfileIds`+версии, `datasetId`, `metricName`, `timeField`, `timeGrain`, `timezone`+статус, `from`, `to`, `queryParams`, `configVersion`, `idempotencyKey`; секреты не хранятся.
- **Saved Metric:** идентификация `datasetId + metricName`; SQL/expression от клиента не принимаются; `columns` включает `shopno`.
- **Canonical operation:** `NONE` — дневное значение сохраняется как получено, повторная агрегация запрещена.

---

## 3. Тесты и проверки

| Проверка | Результат |
|---|---|
| `bunx tsc --noEmit` | **exit 0** |
| Новые тесты `tests/server/multi-shop-saved-metric.test.ts` | **15 pass / 0 fail** |
| Регрессия M3 (13 файлов) | **106 pass / 0 fail** |
| Файлы изменённого контура > 200 строк | **нет** |
| Legacy `/api/v1/*` | не изменялись |
| Canonical Builder / Read Model / frontend | не реализованы (вне scope) |

Покрытые сценарии: реестр метрик, отклонение неизвестной метрики и чужого dataset, проверка времени и гранулярности, `parseDailyBucket`, preflight Saved Metric, fetch без повторной агрегации, форма запроса (только зарегистрированная метрика, без SQL), изоляция строк, дубликат дневного ключа, immutable snapshot без секретов, runner+store (SUCCESS, MIXED_DATA), отсутствие смешения магазинов.

---

## 4. Миграция (аддитивная, применена)

При открытии `data/forecast/forecasting.sqlite` модуль `migrate()` добавил:
- колонки `extraction_jobs`: `snapshot_json`, `idempotency_key`, `job_kind`, `retry_of_job_id`;
- таблицу `shop_metric_observations` и индексы.

**Проверка целостности legacy (read-only, после миграции):**

| Таблица | Строк |
|---|---:|
| `daily_metrics` | 6 881 (не изменено) |
| `raw_extractions` | 8 |
| `shops` | 1 |
| `domain_events` | 43 |
| `forecast_runs` / `forecast_results` / `forecast_evaluations` / `scenarios` / `scenario_results` / `audit_log` | 0 |
| `extraction_jobs` / `shop_observations` / `shop_metric_observations` | 0 / 0 / 0 |

Legacy-данные не изменялись; canonical CSV 7745, shadow и `/api/v1/*` не затрагивались.

---

## 5. Безопасность

- Клиент передаёт только `shopNo`, `sourceProfileId`, `metricProfileIds`, `from`, `to`, `timeField`, `timeGrain`, `idempotencyKey`.
- `datasetId` для Saved Metric берётся из доверенного профиля; несовпадение с телом → `INVALID_DATASET`.
- SQL/expression Saved Metric не принимаются; используется только зарегистрированное имя.
- Ответ проверяется построчно через `matchesShopNo`; чужой магазин → `foreignRecords` → `FAILED/MIXED_DATA`.
- Credentials, cookie и токены в snapshot, логи и отчёты не попадают.

---

## 6. Что не реализовано (вне scope Stage 2B.2)

Canonical Builder; canonical CSV новых магазинов; массовый сбор; остальные Saved Metrics; `share_*`/`sum_*`; прогнозирование (`FORECAST_DISABLED`); Shadow/Replay; изменение legacy `/api/v1/*`; новый Read Model API; frontend.

---

## 7. Ограничения

- Live-пилот не выполнен из-за недоступности источника (см. summary): `POST /api/v1/security/login` завершается timeout/abort при доступном TCP.
- Дневная гранулярность `date_supply/P1D` проверена только на mock-ответах; реальная проверка для 9107/8889/5818 не выполнена.
- Семантика `qty_orders_delivered` остаётся `PROVISIONAL`; прогноз запрещён.
