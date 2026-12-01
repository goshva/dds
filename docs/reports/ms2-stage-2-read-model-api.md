# MS2-STAGE-2 — SHOP-SCOPED READ MODEL API

**Дата:** 2026-12-01 · **Ветка:** `feature/multi-shop-2-extraction` · **Базовый commit:** `3a195570b90d00bc58f855ff24a5d887e180cf6f`
**Режим:** offline read-only HTTP API. Запросы к Superset не выполнялись; `.env` не читался; frontend не создавался.

**Итог:** три GET endpoint Read Model подключены к тому же `JobsStore`, что Runner и jobs API. `bunx tsc --noEmit` — exit 0; Stage 2 — 23 pass; Stage 1 — 21 pass; `superset-adapter` — 16 pass; регрессия — 199 pass / 0 fail.

---

## 1. Архитектура и состав модулей

```text
createMultiShopApi({ dbPath, adapter, lookup })
  ├─ JobsStore (единственный экземпляр)
  ├─ createRunner(store, adapter)          → запись заданий и наблюдений
  ├─ multiShopRoutes({ store, runner, … }) → lookup / preflight / jobs
  └─ readModelRoutes({ store })            → status / overview / history   ← Stage 2
```

Read Model **не создаёт второе подключение** к базе: маршруты получают тот же `JobsStore`, что Runner и jobs API.

| Файл | Строк | Роль |
|---|---:|---|
| `src/server/shops/shop-read-model-api.ts` | 151 | **новый**: три GET-маршрута |
| `src/server/shops/shop-read-model-quality.ts` | 41 | **новый**: интерпретация обязательных проверок, статусы |
| `src/server/shops/shop-read-model-validate.ts` | 36 | **новый**: валидация query-параметров |
| `src/server/shops/shop-metric-read.ts` | 187 | исправлены выбор задания и пагинация (Stage 1) |
| `src/server/shops/shop-metric-read-types.ts` | 97 | + `totalObservations`, `truncated`, `nextFrom` |
| `src/server/shops/index.ts` | 51 | монтирование Read Model на тот же store |
| `tests/server/shop-read-model-api.test.ts` | — | **новый**: 23 теста |

Формат ответов — существующий DSS envelope из `src/server/api.ts`: `ok`, `notAvailable`, `fail`. Ошибки SQLite не раскрывают SQL и пути (используется `notAvailable` со стабильным кодом).

---

## 2. Контракты endpoints

### 2.1 `GET /api/multi-shop/shops/:shopNo/read-model/status`

| Параметр | Обязательный | Значение |
|---|---|---|
| `shopNo` | да | 3–6 цифр |
| `metricProfileId` | нет | по умолчанию `qty_orders_delivered` |

Ответ `data`: `shopNo`, `metricProfileId`, `sourceStatus`, `dataStatus`, `metricStatus`, `historyStatus`, `forecastStatus`, `qualityStatus`, `runId`, `jobFinishedAt`, `reason`.

### 2.2 `GET /api/multi-shop/shops/:shopNo/read-model/overview`

`data`: `shopNo`, `runId`, `jobStatus`, `jobKind`, `datasetId`, `metricProfileId`, `metricName`, `unit`, `semanticsStatus`, `canonicalOperation`, `forecastEligible`, `timeField`, `timeGrain`, `timezone`, `timezoneStatus`, `configVersion`, `requestedFrom`, `requestedTo`, `firstDate`, `lastDate`, `observationsCount`, `lastObservation`, `qualityStatus`, `quality`, `jobFinishedAt`, `provenance`, `limitations`.

`lastObservation` — **последнее** наблюдение выбранного запуска; суммирование не выполняется, `value = null` возвращается как `null`.

### 2.3 `GET /api/multi-shop/shops/:shopNo/read-model/history`

| Параметр | Обязательный | Значение |
|---|---|---|
| `metricProfileId` | нет | по умолчанию `qty_orders_delivered` |
| `from` | нет | `YYYY-MM-DD`, включительно |
| `to` | нет | `YYYY-MM-DD`, **не** включается |
| `limit` | нет | 1…5000, по умолчанию 1000 |

`data`: `shopNo`, `runId`, `jobStatus`, метаданные метрики/источника, `requestedFrom`, `requestedTo`, `observationsCount`, `observations[]`, `gaps[]`, `quality`, `qualityStatus`, `truncated`, `nextFrom`.

Ошибки: `INVALID_SHOPNO`, `INVALID_FROM`, `INVALID_TO`, `INVALID_RANGE`, `INVALID_LIMIT`, `METRIC_PROFILE_NOT_FOUND` → **HTTP 400**; недоступность данных → `not_available` со `meta.reason`.

