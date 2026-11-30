# MULTI-SHOP-2 / STAGE 1 — SOURCE DISCOVERY: инвентаризация источников

**Дата:** 2026-11-30 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `53bddcd6d6f25808a79c6d912bce58d11ebe6c37`
**Режим:** только чтение. Production-код, API-контракты, `.env`, `data/**`, `src/server/**`, `src/forecasting/**` не изменялись.
**Сетевые операции:** 0. SQLLab/Extraction/live-запросы не запускались.

Обозначения достоверности: **FACT** — подтверждено кодом или артефактом; **CODE** — вывод из чтения кода; **INFERENCE** — предположение; **NOT_VERIFIED** — не проверено в этом проходе; **OWNER** — требуется решение владельца.

---

## 1. Метод и границы

Аудит выполнен по локальным артефактам и коду:

- серверный контур извлечения: `src/server/shops/**` (13 модулей), `src/server/sources.ts`, `src/server/routes.ts`;
- CLI-контуры: `tools/fetch-darkstore-aggregates.ts` (2 380 строк), `tools/fetch-multi-shop-aggregates.ts` (151 строка);
- сохранённые тела запросов Superset: `tools/har-out/100..105_*_chart_data.request.json`, `data/extraction/superset/7745/**`;
- метаданные Superset: `data/snapshots/phase-01-6-2/datasets.detail.json` (671 dataset, включая 3035);
- данные: `data/processed/forecasting/7745/**`, `data/shadow/7745/**`, `data/multi-shop-2/**`, `data/forecast/forecasting.sqlite`;
- проектные документы: `docs/multi-shop/**`, `docs/multi-shop-2/**`, `docs/multi-shop-3/**`, `docs/forecasting/contracts/metrics-contract.md`.

---

## 2. Инвентаризация источников (FACT/CODE)

| ID | Источник | Расположение | Идентификатор магазина | Временное поле | Назначение в DSS | Статус |
|---|---|---|---|---|---|---|
| S1 | Superset dataset `3035` `mart_mixed.darkstore_time_click` (virtual) | `data/snapshots/phase-01-6-2/datasets.detail.json` | `shopno` — `Nullable(Int32)` | `date_supply` (main_dttm_col), `date_order`, ещё 6 дат | основной аналитический источник; 165 колонок, 417 сохранённых метрик | **FACT** |
| S2 | Superset dataset `5979` | `tools/har-out/100…`, `data/extraction/superset/7745/001_slice_20161.request.json` | `shopno` в общих фильтрах дашборда | `date_update` | проверка свежести (slice 20161), `row_limit=1` | **FACT** |
| S3 | Дашборд `977` (`services_lite`) + native-фильтр `NATIVE_FILTER-xY1pKYb8B` | `tools/fetch-darkstore-aggregates.ts:7-9` | `shopno IN ("7745")` | — | источник шести «срезов» 7745 (100–105) | **FACT** |
| S4 | Сохранённые тела запросов Superset | `tools/har-out/100..105_*.json` | `shopno` в `queries[].filters` | `date_supply` (granularity); `date_update` для 5979 | воспроизведение агрегатов 7745 | **FACT** |
| S5 | Canonical CSV 7745 | `data/processed/forecasting/7745/canonical_daily_delivered_orders.csv` | колонка `shop_no` = `7745` | `date` (YYYY-MM-DD) | дневной ряд для Read Model/прогноза | **FACT** |
| S6 | Shadow JSONL 7745 | `data/shadow/7745/{forecasts,reconciliations}.jsonl`, `manifest.json`, `shadow-monitor.json` | отдельный каталог на магазин (в самих JSONL явного `shop_no` **нет** — см. §7) | `origin_date`/`target_date` | прогнозы и сверки | **FACT** |
| S7 | SQLite `data/forecast/forecasting.sqlite` | 6,89 МБ | `shop_no` (TEXT NOT NULL) в части таблиц | `date`/`target_date` | витрина `daily_metrics`, `shops`, `forecast_*` | **FACT** (§ `docs/multi-shop/data-isolation.md:44`) |
| S8 | Артефакты multi-shop-2 | `data/multi-shop-2/{raw,normalized,manifests,quality,runs}` | `shopNo` в manifest; каталоги `raw/<shop>/`, `normalized/<shop>/` | `date_order` (epoch ms) | пилотные выгрузки 9108/8889/8145 | **FACT** |
| S9 | Таблицы заданий multi-shop-3 | `src/server/shops/jobs-schema.ts:32-69` | `shop_no TEXT NOT NULL` | `ts_ms`/`ts_iso` | `extraction_jobs`, `shop_observations`, `extraction_events`, `extraction_quality` | **CODE** |
| S10 | Реестр профилей источника | `src/server/shops/source-profile.ts:13-22` | `shopField: "shopno"` | `timeField: "date_order"` | единственный подтверждённый профиль (`darkstore-3035`) | **CODE** |
| S11 | Каталог магазинов (discovery) | `data/multi-shop-2/discovery/shops.csv` | `shopno` (25 магазинов, `;`-CSV) | — | эмпирический список магазинов датасета 3035 | **FACT** |

