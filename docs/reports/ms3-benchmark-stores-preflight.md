# MS3-01 / MS3-01B: Benchmark Stores Discovery & Preflight — отчёт

**Дата:** 2026-11-24 (обновлено 2026-12-03: MS3-01B — разделение extraction/forecast eligibility + live readiness)
**Ветка:** `feature/multi-shop-2-extraction`
**Режим:** Read-only (реальные запросы к Superset в автономной проверке не выполнялись; live — действие оператора)
**Коммит:** `2b7cc24` (финальный MS3-01) + правки MS3-01B в рабочем дереве (не закоммичены до приёмки)

---

## 1. Реализованные компоненты

### 1.1 Benchmark Registry (`src/server/shops/benchmark-registry.ts`)

Типизированный неизменяемый реестр четырёх эталонных магазинов:

| Benchmark ID | shopNo |
|---|---|
| benchmark-6028 | 6028 |
| benchmark-8958 | 8958 |
| benchmark-8471 | 8471 |
| benchmark-9493 | 9493 |

- Нормализация shopNo через существующую `normalizeShopNo` (Shop Identity).
- Инварианты (отсутствие дублей, корректность shopNo) проверяются при сборке реестра — fail fast на импорте.
- `Object.freeze` на массиве и каждом элементе; потребители не могут изменить конфигурацию.
- Идентичность магазина не смешивается с Source Profile / Metric Profile.

API модуля: `listBenchmarkShops()`, `includedBenchmarkShops()`, `getBenchmarkById()`, `getBenchmarkByShopNo()`.

### 1.2 Benchmark Preflight Service (`src/server/shops/benchmark-preflight.ts`)

Пакетный read-only сервис `createBenchmarkPreflightService({ transport?, maxAttempts?, pauseMs?, sleep?, now? })`.

Логика на магазин (строго последовательно, concurrency = 1):

1. Нормализация shopNo (Shop Identity).
2. Lookup через существующую интерпретацию Shop Lookup (`interpretLookupResponse`) — логика не дублируется.
3. Если магазин не найден / источник недоступен — статус зафиксирован, переход к следующему.
4. Если найден — проверка Source Profile по datasetId (fallback на DARKSTORE_3035 для неизвестного dataset запрещён).
5. Один bounded `GET /api/v1/dataset/:id` (dataset-detail): наличие shop-поля, saved metrics.
6. Временные поля — **только по `allowedTimeFields` доступных метрик** (MS3-01B §4), а не максимум по всем полям источника; `date_supply` — единственное daily-поле метрики `qty_orders_delivered`, про `date_order` как daily ничего не утверждается.
7. Метрики разрешаются через существующий `resolveMetricsForSource` (кросс-датасет отклоняется).
8. Исключение одного магазина не прерывает пакет.

**MS3-01B §1 — разделение eligibility:** extraction `blockingReasons` содержит только причины невозможности выгрузки; `FORECAST_NOT_ELIGIBLE` из блокеров **удалён**. Прогнозная готовность — отдельный независимый статус `forecastStatus` (`FORECAST_ELIGIBLE` / `FORECAST_NOT_ELIGIBLE` / `FORECAST_NOT_ASSESSED`) + `forecastBlockers`; правило — существующая `forecastEligible()` из `metric-profile.ts` (только CONFIRMED-семантика и `forecastEligible=true`; при PROVISIONAL `forecastStatus = FORECAST_NOT_ELIGIBLE`, не обходится).

**MS3-01B §3 — внедряемый sleep:** конструктор принимает `sleep?: (ms) => Promise<void>`; троттлинг, retry и межмагазинная пауза используют одну функцию. Тесты подставляют no-op.

Структура результата на магазин (`BenchmarkShopResult`): независимые `lookupStatus`, `sourceStatus`, `shopFieldStatus`, `timeFieldStatus`, `metricStatus`, `preflightStatus` + `blockingReasons`, `availableMetricProfileIds`, `supportedTimeFields`, `forecastStatus`, `forecastBlockers`, `checkedAt`. Неизвестные значения — `null` / `[]`.

Дополнительно: `buildDryRunReport()` (проверка конфигурации без обращений к транспорту, считает timeFieldStatus по allowedTimeFields и forecast-статус), `writeBenchmarkReport()` (синхронная запись JSON по явному пути оператора).

### 1.3 API endpoint (`src/server/shops/extraction-api.ts`)