---

## 3. Примеры ответов

**status (успешный запуск, quality PASS):**

```json
{ "status": "ok", "data": {
  "shopNo": "7745", "metricProfileId": "qty_orders_delivered",
  "sourceStatus": "NOT_CHECKED", "dataStatus": "READY", "metricStatus": "PROVISIONAL",
  "historyStatus": "READY", "forecastStatus": "DISABLED", "qualityStatus": "PASS",
  "runId": "job-ok", "jobFinishedAt": "2026-12-01T12:00:00.000Z", "reason": null
}, "meta": { "source": "multi_shop_read_model", "readOnly": true } }
```

**status (обязательная проверка отсутствует):**

```json
{ "status": "ok", "data": {
  "dataStatus": "QUALITY_INCOMPLETE", "historyStatus": "NOT_READY",
  "qualityStatus": "INCOMPLETE", "reason": "QUALITY_INCOMPLETE"
} }
```

**overview (фрагмент):**

```json
{ "status": "ok", "data": {
  "runId": "job-ok", "canonicalOperation": "NONE", "forecastEligible": false,
  "timezone": "Europe/Moscow", "timezoneStatus": "ASSUMED",
  "firstDate": "2026-11-23", "lastDate": "2026-11-29", "observationsCount": 7,
  "lastObservation": { "date": "2026-11-29", "value": 1623, "unit": "orders",
    "sourceTsMs": 1795910400000, "dateSource": "chart_epoch_utc_midnight" },
  "qualityStatus": "PASS",
  "limitations": ["metric semantics PROVISIONAL", "timezone Europe/Moscow is ASSUMED"]
} }
```

**history (пагинация):**

```json
{ "status": "ok", "data": {
  "runId": "job-ok", "observationsCount": 3, "truncated": true, "nextFrom": "2026-11-26",
  "gaps": [],
  "observations": [ { "date": "2026-11-23", "value": 1635, "sourceTsMs": 1795392000000, "dateSource": "chart_epoch_utc_midnight" } ]
} }
```

**history при провале quality:**

```json
{ "status": "not_available", "data": null, "meta": { "reason": "QUALITY_FAILED" } }
```

---

## 4. Семантика статусов

| Поле | Значения | Правило |
|---|---|---|
| `sourceStatus` | `NOT_CHECKED` | всегда: endpoint не выполняет сетевую проверку Superset |
| `dataStatus` | `READY`, `NOT_READY`, `NO_DATA`, `QUALITY_INCOMPLETE` | `READY` только при `qualityStatus=PASS` и наличии наблюдений |
| `metricStatus` | `PROVISIONAL`, `CONFIRMED`, `NOT_ASSESSED`, `NOT_AVAILABLE` | берётся из реестра Metric Profile без переинтерпретации |
| `historyStatus` | `READY`, `NOT_READY`, `NO_DATA` | `READY` только при `qualityStatus=PASS` |
| `forecastStatus` | `DISABLED`, `ENABLED` | `ENABLED` только при `forecastEligible=true` **и** `semanticsStatus=CONFIRMED` |
| `qualityStatus` | `PASS`, `FAIL`, `INCOMPLETE` | см. Quality Gate |

**Quality Gate (§4 задания):** обязательны `mandatory_checks = PASS` **и** `verification = SQLITE_VERIFY_PASS`.

| Ситуация | `qualityStatus` |
|---|---|
| обе проверки успешны | `PASS` |
| `mandatory_checks ≠ PASS` или `verification = SQLITE_VERIFY_FAIL` | `FAIL` |
| проверка отсутствует или `verification = VERIFICATION_INCOMPLETE` | `INCOMPLETE` |

При `FAIL`/`INCOMPLETE` `overview` и `history` возвращают `not_available` с причиной `QUALITY_FAILED`/`QUALITY_INCOMPLETE`; противоречие «`SUCCESS`, но проверка не прошла» не скрывается — оно видно в `status.reason`.

Для `qty_orders_delivered` ожидаемо: `metricStatus = PROVISIONAL`, `forecastStatus = DISABLED`.

---

## 5. Правила изоляции магазинов

1. `shopNo` нормализуется через `normalizeShopNo`; иначе HTTP 400 — до любого чтения.
2. SQL наблюдений всегда содержит `run_id = ? AND shop_no = ?`.
3. Задание выбирается по `shop_no`; серия строится только из наблюдений выбранного `runId`.
4. Наблюдения разных `runId` не объединяются.
5. `RM-10` (два магазина) и `RM-21` (заглушки адаптера/lookup не вызываются) подтверждают изоляцию и отсутствие сетевых обращений.

---

## 6. Правила выбора успешного запуска

