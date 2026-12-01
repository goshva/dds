# MS2-STAGE-1 — SHOP-SCOPED SAVED METRIC READ CONTRACT

**Дата:** 2026-12-01 · **Ветка:** `feature/multi-shop-2-extraction` · **Базовый commit:** `53af520d173501405f8bd7573e556a41908dbbb8`
**Режим:** offline-реализация. Запросы к Superset не выполнялись; `.env` не читался; HTTP API и UI не создавались.

**Итог:** read-only слой реализован и протестирован. `bunx tsc --noEmit` — exit 0; Stage 1 тесты — 21 pass; `superset-adapter.test.ts` — 16 pass; регрессия M3 — 176 pass / 0 fail.

---

## 1. Исходное состояние

| Параметр | Значение |
|---|---|
| HEAD | `53af520d173501405f8bd7573e556a41908dbbb8` (совпадает с базовым) |
| Ветка | `feature/multi-shop-2-extraction` |
| Существующие таблицы | `extraction_jobs`, `shop_metric_observations`, `extraction_quality`, `shop_observations`, `extraction_events` |
| Слой чтения | отсутствовал: `JobsStore.readMetricObservations(runId, limit)` читал по `run_id` без `shop_no`/`metricProfileId` и без выбора успешного задания |
| Данные | `shop_metric_observations` — 0 строк (live-наполнения нет) |

Подтверждённая последовательность M3: `createJobIdempotent(job_kind='saved_metric')` → `freezeSnapshot` → `saved-metric-adapter` (Chart API) → `saveMetricObservations` → обязательные quality-проверки → терминальный статус (`jobs-finalize.ts`). Строки наблюдений не являются автоматически подтверждёнными: они принадлежат конкретному `run_id`.

---

## 2. Реализованные методы и типы

### Типы (`src/server/shops/shop-metric-read-types.ts`)

- `JobMetricObservationsQuery` — `runId`, `shopNo`, `metricProfileIds`, `from?`, `to?`, `limit?`.
- `JobMetricObservations` — `runId`, `shopNo`, `metricProfileIds`, `requestedFrom/To`, `firstDate`, `lastDate`, `observationsCount`, `observations[]`, `gaps[]`, `quality[]`.
- `MetricObservationRow` — `date`, `value` (`number | null`), `unit`, `metricProfileId`, `semanticsStatus`, `sourceTsMs`, `dateSource`.
- `ShopMetricSeriesQuery` — `shopNo`, `metricProfileId`, `from?`, `to?`, `limit?`.
- `ShopMetricSeries` — `shopNo`, `runId`, `jobStatus`, `jobKind`, `datasetId`, `metricProfileId`, `metricName`, `unit`, `semanticsStatus`, `canonicalOperation`, `forecastEligible`, `timeField`, `timeGrain`, `timezone`, `timezoneStatus`, `configVersion`, `requestedFrom`, `requestedTo`, `firstDate`, `lastDate`, `observationsCount`, `observations[]`, `jobFinishedAt`, `gaps[]`, `quality[]`.
- `MetricReadCode` — `INVALID_SHOPNO | INVALID_RUN_ID | METRIC_PROFILE_NOT_FOUND | JOB_NOT_FOUND | NO_DATA`.
- `JobMetricObservationsResult`, `ShopMetricSeriesResult` — дискриминированные объединения `{ ok: true, … } | { ok: false, code }`.

### Методы (`src/server/shops/shop-metric-read.ts` + делегаты в `JobsStore`)

| Метод | Назначение |
|---|---|
| `readJobMetricObservations(db, query)` | наблюдения конкретного задания: `run_id` + `shop_no` + зарегистрированные `metric_profile_id` + окно `[from, to)` |
| `readShopMetricSeries(db, query)` | серия по последнему успешному Saved Metric заданию магазина |
| `JobsStore.readJobMetricObservations(query)` | делегат |
| `JobsStore.readShopMetricSeries(query)` | делегат |

Оркестрация `readShopMetricSeries` **переиспользует** `readJobMetricObservations` — дублирования SQL нет.

---

## 3. SQL-контракт выборки

**Наблюдения** (`readObservations`):

```sql
SELECT date, value, unit, metric_profile_id, semantics_status, source_ts_ms, date_source
FROM shop_metric_observations
WHERE run_id = ? AND shop_no = ? AND metric_profile_id IN (?, …)
  [AND date >= ?] [AND date < ?]
ORDER BY date ASC
LIMIT ?
```