`POST /api/multi-shop/benchmarks/preflight` — read-only, защищён существующим Hono middleware приложения (Host allowlist + Origin allowlist на `/api/*`; `toErrorResponse` не раскрывает внутренние детали).

Запрос: `{}` — все магазины реестра; `{ "shops": ["6028"] }` — выборочная проверка (shopNo валидируются regex до обращения к источнику); `{ "dryRun": true }` — проверка конфигурации без запросов к Superset.

Ответ: `200` + `{ status: "ok", data: BenchmarkPreflightReport }`.
Ошибки: `400 INVALID_SHOPS / INVALID_SHOPNO`; `503 SOURCE_UNAVAILABLE` (нет зависимости `benchmarks` или авария сервиса).

Endpoint не создаёт extraction jobs и не изменяет данные. Зависимость `benchmarks` проброшена через `MultiShopApiDeps` / `createMultiShopApi` (production — defaultTransport, тесты — мок).

### 1.4 CLI (`tools/benchmark-preflight.ts`)

```
bun tools/benchmark-preflight.ts --all
bun tools/benchmark-preflight.ts --shop 6028
bun tools/benchmark-preflight.ts --all --out output/benchmarks/preflight.json
bun tools/benchmark-preflight.ts --dry-run
```

npm-скрипты: `bun run benchmarks:preflight -- --all`, `bun run benchmarks:test`.

Вывод: количество проверенных/найденных магазинов, доступных источников и метрик, ошибок, статусы по каждому магазину, список блокирующих причин (extraction) и forecast-статус. Коды возврата: `0` — блокирующих ошибок нет, `3` — есть PREFLIGHT_FAILED/ошибки реестра, `2` — ошибка аргументов.

`--dry-run` не выполняет ни одного обращения к Superset (в т.ч. authenticate).

---

## 2. Результаты автоматических тестов

Файл: `tests/server/ms3-benchmark-preflight.test.ts` (mock-транспорт, без реального Superset).

| # | Сценарий | Результат |
|---|---|---|
| 1 | Все четыре магазина найдены | PASS |
| 2 | Один магазин не найден | PASS |
| 3 | Источник Superset недоступен | PASS |
| 4 | Нет подходящего Source Profile | PASS |
| 5 | Магазин найден, метрика отсутствует | PASS |
| 6 | Временное поле не поддерживается | PASS |
| 7 | Preflight возвращает ошибку | PASS |
| 8 | Ошибка одного не прерывает пакет | PASS |
| 9 | Повторный запуск — корректная структура | PASS |
| 10 | Не создаёт extraction jobs | PASS |
| 11 | Не пишет в постоянное хранилище | PASS |
| 12 | forecastEligible=false не обходится; forecast — отдельный статус (FORECAST_NOT_ELIGIBLE отсутствует в blockingReasons) | PASS |
| 13 | Неизвестный dataset без fallback на 3035 | PASS |
| 14 | CLI --dry-run без запросов к Superset | PASS |

Итоги прогонов (фактические):

- `bun test tests/server/ms3-benchmark-preflight.test.ts`: **21 pass / 0 fail** (46 expect).
- Существующие тесты `src/server/shops` (identity, source-profile, lookup, adapter): **42 pass / 0 fail**.
- Полный `tests/server`: **444 pass / 0 fail** (1929 expect, 24 файла).
- `bunx tsc --noEmit`: **0 ошибок**.

Проверка side effects: сервис не принимает JobsStore/Runner (архитектурно); transport в тестах — только мок; `--dry-run` не создаёт транспорт; интеграционный тест с реальным `createBenchmarkPreflightService()` + mock `HttpTransport` доказывает `metricStatus=METRIC_AVAILABLE` + `forecastStatus=FORECAST_NOT_ELIGIBLE` + `preflightStatus=PREFLIGHT_PASSED` при доступных provisional-метриках.

---

## 3. Ограничения существующих реестров

### Source Profile Registry (`source-profile.ts`)

- Подтверждён ровно один профиль: `darkstore-3035` (dataset 3035, `shopno: integer`, timezone ASSUMED).
- `getProfileByDatasetId` для неизвестного dataset возвращает `null` — fallback запрещён и в новом сервисе.
- Для эталонных магазинов, чьи данные лежат в других datasets, текущий реестр даст `SOURCE_PROFILE_UNSUPPORTED`. Это ожидаемый результат preflight, а не баг.

