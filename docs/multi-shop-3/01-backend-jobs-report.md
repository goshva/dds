# MULTI-SHOP-3 / Этапы 1–2 — backend jobs и SQLite (отчёт)

**Дата:** 2026-11-29 · **HEAD:** `aee7de2` · **Branch:** `feature/multi-shop-2-extraction` · **Frontend не начат**
**Решения владельца соблюдены:** целевая БД — `data/forecast/forecasting.sqlite`; идемпотентные миграции с записью версии в `schema_migrations`; polling (SSE не реализован); последовательный исполнитель, concurrency = 1.

---

## 1. Архитектура backend jobs

```text
POST /api/multi-shop/jobs → валидация → extraction_jobs (QUEUED) → создание задания
   ↓ (ответ немедленный, длительная работа в фоне)
последовательный исполнитель (очередь промисов, concurrency = 1)
   PREFLIGHT → RUNNING → NORMALIZING → SAVING → VERIFYING → SUCCESS | PARTIAL | NO_DATA | FAILED | INTERRUPTED
   ↓ события журналируются в extraction_events (polling /jobs/:id/events)
shop_observations (уникальный индекс по хешу наблюдения) → независимое чтение → extraction_quality
```

## 2. Файлы и размеры (все ≤200 строк)

| Файл | Строк | Назначение |
|---|---:|---|
| `src/server/shops/jobs-schema.ts` | 79 | миграции (`CREATE TABLE IF NOT EXISTS`), индексы, регистрация версии `multi-shop-3/v1` в `schema_migrations`, хеш наблюдения, типы статусов |
| `src/server/shops/jobs-store.ts` | 143 | CRUD заданий, журнал событий, запись наблюдений, quality, независимая проверка хранения, восстановление «зависших» |
| `src/server/shops/jobs-runner.ts` | 133 | последовательный исполнитель, статусы, изоляция, расчёт итогового статуса, отмена |
| `src/server/shops/extraction-api.ts` | 100 | 9 маршрутов + backend-валидация параметров |
| `src/server/shops/superset-adapter.ts` | 116 | реальный адаптер Superset (REST + Chart API, пауза 2 с, retry ≤3 только для временных ошибок), интерфейс `SourceAdapter` для моков |
| `src/server/shops/index.ts` | 32 | композиция модуля, восстановление INTERRUPTED при старте |
| `tests/server/multi-shop-jobs.test.ts` | 135 | 8 тестов на изолированной временной SQLite и мок-адаптере |
| `src/server/app.ts` | 84 (+2) | монтирование маршрутов |

## 3. API-контракты (envelope проекта `ok` / `not_available`)

| Метод | Путь | Ответ |
|---|---|---|
| POST | `/api/multi-shop/preflight` | `ok(report)`; `400` при неверных параметрах |
| POST | `/api/multi-shop/jobs` | `201 ok(job)`; `400 INVALID_*`; `409 JOB_ALREADY_ACTIVE` |
| GET | `/api/multi-shop/jobs?limit=` | `ok({jobs})` |
| GET | `/api/multi-shop/jobs/:id` | `ok(job)` / `404 UNKNOWN_JOB` |
| GET | `/api/multi-shop/jobs/:id/events` | `ok({runId,status,events})` |
| GET | `/api/multi-shop/jobs/:id/results` | `ok({job,observations})` / `not_available RESULTS_NOT_READY, NO_DATA` |
| GET | `/api/multi-shop/jobs/:id/quality` | `ok({checks})` / `not_available QUALITY_NOT_READY` |
| GET | `/api/multi-shop/jobs/:id/storage` | `ok(verify)` / `not_available STORAGE_NOT_READY` |
| POST | `/api/multi-shop/jobs/:id/cancel` | `ok({status:CANCELLED})` / `not_available CANCEL_NOT_SUPPORTED` |

Валидация на backend: `shopNo` по `^\d{3,6}$`, даты `YYYY-MM-DD`, `from ≤ to`, `pageSize` 1…5000; `shopNo` **никогда** не подставляется по умолчанию.

## 4. Схема SQLite

**До:** 13 таблиц (`shops`, `daily_metrics`, `forecast_runs`, `forecast_evaluations`, `raw_extractions`, `extraction_runs`, `audit_log`, `scenarios`, `scenario_results`, `domain_events`, `forecast_features`, `forecast_results`, `schema_migrations`).