- `run_id` **и** `shop_no` присутствуют всегда (условие 1 раздела 4).
- `metric_profile_id IN (…)` — только зарегистрированные метрики.
- Даты по возрастанию; окно полуоткрытое `[from, to)`.
- `value` не преобразуется: `NULL` остаётся `null`.
- Возвращаются `source_ts_ms` и `date_source`.

**Задание:**

```sql
SELECT id, status, job_kind, snapshot_json, requested_from, requested_to, finished_at, created_at
FROM extraction_jobs
WHERE shop_no = ? AND job_kind = 'saved_metric' AND status = 'SUCCESS'
ORDER BY finished_at DESC, created_at DESC, rowid DESC
LIMIT 50
```

**Качество:**

```sql
SELECT check_name, status, details FROM extraction_quality WHERE run_id = ? ORDER BY id ASC
```

**Пропуски** (`gaps`) вычисляются в JS по календарным датам окна; интерполяция и фиктивные значения не создаются.

---

## 4. Правила выбора успешного задания

1. `shop_no = ?` — точное совпадение.
2. `job_kind = 'saved_metric'`.
3. `status = 'SUCCESS'` — `PARTIAL`, `NO_DATA`, `FAILED`, `CANCELLED`, `INTERRUPTED` источником не являются.
4. **Корректный `snapshot`**: `snapshot_json` десериализуется; иначе кандидат пропускается.
5. **Соответствие `metricProfileIds`**: `snapshot.metricProfileIds` должен содержать запрошенную метрику; иначе кандидат пропускается.
6. Сортировка: `finished_at DESC`, затем `created_at DESC`, затем `rowid DESC` — детерминированное разрешение совпадений.
7. Кандидаты читаются последовательными порциями **без верхнего предела**; берётся первый валидный (ограничение в 50 записей снято в Stage 2A).
8. Запуски **не смешиваются**: серия строится только из наблюдений выбранного `run_id`.
9. Если валидного задания нет — `{ ok: false, code: "JOB_NOT_FOUND" }`; нулевые значения не генерируются.

---

## 5. Правила изоляции магазинов

1. `shopNo` нормализуется через `normalizeShopNo` (3–6 цифр) → иначе `INVALID_SHOPNO`.
2. SQL наблюдений всегда содержит `run_id = ? AND shop_no = ?`: неверный `runId` при чужом магазине даёт `JOB_NOT_FOUND`, а не чужие строки.
3. Задание проверяется через `WHERE id = ? AND shop_no = ?`.
4. Выбор задания выполняется по `shop_no`, поэтому серия одного магазина не может быть построена на `run_id` другого.
5. Тесты `ISO-02`, `ISO-03` доказывают отсутствие межмагазинной утечки.

---

## 6. Результаты тестов

`tests/server/shop-metric-read.test.ts` — **21 pass / 0 fail**:

| Группа | ID | Проверка |
|---|---|---|
| Выбор задания | SEL-01 | нет заданий магазина → `JOB_NOT_FOUND` |
| | SEL-02 | только `legacy_columns` → `JOB_NOT_FOUND` |
| | SEL-03 | `saved_metric` `FAILED` → `JOB_NOT_FOUND` |
| | SEL-04 | `saved_metric` `PARTIAL` → `JOB_NOT_FOUND` |
| | SEL-05 | успешный Saved Metric → серия |
| | SEL-06 | несколько запусков → побеждает последний успешный |
| | SEL-07 | новый неуспешный запуск не вытесняет успешный |
| | SEL-08 | задание без корректного snapshot пропускается |
| | SEL-09 | snapshot без запрошенной метрики пропускается |
| | SEL-10 | `metricProfileId` / неизвестная метрика / неверный shopNo |
| Наблюдения | OBS-01 | строки, порядок, поля контракта, provenance |
| | OBS-02 | окно `[from,to)`, пропуски фиксируются, не заполняются |
| | OBS-03 | NULL, `source_ts_ms`, `date_source` сохраняются |
| | OBS-04 | повторная агрегация отсутствует |
| | OBS-05 | `NO_DATA` при пустом окне |
| | OBS-06 | `limit` не меняет порядок |
| Изоляция | ISO-01 | обязательность `runId`/`shopNo`/метрик |
| | ISO-02 | чужой `runId`/`shopNo` не читает чужие строки |
| | ISO-03 | два магазина не смешиваются |
| | ISO-04 | quality привязан к выбранному запуску |
| Интеграция | INT-01 | **API handler → Runner → SQLite → JobsStore → повторное открытие той же БД** |

