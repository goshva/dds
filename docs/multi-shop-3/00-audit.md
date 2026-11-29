# MULTI-SHOP-3 / Этап 0 — аудит и план реализации

**Дата:** 2026-11-29 · **HEAD:** `aee7de2da0f3c43a473d69a6fb3ea75c3b3e8573` («multi shop») — совпадает с базовым коммитом задания · **Branch:** `feature/multi-shop-2-extraction` · **Рабочее дерево: чистое (0 / 0 / 0)**
**Режим:** только чтение; production-код и данные не изменялись.

---

## 1. Аудит: ответы на обязательные вопросы

| # | Вопрос | Ответ (FACT) |
|---|---|---|
| 1 | Используется ли SQLite для агрегатов? | **Да, инфраструктура есть, но не для нашей выгрузки**: в `data/forecast/forecasting.sqlite` существуют таблицы `daily_metrics` (`shop_no` NOT NULL), `forecast_runs`, `forecast_features`, `scenarios`, `shops`; отдельной таблицы наблюдений выгрузки нет |
| 2 | Где файл БД | `SQLITE_PATH` из `.env`, значение по умолчанию — `./data/catalog.sqlite` (**1,8 ГБ**); бизнес-БД прогноза — `data/forecast/forecasting.sqlite` (6,7 МБ) |
| 3 | Какие таблицы существуют | в `forecasting.sqlite` — 13 таблиц (в т.ч. `shops`, `daily_metrics`, `forecast_runs`, `forecast_evaluations`, `raw_extractions`, `extraction_runs`, `audit_log`, `schema_migrations`) |
| 4 | Есть ли механизм миграций | **Каталога `migrations/` нет**; присутствует таблица `schema_migrations`, то есть версионирование схемы ведётся, но директории миграций в репозитории не найдено (NOT_VERIFIED: фактический механизм применения) |
| 5 | Есть ли API статуса задач | **Нет.** В `src/server/routes.ts` (127 строк) только 10 GET-маршрутов, POST-маршрутов нет; заданий/очередей/журналов событий нет |
| 6 | Как запускаются фоновые процессы | Отдельного раннера нет: в проекте используются `Bun.spawnSync` только в CLI-валидаторах (`validate.ts`, `cli.ts`, `audit.ts`), синхронно и без очереди |

## 2. Аудит: frontend, API, CLI (FACT)

| Область | Состояние |
|---|---|
| Маршруты UI | 7 ключей: `overview`, `history`, `quality`, `provenance`, `forecast`, `forecast-quality`, `forecast-diagnostics` — страницы «Выгрузка магазинов» нет |
| Файлы UI | `main.ts` 24, `app-render.ts` **205**, `routing.ts` ~195, `api/client.ts` 88; страницы: 11 модулей (72–348 строк) |
| API | 10 GET + catch-all 405; envelope `ok | not_available | error`; Origin-allowlist; SSE/polling отсутствуют |
| CLI выгрузки | `tools/fetch-multi-shop-aggregates.ts` (**151 строка**, версия 0.2.0) — пагинация offset + fallback на временные срезы, раздельные счётчики, уникальные `runs/<runId>/`, retry-матрица, `--dry-run/--yes` |
| Монолит | `tools/fetch-darkstore-aggregates.ts` (2 380 строк) — **не изменять** (запрещено заданием) |
| Тесты | `tests/server` 5 файлов, `tests/web` 12, `tests/forecasting`; dedicated-тестов нового extractor нет |

## 3. Данные, обнаруженные в рабочем дереве (FACT)

Каталог `data/multi-shop-2/` уже содержит **внешние** результаты выгрузок (не создавались в этом проходе):

| Run | Магазин | Страниц | Артефакты |
|---|---|---:|---|
| `2026-11-29T16-24-56-530Z` | 8889 | 13 | raw, normalized (2,24 МБ), manifest, quality, run |
| `2026-11-29T16-28-24-878Z` | 8145 | 18 | raw, normalized (3,23 МБ), manifest, quality, run + zip |
| `2026-11-28T21-35-03-459Z` | 9108 (прежний пилот) | 1 | raw, manifest, quality |
| `raw/9108/page-0001.json`, `manifests/9108.json`, `normalized/9108/observations.jsonl`, `quality/9108.json` | 9108 | 1 | артефакты первого пилота |

**Требование:** эти артефакты не перезаписывать; новые задания пишут только в собственные `runs/<runId>/`.

## 4. Препятствия и решения, требующие согласования

