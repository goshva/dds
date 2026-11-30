# PATCH D — Lookup API (Stage 2.3): отчёт

**Дата:** 2026-11-30 · **Branch:** `feature/multi-shop-2-extraction` · **Статус:** `PATCH D = IMPLEMENTED · DOCUMENTATION RECONCILED · OWNER ACCEPTANCE = PENDING` (полный прогон проекта — FAIL, см. §I.1)

---

## A. Назначение

`GET /api/multi-shop/shops/:shopNo` — read-only проверка существования магазина **в источнике** (Superset Chart Data API), без создания задания.

| Операция | Что отвечает | Побочные эффекты |
|---|---|---|
| **Lookup** | есть ли магазин в источнике | **нет**: ни jobs, ни events, ни observations, ни quality, ни изменения SQLite |
| **Preflight** | доступен ли источник для извлечения | читает metadata/тотал, задания не создаёт |
| **Extraction job** | фактическая выгрузка | создаёт job, events, observations |

Lookup не подменяет preflight и не запускает extraction: «магазин найден» ≠ «источник готов к выгрузке».

## B. Архитектура

```text
HTTP Route (extraction-api.ts: GET /api/multi-shop/shops/:shopNo)
      ↓ DI: MultiShopApiDeps.lookup?: ShopLookupService
ShopLookupService (shop-lookup.ts)
      ↓ getActiveSourceProfile()
SourceProfile (source-profile.ts: dataset 3035, shopno, date_order, integer)
      ↓ normalizeShopNo / toSourceShopNo / matchesShopNo
Shop Identity (shop-identity.ts)
      ↓ callWithRetry + HttpTransport
Superset Chart Data API (POST /api/v1/chart/data)
```

| Файл | Ответственность | Строк |
|---|---|---:|
| `shop-identity.ts` | канон ShopNo, сравнение по типу поля | 43 |
| `source-profile.ts` | профиль источника, registry | 38 |
| `shop-lookup.ts` | lookup-сервис + строгая интерпретация ответа | 66 |
| `extraction-api.ts` | маршрут, маппинг кодов в HTTP, DI | 136 |
| `index.ts` | production-композиция (`createShopLookupService()`) | 33 |
| `superset-adapter.ts` | Chart Data API для jobs (не изменялся в PATCH D) | 190 |

## C. HTTP-контракт

```http
GET /api/multi-shop/shops/:shopNo
```

| HTTP | Тело | Условие |
|---:|---|---|
| **200** | `{ "status": "ok", "data": { "code": "SHOP_FOUND", "shopNo": "8145", "datasetId": 3035 } }` | источник ответил, строка совпала с ожидаемым ShopNo |
| **400** | `{ "status": "not_available", "error": { "code": "INVALID_SHOPNO" } }` | `normalizeShopNo()` → null **или** `toSourceShopNo()` → null (`"08145"` для integer) |
| **404** | `{ "status": "not_available", "error": { "code": "UNKNOWN_SHOP" } }` | **только** корректный ответ источника с пустым `data: []` |
| **503** | `{ "status": "not_available", "error": { "code": "SOURCE_UNAVAILABLE" } }` | проверить достоверно невозможно: auth/401/403/429/5xx/сеть, `errors`, битая структура, чужой ShopNo в ответе, `>1` строки, отсутствие lookup-зависимости, исключение сервиса |

Формат ответов — существующие `ok()` / `notAvailable()`; внутренние сообщения и токены наружу не попадают (проверено тестом F).

## D. Запрос Chart Data API (фактический payload)

```json
{
  "datasource": { "id": 3035, "type": "table" },
  "queries": [{
    "filters": [{ "col": "shopno", "op": "IN", "val": [8145] }],
    "columns": ["shopno"],
    "row_limit": 1
  }],
  "result_format": "json",
  "result_type": "full"
}
```

- `col` — из `profile.shopField`; `val[0]` — **число** (integer-профиль, `toSourceShopNo`);
- `row_limit: 1`, единственная колонка — поле магазина;
- **нет** `row_offset`, пагинации, `COUNT`, метрик, `groupby`/`orderby`, временных полей; SQLLab и произвольный SQL не используются.

## E. Матрица ошибок

| Ситуация | Код |
|---|---|
| формат/политика ShopNo (`"12"`, `"abc"`, `""`, `"1234567"`) | 400 `INVALID_SHOPNO` (до HTTP) |
| `"08145"` при integer-профиле | 400 `INVALID_SHOPNO` (до HTTP) |
| корректный ответ, `data: []` | 404 `UNKNOWN_SHOP` |
| чужой/`null`/отсутствующий/некорректный ShopNo в ответе | 503 `SOURCE_UNAVAILABLE` |
| `>1` строки при `row_limit: 1` | 503 `SOURCE_UNAVAILABLE` |
| `result: []`, отсутствует `result`, `result[0]`, `data` не массив, `data: null` | 503 `SOURCE_UNAVAILABLE` |
| `errors` массив / объект / строка / `null` | 503 `SOURCE_UNAVAILABLE` |
| authenticate 401/403 | 503 (1 попытка, POST не выполняется) |
| POST 401/403 | 503 (ровно 1 POST) |
| POST 429/500/502/503, сетевой сбой | 503 (ровно 3 POST) |
| lookup-зависимость отсутствует / исключение сервиса | 503 без раскрытия деталей |