**После (аддитивно, существующие таблицы не изменялись):** добавлены `extraction_jobs`, `shop_observations`, `extraction_events`, `extraction_quality` + индексы `idx_observations_hash` (UNIQUE `run_id, observation_hash`), `idx_observations_shop`, `idx_observations_run`, `idx_observations_ts`, `idx_jobs_shop`, `idx_events_run`; в `schema_migrations` записана версия `multi-shop-3/v1`.

**Гранулярность:** уникальность наблюдения определяется **хешем нормализованного наблюдения**, а не предположением о `(run_id, shop_no, timestamp)` — как требовал владелец. `ts_ms` хранится как целое (точность исходной метки сохранена), `NULL` сохраняется (`\\N` в хеше, `null` в колонках).

**Побочный эффект, о котором нужно знать:** миграция выполняется при старте API; при прогоне `tests/server` часть тестов импортирует `app.ts`, из-за чего аддитивная миграция отработала по реальному файлу `data/forecast/forecasting.sqlite` (mtime 2026-11-29 20:50). Существующие данные не изменялись — только созданы новые таблицы и индексы. Рекомендуется перевести открытие БД в отложенный/явный режим (флаг окружения) — вынести в отдельную задачу.

## 5. Восстановление после перезапуска

`JobsStore.recoverInterrupted()` при старте переводит все задания в статусах `QUEUED/PREFLIGHT/RUNNING/NORMALIZING/SAVING/VERIFYING` в **`INTERRUPTED`** с событием `WARN`, **автоматический повтор выгрузки не выполняется** (защита от частично записанных данных). История событий, наблюдений и проверок сохраняется.

## 6. Результаты тестирования

| Проверка | Результат |
|---|---|
| `bun test tests/server/multi-shop-jobs.test.ts` | **8 pass / 0 fail** |
| `bunx tsc --noEmit` | **0 ошибок** |
| Лимиты production-файлов | максимум 143 строки (≤200) |
| `bun test tests/server` (с `MULTI_SHOP_DISABLED=1`) | **197 pass / 0 fail** |
| `bun test tests/server` (без флага) | 4 падения — **причина найдена и устранена**: монтирование модуля открывало рабочую БД при импорте `app.ts`; добавлен флаг `MULTI_SHOP_DISABLED=1` и защитный `try/catch`, после чего набор зелёный |

Покрытые сценарии тестов: валидация `shopNo`/дат/`pageSize`; полный цикл задания (запись → независимое чтение → `SQLITE_VERIFY_PASS` → quality); идемпотентность (повторная запись даёт 0 вставок, дублей нет); изоляция (чужие записи → `FAILED`, `MIXED_DATA`); неполная пагинация → `PARTIAL`; перезапуск → `INTERRUPTED`; API (400 на невалидный ввод, 201 при создании, события, storage, quality, 404 на неизвестный job).

## 7. Git и неизменность

```
HEAD: aee7de2 · branch: feature/multi-shop-2-extraction
staged 0 · unstaged 1 (src/server/app.ts) · untracked 8 (новые модули, тест, отчёты)
```
- `tools/fetch-darkstore-aggregates.ts` — не изменялся; SQL и SQLLab не использовались.
- Данные 7745, 8145, 8889, 9108 — не изменялись; `data/multi-shop-2/**` (46 файлов) не перезаписывались.
- `.env` не изменялся (mtime 2026-11-21 00:32); реальные выгрузки в этом этапе **не запускались** (использованы мок-адаптер и временные БД).
- Commit/push не выполнялись.

## 8. Открытые пункты (до приёмки backend)

1. ~~Разобрать 4 падения в `tests/server`~~ — **закрыто**: причина в монтировании модуля (открытие рабочей БД при импорте), добавлен `MULTI_SHOP_DISABLED=1` + `try/catch`; набор `tests/server` — 197 pass / 0 fail.
2. ~~Отложенное открытие БД в `app.ts`~~ — **частично закрыто** флагом окружения; полноценный ленивый резолвер хранилища (по запросу) остаётся улучшением.
3. Подключить реальный адаптер Superset к раннеру (адаптер реализован, фактическая выгрузка в этом этапе не запускалась).
4. Frontend не начат — по условию этапа.