1. `shop_no = ?`, `job_kind = 'saved_metric'`, `status = 'SUCCESS'`.
2. Сортировка `finished_at DESC`, `created_at DESC`, `rowid DESC` — детерминированное разрешение совпадений.
3. Кандидаты читаются **порциями по 50** (`LIMIT ? OFFSET ?`); поиск останавливается на первом валидном; вся история заданий в память не загружается.
4. Валидность: `snapshot_json` десериализуется **и** `snapshot.metricProfileIds` содержит запрошенную метрику.
5. `PARTIAL`, `NO_DATA`, `FAILED`, `CANCELLED`, `INTERRUPTED` источником не являются.
6. При отсутствии валидного задания — `JOB_NOT_FOUND`; нулевые значения не генерируются.
7. `RM-20`: 60 более новых невалидных кандидатов не скрывают более старый валидный запуск.

---

## 7. Пагинация и gaps

- Окно полуоткрытое `[from, to)`.
- Отдельный `COUNT(*)` с теми же фильтрами даёт `totalObservations`; `truncated = total > observationsCount`.
- `nextFrom = lastDate + 1 день` при `truncated`, иначе `null`.
- `gaps` вычисляются только внутри **фактически возвращённой страницы**: `start = max(from, firstDate)`, `endExclusive = min(to, lastDate + 1)`. Дни, не прочитанные из-за `LIMIT` или лежащие за пределами покрытия, отсутствующими не объявляются.
- Интерполяция, фиктивные дни и повторная агрегация не выполняются; `NULL` сохраняется.
- `RM-18` (ложные gaps отсутствуют) и `RM-19` (страницы 3/3/1 через `nextFrom`) подтверждают поведение.

---

## 8. Результаты тестов

| Команда | Результат |
|---|---|
| `bun test tests/server/shop-read-model-api.test.ts` | **23 pass / 0 fail** |
| `bun test tests/server/shop-metric-read.test.ts` | **21 pass / 0 fail** |
| `bun test tests/server/superset-adapter.test.ts` | **16 pass / 0 fail** |
| Регрессия M3 (18 файлов, целевые) | **199 pass / 0 fail** |

`tests/server/shop-read-model-api.test.ts` покрывает 22 обязательных сценария задания (RM-01…RM-22): отсутствие данных, некорректный `shopNo`, неизвестная метрика, нет успешного задания, только legacy, PASS quality, отсутствие `mandatory_checks`, провал `verification`, только `PARTIAL`/`FAILED`, два магазина, новый неуспешный запуск, overview без суммирования, порядок history, `NULL`, `source_ts_ms`/`date_source`, валидация `from`/`to`/`limit`, полуоткрытая граница, отсутствие ложных `gaps`, корректный `nextFrom`, >50 невалидных кандидатов, отсутствие вызовов adapter/lookup, работоспособность jobs-маршрутов.

Все тесты используют временные SQLite; рабочая `data/forecast/forecasting.sqlite` не открывалась.

---

## 9. Результат TypeScript

`bunx tsc --noEmit` → **exit 0**.

---

## 10. Изменённые файлы

| Файл | Строк | Изменение |
|---|---:|---|
| `src/server/shops/shop-read-model-api.ts` | 151 | **новый** |
| `src/server/shops/shop-read-model-quality.ts` | 41 | **новый** |
| `src/server/shops/shop-read-model-validate.ts` | 36 | **новый** |
| `src/server/shops/shop-metric-read.ts` | 187 | порционный поиск задания, COUNT-пагинация, page-bounded gaps |
| `src/server/shops/shop-metric-read-types.ts` | 97 | + `totalObservations`, `truncated`, `nextFrom` |
| `src/server/shops/index.ts` | 51 | монтирование Read Model |
| `tests/server/shop-read-model-api.test.ts` | — | **новый** |
| `docs/reports/ms2-stage-1-read-contract.md` | — | исправлен §11 (реальный commit) |
| `docs/reports/ms2-stage-2-read-model-api.md` | — | **новый** |

Не изменялись: `/api/v1/*`, `src/server/sources.ts`, `src/server/services/read-models.ts`, `src/forecasting/**`, legacy canonical CSV 7745, frontend, Saved Metric формула, `daily-bucket.ts`. Новых таблиц и CSV-копий нет. Все production-файлы ≤ 200 строк.

---

## 11. Ограничения и неподтверждённые допущения