| # | Препятствие | Варианты | Рекомендация |
|---|---|---|---|
| 1 | `src/web/app-render.ts` = **205 строк** (>200) | (а) вынести dispatch/оболочку в отдельный модуль; (б) добавить страницу в отдельный модуль и расширить `app-render` — превысит лимит | **(а)** — рефакторинг `app-render` на 2 модуля ≤200 строк перед добавлением страницы |
| 2 | **Какая БД целевая?** `SQLITE_PATH` = `data/catalog.sqlite` (1,8 ГБ), а бизнес-данные прогноза — `forecasting.sqlite` | (а) писать в `forecasting.sqlite`; (б) в `catalog.sqlite`; (в) новая БД | **(а)** — рядом с `shops`/`daily_metrics`, где уже есть `shop_no`; новая БД запрещена без необходимости (задание) |
| 3 | Механизм миграций: `schema_migrations` есть, каталога `migrations/` нет | (а) добавить `migrations/` + раннер; (б) добавить таблицы идемпотентным `CREATE TABLE IF NOT EXISTS` в модуле схемы | **(б)** для MVP с фиксацией версии в `schema_migrations`; полноценный раннер — отдельная задача |
| 4 | Доставка событий: SSE или polling | (а) SSE через Hono `streamSSE`; (б) polling 1–2 с | **(б) polling** как основной (проще, устойчив к перезапуску), SSE — опционально; задание допускает polling |
| 5 | Фоновое выполнение | (а) `Bun.spawn` отдельного процесса; (б) внутренний последовательный исполнитель в backend | **(б)** — очередь в SQLite + один исполнитель в процессе API, concurrency = 1 |

## 5. План реализации (файлы, этапы)

### Этап 1 — Backend jobs (без UI)
| Файл (проект) | Назначение | Строк |
|---|---|---|
| `src/server/shops/jobs-store.ts` | таблицы `extraction_jobs`, `shop_observations`, `extraction_quality`; CRUD заданий и событий | ≤200 |
| `src/server/shops/jobs-runner.ts` | последовательный исполнитель: preflight → fetch → normalize → save → verify; concurrency 1; восстановление «зависших» RUNNING при старте | ≤200 |
| `src/server/shops/jobs-events.ts` | журнал событий (уровни INFO/WARN/ERROR/SUCCESS, метки времени) | ≤150 |
| `src/server/shops/extraction-api.ts` | маршруты: `POST /preflight`, `POST /jobs`, `GET /jobs`, `GET /jobs/:id`, `GET /jobs/:id/events`, `GET /jobs/:id/results`, `GET /jobs/:id/quality`, `GET /jobs/:id/storage`, `POST /jobs/:id/cancel` | ≤200 |

### Этап 2 — SQLite persistence
- схема: `extraction_jobs(id TEXT PK, shop_no TEXT, dataset_id INTEGER, requested_from, requested_to, status, started_at, finished_at, rows_received, observations_count, pages_count, error_message, created_at)`;
- `shop_observations(id INTEGER PK, run_id TEXT, shop_no TEXT, timestamp TEXT, rows_total, qty_collected, restr_orders, was_collected, darkkitchen_ordered, created_at)`, уникальный ключ `(run_id, shop_no, timestamp)`, индексы по `shop_no`, `run_id`, `timestamp`;
- `extraction_quality(id, run_id, check_name, status, expected_value, actual_value, details, created_at)`;
- независимая проверка чтением: количество, `COUNT(DISTINCT timestamp)`, min/max, агрегаты, чужие `shop_no` = 0.

### Этап 3 — Frontend
- рефакторинг `app-render.ts` → 2 модуля ≤200 строк (п. 4.1);
- `src/web/pages/shop-extraction.ts` (форма preflight/запуск), `shop-extraction-job.ts` (карточка задания), `shop-extraction-console.ts` (консоль событий, автопрокрутка, копирование/скачивание лога), `shop-extraction-results.ts` (метрики, временная структура, quality, SQLite-верификация);
- маршрут `#extraction` в `routing.ts` + пункт навигации; восстановление состояния по `runId` (в URL/`localStorage`).

### Этап 4–6 — SQLite verification UI, интеграционные тесты, приёмка
- отображение «Данные сохранены в SQLite» с таблицей, `run_id`, временем и результатом независимого чтения;
- тесты: валидация `shopNo`, preflight, статусы, retry-матрица, частичная выгрузка (PARTIAL), отмена, восстановление после перезапуска, идемпотентность, изоляция, SQLite verify;
- приёмка: прогон на `8145`, затем `8889` (по согласованию; массовая выгрузка запрещена).

## 6. Ограничения, которые будут соблюдаться

Только REST и Chart API (SQL/SQLLab запрещены), concurrency 1, пауза ≥2 с, retry ≤3 только для временных ошибок (401/403 без повторов), credentials только на backend, отсутствие токенов/cookies в логах и UI, `NULL ≠ 0`, изоляция по `shopNo`, неперезапись существующих артефактов и данных 7745, production TS ≤200 строк, без новых зависимостей, commit/push не выполняются.

## 7. NOT_VERIFIED

- фактический механизм применения миграций (`schema_migrations` без каталога);
- содержание внешних run-артефактов 8145/8889 (созданы не в этом проходе; проверялись только имена и размеры);
- доступность `streamSSE` в текущей версии Hono (при выборе polling — не требуется).

## 8. Статус

**Этап 0 — `COMPLETE`.** Реализация не начата: production-код не изменялся, БД и данные не затрагивались, commit/push не выполнялись. Ожидается решение владельца по четырём пунктам раздела 4 (рефакторинг `app-render`, целевая БД, механизм миграций, polling вместо SSE) — после этого начинается Этап 1.