Дополнительно: `data/extraction/superset/` содержит каталоги `7745`, `7745-6w`, `7745-api-refresh`, `7745-chart-20209`, `7745-offline`, `stage-3.3`, `stage-3.4.9`, `_evidence`, `_staging` — все относятся к контуру 7745 (**FACT**).

---

## 3. Как идентифицируется магазин в каждом источнике

| Источник | Поле | Тип/формат | Способ фильтрации | Ведущие нули | Примечание |
|---|---|---|---|---|---|
| S1 (3035) | `shopno` | `Nullable(Int32)` | `{col:"shopno", op:"IN", val:[<number>]}` | недопустимы | `superset-adapter.ts:91`; `shop-identity.ts:23-30` запрещает `"0…"` для integer |
| S2 (5979) | `shopno` | Int | общий фильтр дашборда | — | используется только для freshness |
| S5 (canonical CSV) | `shop_no` | строка | валидация `shop_no === SHOP_NO` | значимы | `src/server/sources.ts:93-98`, `SHOP_NO="7745"` (стр. 23) |
| S6 (shadow) | каталог `data/shadow/<shop>/` | путь | магазин в пути, не в записи | — | проверка `shop_no` внутри JSONL **NOT_VERIFIED** (`current-state-audit.md:30`) |
| S7 (SQLite) | `shop_no` | TEXT NOT NULL | shop-scoped запросы | значимы | часть таблиц без `shop_no` (см. `data-isolation.md:44`) |
| S8 (multi-shop-2) | `shopNo` (manifest), путь `raw/<shop>/` | строка | `filters` запроса + проверка `foreignRecords` | значимы | `data/multi-shop-2/quality/9108.json` → `foreignRecords: 0` |
| S9 (jobs) | `shop_no` | TEXT | параметр задания | значимы | `extraction_jobs.shop_no NOT NULL` |

**Единая точка правды идентичности:** `src/server/shops/shop-identity.ts` — `normalizeShopNo` (3–6 цифр, строка), `toSourceShopNo` (для integer запрещает ведущий ноль), `matchesShopNo` (сравнение с учётом типа поля). Дублирование этой логики в других модулях не найдено (**CODE**).

---

## 4. Можно ли получить несколько магазинов из одного dataset

**FACT/CODE.** Да: магазин — это значение колонки `shopno` внутри одного dataset `3035`, а не отдельный dataset/схема. Подтверждения:

1. `data/multi-shop-2/discovery/shops.csv` — 25 магазинов, все `dataset_id=3035`, `shop_field=shopno`, `source=mart_mixed.darkstore_time_click`.
2. `data/multi-shop-2/01-discovery-report.md:82` — сортированный `groupby shopno` c `row_limit=1000` вернул 1000 уникальных магазинов (первая страница `191…5431`), т.е. магазинов **≥1000**.
3. `tools/fetch-multi-shop-aggregates.ts:24,32` — параметры `--shopno/--dataset`, метрики и `timeField` не зависят от магазина.
4. `src/server/shops/superset-adapter.ts:50-58,90-96` — `datasetId` фиксирован профилем, `shopNo` подставляется в фильтр.

**INFERENCE.** Массовая выгрузка всех магазинов технически возможна, но нецелесообразна: число магазинов ≥1000, а гранулярность источника внутрисуточная. Приоритет — магазины с наибольшим объёмом (см. `shops.csv`) и пилот 9108.

---

## 5. Источники, требующие отдельной настройки

| Источник | Что нужно для нового магазина | Требуется ли новый адаптер |
|---|---|---|
| S1/S4 (dataset 3035) | ничего: магазин — фильтр; нужен только валидный `shopNo` | нет |
| S2 (5979, freshness) | отдельный запрос с `row_limit=1` (не агрегат) | нет |
| S5 (canonical CSV) | отдельный файл `data/processed/forecasting/<shop>/canonical_daily_<metric>.csv` + подтверждённая метрика | canonical builder |
| S6 (shadow) | отдельный каталог `data/shadow/<shop>/` | нет (каталог по магазину) |
| S7 (SQLite) | запись с обязательным `shop_no`; миграция таблиц без `shop_no` | нет |
| S9 (jobs) | строки `extraction_jobs`/`shop_observations` с `shop_no` | нет |

**CODE.** Новый dataset потребует записи в `REGISTRY` (`source-profile.ts:22`) и, при другом движке/полях, нового адаптера (`docs/multi-shop/architecture.md:144`, решение 12).

---

## 6. Как обнаружить наличие данных магазина

**Подтверждённые механизмы:**

1. **Lookup (read-only, без задания):** `GET /api/multi-shop/shops/:shopNo` → `createShopLookupService` (`src/server/shops/shop-lookup.ts:34-67`) выполняет `POST /api/v1/chart/data` с `filters:[{col:"shopno",op:"IN",val:[sourceShopNo]}]`, `row_limit:1`.
   - `result.data.length === 1` и `matchesShopNo(...)` → `SHOP_FOUND`;
   - `result.data.length === 0` → `UNKNOWN_SHOP`;
   - иное → `SOURCE_UNAVAILABLE`.
2. **Preflight задания:** `createSupersetAdapter().preflight` (`superset-adapter.ts:119-140`) считает `COUNT(*)`, `COUNT_DISTINCT(timeField)`, `MIN/MAX(timeField)` по фильтру магазина и возвращает `sourceAvailable`, `totalRawRows`, `uniqueTimestamps`, `firstTs`, `lastTs`.
3. **Изоляция:** `jobs-runner.ts:125-126` — при `foreignRecords > 0` задание завершается `FAILED/MIXED_DATA`; `data/multi-shop-2/quality/9108.json` фиксирует `records:1448, foreignRecords:0`.
4. **Сверка с профилем:** `manifests/9108.json` → `completeness.expectedRowsFromProfile=1624` vs `actualRows=1448`, `matchesProfile=false`.

**INFERENCE.** Минимальный признак «данные есть» — непустой `COUNT` по `shopno`; минимальный признак «данные пригодны» — дневная гранулярность и непустой временной диапазон (проверяются отдельно).

---

## 7. Отличие «нет данных» от ошибки доступа и неверного фильтра

