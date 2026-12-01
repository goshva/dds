# MS2-PARSE-ONLY-01 — IMPLEMENTATION: парсинг данных DarkStore по ID магазина

**Дата:** 2026-12-01 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `58caa03889fb941658aaaf41db2c36aab91fcf19`
**Режим:** реализация + тесты. Прогнозирование не реализовывалось и не запускалось.
**Статус:** реализация — **DONE**; live-пилот — **BLOCKED_BY_ENVIRONMENT** (см. `ms2-parse-only-01-pilot-summary.md`).

---

## 1. Поток данных

```text
shopNo → Source Profile (3035) → Saved Metric Profile (qty_orders_delivered)
      → buildSavedMetricQuery (filters: shopno IN [...], groupby shopno, granularity date_supply, P1D)
      → POST /api/v1/chart/data
      → parseDailyBucket (числовая полночь UTC | bucket-label)
      → matchesShopNo (построчная изоляция)
      → shop_metric_observations (SQLite)
      → независимая верификация + quality
      → GET /api/multi-shop/jobs/:id/{results,quality,storage}
```

Прогнозирование в потоке отсутствует.

---

## 2. Изменённые и новые файлы

| Файл | Строк | Изменение |
|---|---:|---|
| `src/server/shops/daily-bucket.ts` | 53 | **новый**: разбор дневной метки, `SavedMetricTimestampError` |
| `src/server/shops/saved-metric-adapter.ts` | 185 | Использует `parseDailyBucket(value, period)`, считает `outOfPeriodTimestamps`, сохраняет `dateSource` |
| `src/server/shops/metric-observations.ts` | 126 | Аддитивные колонки `source_ts_ms`, `date_source`; запись/чтение происхождения метки |
| `src/server/shops/jobs-runner.ts` | 196 | `FetchResult.outOfPeriodTimestamps` |
| `src/server/shops/jobs-runner-metric.ts` | 78 | Обязательная проверка `timestamps_in_period` |
| `tests/server/multi-shop-parse-only.test.ts` | — | **новый**: 13 тестов |
| `tests/server/multi-shop-saved-metric.test.ts` | — | Обновлён контракт метки |
| `tests/server/multi-shop-2b-2-1-hardening.test.ts` | — | Числовая метка с ненулевым временем → `AMBIGUOUS_TIMESTAMP` |

Архитектура M3 не переписана: используются существующие `saved-metric-adapter`, `jobs-runner-metric`, `metric-observations`, `jobs-store`, `extraction-api`.

---

## 3. Новое правило разбора timestamp

Числовая метка принимается **только** при одновременном выполнении условий:

1. значение — число;
2. конечное и целочисленное;
3. ms-timestamp (`≥ 1e12`);
4. преобразуется в корректную дату;
5. время ровно `00:00:00.000 UTC`;
6. дата внутри запрошенного периода (`from ≤ date < to`).

Тогда `date = new Date(ts).toISOString().slice(0, 10)`, `dateSource = "chart_epoch_utc_midnight"`.
Преобразование через `Europe/Moscow` **не выполняется**; таймзона ClickHouse **не утверждается**.

| Ситуация | Результат |
|---|---|
| секунды (`< 1e12`), `NaN`, `Infinity`, `≤ 0`, дробное | `invalid` → `INVALID_TIMESTAMP` (fail closed) |
| ненулевое время UTC | `ambiguous_time` → `AMBIGUOUS_TIMESTAMP` (fail closed) |
| ISO-строка с не-UTC смещением | `ambiguous_zone` → `AMBIGUOUS_TIMEZONE` (fail closed) |
| дата вне периода | `out_of_period` → отклоняется, обязательная проверка FAIL |
| строковая дата / ISO-полночь | `bucket_label` |
| отсутствует | `missing` → счётчик `missingTimestamps` |

---

## 4. Сохранение

- Таблица `shop_metric_observations` (legacy `shop_observations` не используется).
- Аддитивная миграция: `source_ts_ms INTEGER`, `date_source TEXT NOT NULL DEFAULT 'bucket_label'`; существующие записи не пересчитываются.
- В каждой записи: `run_id`, `shop_no`, `metric_profile_id`, `date`, `value`, `unit`, `semantics_status`, `source_ts_ms`, `date_source`, `observation_hash`.
- `NULL` сохраняется как `NULL`; повторная агрегация не выполняется (`canonicalOperation = NONE`).
- Идемпотентность и immutable snapshot — из Stage 2B.2/2B.2.1.

---

## 5. Проверки

| Проверка | Команда | Результат |
|---|---|---|
| TypeScript | `bunx tsc --noEmit` | **exit 0** |
| Parse-only тесты | `bun test tests/server/multi-shop-parse-only.test.ts` | **13 pass / 0 fail** |
| Полный целевой набор (16 файлов) | `bun test <16 файлов>` | **145 pass / 0 fail** |
| Production-файлы контура > 200 строк | — | **нет** (max 196) |
| Прогнозирование | — | не реализовывалось, не запускалось |

Покрыто: семь известных timestamp 7745, полночь UTC, ненулевое время, секунды/NaN/Infinity/дробные, `missing`, `out_of_period`, ISO bucket-label и зона, изоляция (`foreignRecords` → `MIXED_DATA`), отсутствие смешения магазинов, сохранение `shop_no`/`source_ts_ms`/`date_source`, NULL, идемпотентность, hash set, границы дат, `NO_DATA`/`FAILED`/`SUCCESS`.

---

## 6. Ограничения

- Live-пилот не выполнен: `superset.svc.vkusvill.ru` недоступен по HTTPS из среды агента (общий egress работает; см. summary).
- Значения 7745 из раздела 2.5 задания остаются **owner-provided reference**, а не результатом запуска агента.
- `semanticsStatus = PROVISIONAL`, `forecastEligible = false`, `canonicalOperation = NONE`, `timezoneStatus = ASSUMED` — без изменений.