**INT-01 (исправление доказательства Stage 0):** `createMultiShopApi({ dbPath: <temp>, adapter: <без HTTP>, lookup: <заглушка> })`; задание создаётся через реальный HTTP handler `POST /api/multi-shop/jobs` (201, `jobKind='saved_metric'`); Runner доводит его до `SUCCESS`; результат читается через `JobsStore` и через `GET /api/multi-shop/jobs/:id/results`; затем та же временная SQLite открывается **новым** `JobsStore` и возвращает тот же `runId` и те же значения. Рабочая `data/forecast/forecasting.sqlite` не использовалась.

Существующий `DB-10` переименован в «DB-10 resolved path is stable and reopens the same file» — он проверяет только стабильность пути, а не совместное использование Runner/API.

| Команда | Результат |
|---|---|
| `bun test tests/server/shop-metric-read.test.ts` | **21 pass / 0 fail** |
| `bun test tests/server/superset-adapter.test.ts` | **16 pass / 0 fail** |
| Регрессия M3 (17 файлов) | **176 pass / 0 fail** |

---

## 7. Результат TypeScript

`bunx tsc --noEmit` → **exit 0**.

---

## 8. Список изменённых файлов

| Файл | Строк | Изменение |
|---|---:|---|
| `src/server/shops/shop-metric-read-types.ts` | 91 | **новый**: контрактные типы |
| `src/server/shops/shop-metric-read.ts` | 164 | **новый**: SQL + оркестрация |
| `src/server/shops/jobs-store.ts` | 179 | + делегаты `readJobMetricObservations`, `readShopMetricSeries` |
| `src/server/shops/index.ts` | 47 | + опциональный `lookup` в `MultiShopOptions` (для тестового внедрения) |
| `tests/server/shop-metric-read.test.ts` | — | **новый**: 21 тест, включая INT-01 |
| `tests/server/superset-adapter.test.ts` | — | DB-10 переименован по фактической проверке |
| `docs/reports/ms2-stage-1-read-contract.md` | — | **новый**: этот отчёт |

Не изменялись: `src/forecasting/**`, legacy canonical CSV 7745, `data/**`, `src/server/sources.ts`, `src/server/services/read-models.ts`, `src/server/routes.ts`, frontend, существующие `/api/v1/*`. Новая таблица не создавалась. Временных выгрузок нет; секретов в новых файлах нет.

---

## 9. Неподтверждённые семантические допущения

| Поле | Значение | Статус |
|---|---|---|
| `semanticsStatus` (`qty_orders_delivered`) | `PROVISIONAL` | бизнес-семантика не подтверждена владельцем |
| `canonicalOperation` | `NONE` | повторная агрегация запрещена; подтверждено технически |
| `forecastEligible` | `false` | прогноз запрещён при `PROVISIONAL` |
| `timezoneStatus` | `ASSUMED` | бизнес-атрибуция даты (`date_supply`) не подтверждена; сдвиг `+03:00` не вводится |
| Полнота источника | — | непрерывность дат **не** считается доказательством полноты |
| `metricName` | из snapshot, иначе из реестра | при отсутствии обоих — `null` |

Правила `daily-bucket.ts` не изменялись.

---

## 10. Оставшиеся ограничения

1. `shop_metric_observations` пуста (0 строк): чтение проверено на синтетических данных во временных БД; live-наполнение остаётся блокером.
2. Superset недоступен из среды агента; авторизация не запускалась (ограничение Stage 0).
3. Ротация учётных данных Superset и очистка Git-истории не подтверждены владельцем.
4. Ограничение в 50 кандидатов снято в Stage 2A: выборка идёт порциями без верхнего предела, поэтому большое число невалидных SUCCESS-заданий не скрывает валидный запуск.
5. `readShopMetricSeries` возвращает `NO_DATA`, если окно пусто, даже при наличии успешного задания.

---

## 11. Commit SHA

| Параметр | Значение |
|---|---|
| Базовый commit | `53af520d173501405f8bd7573e556a41908dbbb8` |
| Commit реализации Stage 1 | `3a195570b90d00bc58f855ff24a5d887e180cf6f` |
| Статус | изменения закоммичены владельцем |

Результаты тестов в §6 приведены как сведения из отчёта Stage 1 на момент его подготовки и **не являются результатами текущего запуска**. Актуальные проверки приведены в `docs/reports/ms2-stage-2a-read-contract-hardening.md`.

---

## Стоп

HTTP API нового контура и frontend не создавались; live-пилот не запускался. Следующий этап — Shop-scoped Read Model API (отдельно).