| Наблюдение | Диагноз | Основание |
|---|---|---|
| `result.data.length === 0`, HTTP 200 | магазин отсутствует в источнике (`UNKNOWN_SHOP`) | `shop-lookup.ts:27` |
| `result.errors` присутствует, неверная структура `result`, HTTP 401/403/429/5xx | техническая недоступность (`SOURCE_UNAVAILABLE`), **не** «нет магазина» | `shop-lookup.ts:22-26,62-65`; `superset-http.ts:43-46,54` |
| `shopno` не проходит `normalizeShopNo` | `INVALID_SHOPNO` | `shop-identity.ts:9-20` |
| `shopno` = `"0…"` для integer-поля | `INVALID_SHOPNO_FOR_PROFILE` | `shop-identity.ts:23-30`; `superset-adapter.ts:55-56` |
| Preflight `sourceAvailable=false` из-за отсутствия колонок | ошибка профиля/фильтра, не отсутствие данных | `superset-adapter.ts:126,138` |
| `foreignRecords > 0` | смешивание магазинов → `FAILED/MIXED_DATA` | `jobs-runner.ts:125-126` |
| `observations.length === 0` при успешном preflight | `NO_DATA` | `jobs-runner.ts:162` |

**FACT.** Lookup намеренно **не** подменяет неизвестный магазин на 7745 (`docs/multi-shop-3/15-...md:17,120,127`).

---

## 8. Что из механизма 7745 переиспользуется

| Компонент 7745 | Переиспользование для произвольного магазина | Статус |
|---|---|---|
| Идентификация `shopno` + integer-конвертация | да, без изменений | **CODE** |
| Фильтр `shopno IN` | да, подстановка значения | **CODE** |
| Dataset 3035 и сохранённые метрики | да, метрика общая для магазинов | **FACT** |
| Retry/backoff, concurrency=1, пауза ≥2 c | да | **CODE** |
| Long-format нормализация, `NULL ≠ 0`, hash наблюдения | да (`jobs-schema.ts:16-28`) | **CODE** |
| Проверка изоляции `foreignRecords` | да | **CODE** |
| Lookup/preflight/jobs API | да (`extraction-api.ts`) | **CODE** |
| Canonical CSV-контракт (8 колонок) | да, но требует подтверждённой метрики | **CODE** |
| Shadow-каталог по магазину | да, каталог `data/shadow/<shop>/` | **CODE** |
| Монолитный `fetch-darkstore-aggregates.ts` (HAR 100–105) | только как источник методики; параметр `--shopno` есть, но скрипт завязан на 6 конкретных срезов 7745 | **CODE** |
| `src/server/sources.ts` (default-пути 7745) | **не** переиспользуется как есть: мешает мульти-магазинности | **CODE** |

---

## 9. Ограничения и неизвестные вопросы

**Ограничения:**

1. Все 9 read-model маршрутов (`src/server/routes.ts`) не принимают `shopNo` и читают контур 7745.
2. `src/server/sources.ts` содержит `SHOP_NO`, `CANONICAL_CSV`, `SHADOW_DIR`, `SLICE_ID`, `TARGET_METRIC` как константы.
3. Только dataset 3035 подтверждён как источник магазинов; для других магазинов датасеты не найдены (`docs/multi-shop-2/02-shop-profiles.md:75`).
4. Дневная гранулярность 9108/8889 через `date_order` не подтверждена; `date_supply` (main_dttm_col) для них не проверялся.
5. Точный полный список магазинов не получен: `≥1000` (первая отсортированная страница 1000 групп).
6. Проверка `shop_no` внутри shadow JSONL не подтверждена.

**Неизвестные вопросы (OWNER/NOT_VERIFIED):**

- Какая метрика является целевой для нового магазина и её единицы?
- Допустима ли дневная агрегация по `date_supply` для 9108/8889 (гипотеза: да, т.к. это `main_dttm_col` и granularity 7745-запросов)?
- Полный список магазинов и приоритет подключения.
- Глубина истории для новых магазинов (для 7745 — 906 дней).
- Нужны ли отдельные источники для магазинов за пределами dataset 3035.