**`UNKNOWN_SHOP` допустим исключительно при корректном ответе источника с пустым `data`.**

## F. Матрица тестов

| ID | Файл: тест | Проверяет |
|---|---|---|
| L1/L3 | `shop-lookup.test.ts: L1/L3` | найден; ровно 1 POST; payload (числовой фильтр, `row_limit 1`, только поле магазина, нет COUNT/времени) |
| L2 | `L2` | пустой `data` → `UNKNOWN_SHOP` |
| L4 | `L4` | `8145`/`"8145"` найдены; `9108`/`"08145"`/`null`/`undefined`/`"abc"`/`8145.5`/`""` → `SOURCE_UNAVAILABLE` |
| L5 | `L5` | >1 строки → `SOURCE_UNAVAILABLE` |
| L8 | `L8` | невалидные входы → `INVALID_SHOPNO`, transport calls = 0 |
| D-11 | `D.5.2` (3 теста) | 429/500/502/503/ECONNRESET → **3 POST**; 401/403 → **1 POST**; auth 401/403 → 1 auth, POST = 0 |
| D.5.3 | `D.5.3` | 15 некорректных структур → `SOURCE_UNAVAILABLE`; контрольные `UNKNOWN_SHOP`/`SHOP_FOUND` |
| D-2 | `multi-shop-lookup.test.ts: A–F` | 200/404/400/503, отсутствие зависимости, исключение без утечки деталей |
| D-3 | `multi-shop-lookup.test.ts: G` | Zero Side Effects: полный снимок 4 таблиц до/после для 3 кодов |
| D-4 | `multi-shop-lookup.test.ts: H` | регрессия `GET /jobs`, `GET /jobs/:id`, `POST /jobs`, `POST /preflight` |

## G. Zero Side Effects (D-3)

Перед lookup все четыре таблицы заполняются через реальные API (`createJob`, `appendEvent`, `saveQuality`, `saveObservations`), затем снимается **полное содержимое** (`SELECT * … ORDER BY rowid`, `bun:sqlite`), выполняется HTTP-запрос и снимок повторяется.

| Таблица | Строк до | Строк после | Сравнение |
|---|---:|---:|---|
| `extraction_jobs` | 1 | 1 | идентично |
| `extraction_events` | 1 | 1 | идентично |
| `extraction_quality` | 1 | 1 | идентично |
| `shop_observations` | 1 | 1 | идентично |

Сценарии: `SHOP_FOUND`, `UNKNOWN_SHOP`, `SOURCE_UNAVAILABLE` — во всех `snapshotAfter === snapshotBefore`. Счётчики mock-зависимостей: `createJob = 0`, `createJobId = 0`, `run = 0`, `cancel = 0`, `preflight = 0`, `fetch = 0`. Mock-адаптер **бросает исключение** при любом обращении к `preflight`/`fetch`.

## H. Ограничения

- live Superset в PATCH D **не тестировался**; SQLLab не использовался;
- **числовой фильтр `val: [8145]` для Int32 подтверждён только mock-тестами** (`INT32 NUMERIC FILTER LIVE VALIDATION = PENDING`); ранее live подтверждался строковый вариант;
- frontend Shop Selector не входит в PATCH D и не реализован;
- lookup не создаёт jobs, не вызывает preflight/extraction, не пишет в SQLite;
- retry-политика и `concurrency = 1` не изменялись; `MIXED_DATA → FAILED` guard сохранён;
- `autocommit.sh`, `watch-autocommit.sh` и посторонние артефакты не трогались; git-операции не выполнялись.

## I. Exit codes (фактические прогоны)

| Команда | Exit | PASS | FAIL | SKIP |
|---|---:|---:|---:|---:|
| `bun test tests/server/shop-lookup.test.ts` | 0 | 9 | 0 | 0 |
| `bun test tests/server/multi-shop-lookup.test.ts` | 0 | 8 | 0 | 0 |
| Профильная регрессия (9 наборов Multi-Shop) | 0 | 82 | 0 | 0 |
| `bunx tsc --noEmit` | 0 | n/a | n/a | n/a |
| `git diff --check` | 0 | n/a | n/a | n/a |
| **`bun test` (полный прогон проекта)** | см. §I.1 | — | — | — |

### I.1. Полный прогон проекта

Фактические результаты полного прогона проекта:

| Прогон | Exit | PASS | FAIL | SKIP |
|---|---:|---:|---:|---:|
| `bun test` (до D.7) | **1** | 987 | **5** | 4 |
| `bun test` (после D.7) | **1** | 988 | **4** | 4 |