### Metric Profile Registry (`metric-profile.ts`)

- Зарегистрирована одна метрика: `qty_orders_delivered` (dataset 3035), `semanticsStatus = PROVISIONAL`, `forecastEligible = false`. Правило не ослаблено.
- `forecastEligible=false` не обходится: extraction не блокируется, но `forecastStatus = FORECAST_NOT_ELIGIBLE` (+ `FORECAST_NOT_ELIGIBLE` и `SEMANTICS_NOT_CONFIRMED` в `forecastBlockers`, а не в `blockingReasons`).
- Если dataset не отдаёт список saved metrics, метрика получает `METRIC_UNCONFIRMED` (не `METRIC_AVAILABLE`).

### Временные поля (MS3-01B §4)

- Статус времени считается по `allowedTimeFields` метрик (для `qty_orders_delivered` это только `date_supply`); максимум по всем `supportedTimeFields` источника больше не берётся.
- `date_order` не объявляется daily-verified: в метриках его нет, `timeFieldStatus` для него не считается.

### Прочее

- Shop Lookup подтверждает наличие строк магазина, но не историю и не пригодность к прогнозированию.
- Часовой пояс профиля — `ASSUMED` (Europe/Moscow), семантика даты атрибуции заказа не подтверждена.

---

## 4. Фактические результаты проверки четырёх магазинов (автономная проверка)

Реальный Superset в рамках автономной проверки **не запрашивался** (live — отдельное действие оператора после явной авторизации; см. раздел 6 «Live readiness»).

| shopNo | benchmarkId | lookupStatus | sourceStatus | preflightStatus | forecastStatus | Факт источника |
|---|---|---|---|---|---|---|
| 6028 | benchmark-6028 | NOT_CHECKED | NOT_CHECKED | NOT_CHECKED | FORECAST_NOT_ASSESSED | **NOT_CHECKED** |
| 8958 | benchmark-8958 | NOT_CHECKED | NOT_CHECKED | NOT_CHECKED | FORECAST_NOT_ASSESSED | **NOT_CHECKED** |
| 8471 | benchmark-8471 | NOT_CHECKED | NOT_CHECKED | NOT_CHECKED | FORECAST_NOT_ASSESSED | **NOT_CHECKED** |
| 9493 | benchmark-9493 | NOT_CHECKED | NOT_CHECKED | NOT_CHECKED | FORECAST_NOT_ASSESSED | **NOT_CHECKED** |

Mock-результаты тестов не являются фактическими данными источников.

---

## 5. Условия перехода к следующему этапу (выгрузка/прогноз)

1. Операторский live-запуск `bun run benchmarks:preflight -- --shop 6028 --out docs/reports/ms3-benchmark-preflight-6028.json` (одно-магазинный) после явной авторизации владельца; проверить source/profile resolution и не подменять dataset/профиль.
2. При валидном одно-магазинном результате — `bun run benchmarks:preflight -- --all --out docs/reports/ms3-benchmark-preflight.json`.
3. По итогам live: для магазинов вне dataset 3035 — подтверждённые Source Profile; для новых метрик — Metric Profile (semantics-аудит).
4. Подтвердить семантику `qty_orders_delivered` и таймзону — до перехода `forecastEligible` (сейчас PROVISIONAL → FORECAST_NOT_ELIGIBLE).
5. Контролируемая выгрузка и прогнозирование — только после закрытия пунктов 1–4; в MS3-01/01B не выполнялись.

---

## 6. Live readiness (MS3-01B Phase B — НЕ запускается без явной авторизации владельца)

- CLI готов: `--shop 6028 --out docs/reports/ms3-benchmark-preflight-6028.json`, затем `--all --out docs/reports/ms3-benchmark-preflight.json`.
- Отчёт `docs/reports/ms3-benchmark-preflight.json` уже в индексе git (пустой каркас от autocommit — фактическое содержимое появится только после live-запуска).
- Ограничения live-запуска: без extraction jobs, без исторических наблюдений, без записи в SQLite/постоянное хранилище, без reconciliation/forecast/backtest, без изменения семантики/forecast eligibility, без добавления неподдерживаемых Source Profiles, без вывода credentials/cookies/CSRF.
- **Verdict до live:** `BLOCKED` на live-запуск (нет явной авторизации владельца в этой сессии); автономная приёмка по коду/тестам — `ACCEPTED` (код, типы, 444 теста, dry-run без запросов).