1. `shop_metric_observations` пуста (0 строк): API проверен на синтетических данных во временных БД; live-наполнение остаётся блокером.
2. `sourceStatus` всегда `NOT_CHECKED` — сетевой preflight из Read Model не выполняется.
3. `semanticsStatus = PROVISIONAL`, `canonicalOperation = NONE`, `forecastEligible = false`, `timezoneStatus = ASSUMED`; сдвиг `+03:00` не вводится.
4. Непрерывность дат не считается доказательством полноты источника; `gaps` отражают только пропуски внутри возвращённой страницы.
5. При `NO_DATA` `qualityStatus` возвращается как `INCOMPLETE`, поскольку качество относится к заданию, а не к пустому окну.
6. Смена метрики по умолчанию требует правки `DEFAULT_METRIC_PROFILE_ID` (объявлена явно).
7. Ротация учётных данных Superset и очистка Git-истории остаются за владельцем (Stage 0).

**Commit не создавался** — изменения в рабочем дереве; базовый commit `3a195570b90d00bc58f855ff24a5d887e180cf6f`.

---

## Стоп

Frontend, live-пилот и прогнозирование не запускались. Следующий этап назначается отдельно.

---

## 13. Обновление контракта (MS2-STAGE-2C)

### 13.1 Количество наблюдений

| Поле | Где | Смысл |
|---|---|---|
| `pageObservationsCount` | history | строк на текущей странице |
| `observationsCount` | history | историческое имя, равно `pageObservationsCount` |
| `totalObservations` | history | всего строк по полным фильтрам (`run_id` + `shop_no` + `metric_profile_id` + окно), не зависит от страницы |
| `observationsCount` / `totalObservations` | overview | общее количество наблюдений **всей серии** выбранного запуска |

### 13.2 Курсор продолжения

`nextCursor` — base64url(JSON) с полями: `v` (версия формата), `runId`, `shopNo`, `metricProfileId`, `from`, `to`, `lastDate`, `lastId`.

Валидация на сервере: курсор декодируется; проверяются версия, магазин, метрика, `runId`, совпадение `from`/`to` с параметрами запроса; `runId` повторно проверяется в БД (`shop_no`, `job_kind='saved_metric'`, `status='SUCCESS'`, snapshot содержит метрику). Позиция — keyset по `(date, id)`: `date > lastDate OR (date = lastDate AND id > lastId)`.

Ошибки: `INVALID_CURSOR` (повреждённый/неполный) и `CURSOR_MISMATCH` (несовпадение магазина, метрики, `runId` или `to`) → **HTTP 400**. Данные курсора не считаются доверенными.

### 13.3 Фиксация запуска

Первый запрос выбирает последнее успешное задание. Каждый последующий использует `runId` из курсора (или явный `runId`), а не перевыбирает последнее успешное. Новый успешный extraction между страницами не переключает продолжение.

### 13.4 Семантика gaps

| Область | Правило |
|---|---|
| разрыв между страницами | `(previousLastDate, firstDate)` — по курсору |
| внутри страницы | `[firstDate, lastDate + 1 день)` |
| после последней даты | только при полном чтении (не `truncated`) и заданном `to` |
| до первой записи первой страницы | **не** объявляются пропуском: граница покрытия источника не подтверждена |
| непрочитанные из-за `LIMIT` дни | пропуском не объявляются |

### 13.5 Quality Gate

Приоритет: (1) известный FAIL (`mandatory_checks` присутствует и ≠ `PASS`, либо `verification = SQLITE_VERIFY_FAIL`) → `FAIL` даже при отсутствии второй проверки; (2) отсутствие проверки или неизвестный/неполный `verification` → `INCOMPLETE`; (3) `PASS` только при `mandatory_checks = PASS` и `verification = SQLITE_VERIFY_PASS`. При не-`PASS` overview и history не отдают фактические данные.

### 13.6 Выбор успешного задания

Фильтры `shop_no`, `job_kind='saved_metric'`, `status='SUCCESS'`; порядок `finished_at DESC, created_at DESC, rowid DESC`; чтение порциями по 50 внутри **одной read-транзакции** SQLite (согласованный снимок: смена статуса существующего задания другой connection не сдвигает `OFFSET`); остановка на первом валидном кандидате; валидность = snapshot десериализуется и содержит запрошенный `metricProfileId`.

### 13.7 Примеры страниц

**Первая страница** — `GET …/history?limit=3`:

```json
{ "status": "ok", "data": { "runId": "run-a", "pageObservationsCount": 3, "totalObservations": 7,
  "truncated": true, "nextCursor": "<base64url>", "nextFrom": "2026-11-26", "gaps": [] } }
```

**Промежуточная** — `GET …/history?limit=3&cursor=<nextCursor>`: тот же `runId`, `gaps` включают разрыв между страницами, `truncated` = true.

**Последняя** — тот же `cursor`: `truncated` = false, `nextCursor` = null, `gaps` включают только внутренние и (при `to`) замыкающие пропуски.
