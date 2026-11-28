# MULTI-SHOP-1 / Gate B — изоляция данных

**Режим:** проектирование; данные не изменялись · **HEAD:** `6d4e736`

---

## 1. Canonical data

Целевая структура (файлы 9108/8889 **не создавать** на Gate B/C):

```text
data/processed/forecasting/
  7745/canonical_daily_delivered_orders.csv      # существует, не перемещать
  9108/canonical_daily_<metric>.csv              # только после подтверждения метрики
  8889/canonical_daily_<metric>.csv
```

Правила (FACT-совместимые):

1. Каждый магазин имеет **отдельный** canonical-ряд; копирование файла 7745 под другим именем запрещено.
2. Отдельная таймзона, метрика, гранулярность, checksum и версия преобразования фиксируются в профиле магазина и в метаданных файла.
3. Существующие пути 7745 (`data/processed/forecasting/7745/…`) **не меняются** — обратная совместимость обязательна.
4. Canonical-контракт (стабилен для forecasting core): `date` (YYYY-MM-DD), `shop_no`, `metric`, `value`, `source_slice_id`, `source_row_hash` (состав взят из `src/server/sources.ts:28`).
5. Значение `NULL` в источнике не превращается в `0`: строка либо отсутствует, либо помечается как отсутствующее наблюдение (никаких нулевых подстановок).

## 2. SQLite

Сравнение вариантов:

| Критерий | A. Одна БД + обязательный `shop_no` | B. Отдельный файл БД на магазин |
|---|---|---|
| Простота MVP | высокая | средняя (управление файлами) |
| Целостность и транзакции | одна БД, ссылочная целостность сохраняется | межмагазинные операции затруднены |
| Риск смешивания | требует дисциплины запросов + `NOT NULL`/уникальных ключей | исключён структурно |
| Тестирование | проще (одна схема) | нужно поднимать N БД |
| Масштабирование | ограничено одним файлом | проще по размеру |
| Резервное копирование | один файл | N файлов |
| Миграции | одна | N |

**Решение: вариант A** — одна БД `data/forecast/forecasting.sqlite` с обязательным `shop_no` (NOT NULL) во всех таблицах, где данные зависят от магазина: canonical observations, forecast snapshots, reconciliations, model evaluation, shadow metadata, quality records, manifests. Уникальные ключи делаются составными, начиная с `shop_no` (например, `UNIQUE(shop_no, target_date, model_id, horizon, origin_date)`).

Обоснование: сохраняет существующее MVP-хранилище и единый файл резервной копии, поддерживает межмагазинную аналитику, не требует новых инфраструктурных компонентов. Риск смешивания снижается не структурой файлов, а обязательностью `shop_no` + shop-scoped репозиториями и тестами изоляции.

**FACT (инвентаризация read-only, 2026-11-28):** в `data/forecast/forecasting.sqlite` — **13 таблиц**. Уже есть `shops` (`shop_no`, `name`, `city`, `cluster_id`, `opened_at`, `tz`) — готовая основа каталога. `shop_no` присутствует: `daily_metrics` (TEXT NOT NULL), `forecast_features` (NOT NULL), `forecast_runs` (NOT NULL), `scenarios` (NOT NULL), `domain_events`, `extraction_runs`, `shops`. `shop_no` **отсутствует** в 6 таблицах: `audit_log`, `forecast_evaluations`, `forecast_results`, `raw_extractions`, `scenario_results`, `schema_migrations` — для них требуется миграция (добавить `shop_no` там, где данные зависят от магазина: `forecast_evaluations`, `forecast_results`, `raw_extractions`, `scenario_results`).

## 3. Shadow JSONL

```text
data/shadow/
  7745/{forecasts.jsonl, reconciliations.jsonl, manifest.json, shadow-monitor.json}   # существует
  9108/…  8889/…                                                                     # не создавать
```

Правила: `forecasts`, `reconciliations`, `manifest`, `shadow-monitor` и provenance — **независимы** для каждого магазина; reader-функции обязаны принимать `shopNo` без default-значения (устранить `= SHADOW_DIR`).

## 4. Snapshot identity

Текущая формула (по документации проекта): `SHA256(model_id|model_version|horizon|origin_date|target_date|input_data_version)`.

**Решение: включить `shopNo`**, новая формула: `SHA256(shop_no|model_id|model_version|horizon|origin_date|target_date|input_data_version)`.

Обоснование: без `shopNo` одинаковые параметры разных магазинов дают один и тот же ID → риск подмены при reconciliation и в отчётах. Стратегия совместимости: старые записи не пересчитываются; при чтении отсутствие `shop_no` трактуется как 7745 (явная документированная миграционная оговорка), новые записи всегда содержат магазин.

## 5. Защита от смешивания — обязательные тесты

1. Прогноз 7745 не читает данные 9108 (подмена пути → ошибка/пусто, не тихое чтение чужого).
2. Прогноз 9108 не читает 8889.
3. Reconciliation не использует snapshot другого магазина (проверка `shop_no` снапшота и записи сверки).
4. История не объединяет магазины (canonical-загрузчик отвергает чужие `shop_no` — механизм уже есть в `sources.ts:93-98`, расширить на shadow).
5. Checksum считается в контексте магазина (в `meta`/provenance указывается `shopNo`).
6. Manifest одного магазина не влияет на другой (отдельные файлы, отдельные проверки).

## 6. Провенанс

В каждый ответ API добавляется `meta.shopNo`; в provenance указывается магазин и его checksum. Перенос checksum одного магазина в ответ другого запрещён (правило действует и для сверок, у которых собственного provenance нет — им приписывается только `meta.source`).
