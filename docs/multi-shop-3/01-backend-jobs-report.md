# MULTI-SHOP-3 / Этапы 1–2 — backend jobs и SQLite (отчёт)

**Дата:** 2026-11-29 · **HEAD (исторический этап 1–2.1):** `f493727`; актуальный HEAD после этапа 2.2 — `a43703e1a3d321bf9728c40ef818c186a3ae76f3` · **Branch:** `feature/multi-shop-2-extraction` · **Frontend не начат**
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

## 9. Этап 2.1 — усиление backend (выполнено)

**Фактический HEAD после исправлений:** `f493727` (ветка `feature/multi-shop-2-extraction`); staged 0, unstaged 7, untracked 1. Внесены изменения в `superset-adapter.ts`, `jobs-runner.ts`, `jobs-store.ts`, `extraction-api.ts`, `jobs-schema.ts`, `app.ts`, `tests/server/multi-shop-jobs.test.ts`; добавлен `tests/server/multi-shop-jobs-hardening.test.ts`.

| # | Исправление | Детали |
|---|---|---|
| 1 | HTTP-статусы Superset | `chartData()` проверяет статус; 401/403 → `SupersetHttpError` без повторов; 429/500/502/503/504 и сетевые сбои → ≤3 попыток с backoff+jitter; исчерпание → `FAILED`, не `NO_DATA`; пустой массив не считается успехом при ошибке HTTP; фактические повторы пишутся в `FetchResult.retries`; в события не попадают сырые ответы, токены и cookies |
| 2 | Фильтрация периода | поддержаны обе даты, только начало (`from : 2999-12-31`), только конец (`1970-01-01 : to`), без ограничения; ни один предел не игнорируется; добавлена календарная проверка дат (`2026-02-30` отклоняется) |
| 3 | Отмена заданий | отмена в очереди — задание не начинает выполнение; отмена во время PREFLIGHT не запускает FETCH; отмена во время FETCH останавливает обработку и запись; статус `CANCELLED` терминален и не перезаписывается рабочим; события фиксируют стадию отмены; исправлено двойное уменьшение счётчика `queued` |
| 4 | SQLite verification | сопоставляются нормализованные наблюдения, уникальные наблюдения, отброшенные дубли, фактически записанные строки, независимо прочитанные строки, чужие `shopNo` и границы диапазона; `SQLITE_VERIFY_PASS` только при согласованности всех показателей; количество вставок больше не единственное ожидаемое значение; storage-endpoint недоступен до терминального статуса |
| 5 | Временные метки | **фактический формат подтверждён по сохранённому raw 8145: `date_order` = epoch milliseconds (number)**; поддержаны epoch ms и ISO; epoch seconds отклоняются как неподтверждённые; NULL/некорректные метки не дают `SUCCESS` (статус `PARTIAL`), NULL не подменяется нулём и текущей датой |
| 6 | Прочее | preflight проверяет наличие `shopno`, `date_order` и всех метрик; ошибка регистрации версии в `schema_migrations` больше не подавляется; неудачная инициализация хранилища не скрывается (модуль не работает «молча»); `limit` в списке заданий ограничен 1…200 |

**Тесты (этап 2.1):** `tests/server/multi-shop-jobs-hardening.test.ts` (172 строки) — классы HTTP-ответов и retry-политика, форматы временных меток (epoch ms/ISO/секунды/NULL/мусор), комбинации периода, календарные даты, отмена в очереди / во время PREFLIGHT / во время FETCH, неполное сохранение → `SQLITE_VERIFY_FAIL`, ошибка адаптера → `FAILED` (не `NO_DATA`), storage до завершения записи, ограничение `limit`.

| Команда | Результат |
|---|---|
| `bun test tests/server/multi-shop-jobs.test.ts tests/server/multi-shop-jobs-hardening.test.ts` | **20 pass / 0 fail** |
| `bun test tests/server` (`MULTI_SHOP_DISABLED=1`) | **209 pass / 0 fail** |
| `bunx tsc --noEmit` | **0 ошибок** |
| Лимиты файлов | максимум 172 строки (≤200) |

**Неизменность:** `.env` (mtime 2026-11-21 00:32), данные 7745/8145/8889/9108 и 46 файлов `data/multi-shop-2/**` — без изменений; реальные выгрузки не запускались; SQL/SQLLab не использовались; `tools/fetch-darkstore-aggregates.ts` не изменялся; commit/push не выполнялись.

**Остающиеся ограничения:** реальный HTTP-запрос Superset нельзя прервать мгновенно — отмена останавливает обработку между страницами и стадиями, текущий запрос завершается; ленивое открытие БД по запросу (сейчас — при старте API); реальный прогон адаптера через API заданий ещё не выполнялся.


## 8. Открытые пункты (до приёмки backend)

1. ~~Разобрать 4 падения в `tests/server`~~ — **закрыто**: причина в монтировании модуля (открытие рабочей БД при импорте), добавлен `MULTI_SHOP_DISABLED=1` + `try/catch`; набор `tests/server` — 197 pass / 0 fail.
2. ~~Отложенное открытие БД в `app.ts`~~ — **частично закрыто** флагом окружения; полноценный ленивый резолвер хранилища (по запросу) остаётся улучшением.
3. Подключить реальный адаптер Superset к раннеру (адаптер реализован, фактическая выгрузка в этом этапе не запускалась).
4. Frontend не начат — по условию этапа.