Принадлежность падений отдельным подсистемам **не установлена** (точные имена упавших тестов и полные stack traces в сохранённом выводе отсутствуют). Зафиксировано: в выводе присутствуют `SQLiteError: datatype mismatch` в `jobs-schema.ts:76 (migrate)` ← `jobs-store.ts:41` ← `createMultiShopApi` (`index.ts:22`) ← `createApp` (`app.ts:71/88`), ранее — известная нестабильность `catalog.sqlite is never written > readonly quick_check and counts match backup` (`src/phase1-4/tests/sqlite-readonly.test.ts:16`, таймаут 5000 мс под параллельной нагрузкой, ~19.9 с), а также `[ERROR] chart 20209 … HTTP 401 Not authorized`. Точные имена всех упавших тестов из сохранённого вывода извлечь не удалось — они не додумываются. Профильная регрессия из 9 наборов **не является** полным прогоном проекта; это различие сохраняется.

```
LOOKUP / MULTI-SHOP PROFILE = PASS (shop-lookup 9/9, multi-shop-lookup 8/8, tsc 0, diff --check 0)
FULL PROJECT REGRESSION    = FAIL (exit 1)
```

## J. Итог

```
PATCH A / SHOP IDENTITY   = ACCEPTED
PATCH B / SOURCE PROFILE  = ACCEPTED
PATCH C                   = ACCEPTED WITH LIMITATION
PATCH D                   = IMPLEMENTED · DOCUMENTATION RECONCILED · OWNER ACCEPTANCE = PENDING
STAGE 2.3                 = OWNER ACCEPTANCE PENDING
FRONTEND SHOP ID          = NO-GO
INT32 NUMERIC FILTER LIVE VALIDATION = PENDING
```

---

## K. D.9 — Reconciliation: принадлежность падений полного прогона

### K.1. Поиск фактических логов (read-only)

Проверены доступные материалы: сохранённые выводы полного `bun test` в `/tmp`-файлах текущей сессии, каталоги отчётов `reports/**` и `docs/**`, git-история. **Точные имена упавших тестов и полные stack traces в сохранённом выводе отсутствуют** (в логе агрегируется сводка, а имена `(fail)`-строк не сохранились в читаемом виде). CI-журналы недоступны (workflow runs не обнаружены ранее).

```
Exact failing test names and complete stack traces
are unavailable in the retained output.

Four failures are confirmed by the aggregate test summary,
but individual test attribution remains unresolved.
```

### K.2. Матрица падений

| № | Точный test name | Файл | Ошибка | Уверенность атрибуции |
|---|---|---|---|---|
| 1 | не обнаружено | цепочка `src/server/shops/jobs-schema.ts:76 (migrate)` ← `jobs-store.ts:41` ← `index.ts:22` ← `src/server/app.ts:71/88` | `SQLiteError: datatype mismatch` | **неизвестна** (затрагивает инициализацию Multi-Shop-хранилища — вне Multi-Shop **не подтверждено**) |
| 2 | не обнаружено | та же цепочка (повтор) | `SQLiteError: datatype mismatch` | **неизвестна** |
| 3 | не обнаружено | сохранившийся текст: `catalog.sqlite is never written > readonly quick_check and counts match backup` | таймаут/расхождение при `readonly quick_check` (~19.9 с) | **частичная** (имя теста известно, файл — `src/phase1-4/tests/sqlite-readonly.test.ts:16` по предыдущей документации) |
| 4 | не обнаружено | связано с chart-запросом: `[ERROR] chart 20209: GET /api/v1/chart/20209 -> HTTP 401 {"message":"Not authorized"}` | HTTP 401 от Superset-подобного вызова в тестах | **неизвестна** |

Уточнения:

- изменение числа падений с 5 до 4 **не** доказывает, что все ошибки flaky;
- падение в цепочке `jobs-schema.ts → jobs-store.ts → createMultiShopApi → createApp` **связано с инициализацией Multi-Shop-хранилища**, поэтому его принадлежность считается **неустановленной** до появления точного тестового контекста;
- полный `bun test` в рамках D.9 **не перезапускался** (запрещено условием задачи); последний известный результат — 988 pass / 4 fail / 4 skip, exit 1.

### K.3. Итоговый статус (согласованный)

```
PATCH A                    = ACCEPTED
PATCH B                    = ACCEPTED
PATCH C                    = ACCEPTED WITH LIMITATION
PATCH D                    = IMPLEMENTED · DOCUMENTATION RECONCILED · OWNER ACCEPTANCE = PENDING
STAGE 2.3                  = OWNER ACCEPTANCE PENDING

LOOKUP / MULTI-SHOP PROFILE = PASS (82/82)
FULL PROJECT REGRESSION    = FAIL (988 pass / 4 fail / 4 skip, exit 1; last known run)

D.6 REPOSITORY HYGIENE     = AUDIT COMPLETE
D.7 STRICT CARDINALITY     = PASS
D.8 FINAL ACCEPTANCE RECORD = DOCUMENTED

FRONTEND SHOP ID           = NO-GO
INT32 NUMERIC FILTER       = LIVE VALIDATION PENDING
```