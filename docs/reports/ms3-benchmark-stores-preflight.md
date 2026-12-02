# MS3-01: Benchmark Stores Discovery & Preflight — отчёт

**Дата:** 2026-11-24
**Ветка:** `feature/multi-shop-2-extraction`
**Режим:** Read-only (реальные запросы к Superset не выполнялись)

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

Пакетный read-only сервис `createBenchmarkPreflightService({ transport?, maxAttempts?, pauseMs?, now? })`.

Логика на магазин (строго последовательно, concurrency = 1):

1. Нормализация shopNo (Shop Identity).
2. Lookup через существующую интерпретацию Shop Lookup (`interpretLookupResponse`) — логика не дублируется.
3. Если магазин не найден / источник недоступен — статус зафиксирован, переход к следующему.
4. Если найден — проверка Source Profile по datasetId (fallback на DARKSTORE_3035 для неизвестного dataset запрещён).
5. Один bounded `GET /api/v1/dataset/:id` (dataset-detail): наличие shop-поля, saved metrics.
6. Временные поля проверяются через существующий `resolveTimeDimension`.
7. Метрики разрешаются через существующий `resolveMetricsForSource` (кросс-датасет отклоняется).
8. Исключение одного магазина не прерывает пакет.

Сервис **не принимает** JobsStore/Runner в конструкторе — архитектурная гарантия отсутствия jobs и записей в БД. Transport троттлится паузами (`pauseMs`, по умолчанию 250 мс) между HTTP-вызовами и между магазинами.

Структура результата на магазин (`BenchmarkShopResult`): независимые статусы `lookupStatus`, `sourceStatus`, `shopFieldStatus`, `timeFieldStatus`, `metricStatus`, `preflightStatus` + `blockingReasons`, `availableMetricProfileIds`, `supportedTimeFields`, `checkedAt`. Неизвестные значения — `null` / `[]`, вымышленных значений нет.

Дополнительно: `buildDryRunReport()` (проверка конфигурации без обращений к транспорту), `writeBenchmarkReport()` (синхронная запись JSON по явному пути оператора).

### 1.3 API endpoint (`src/server/shops/extraction-api.ts`)

`POST /api/multi-shop/benchmarks/preflight` — read-only, использует существующие механизмы Host/Origin-валидации Hono-приложения.

Запрос: `{}` — все магазины реестра; `{ "shops": ["6028"] }` — выборочная проверка (shopNo валидируются regex до обращения к источнику); `{ "dryRun": true }` — проверка конфигурации без запросов к Superset.

Ответ: `200` + `{ status: "ok", data: BenchmarkPreflightReport }`.
Ошибки: `400 INVALID_SHOPS / INVALID_SHOPNO`; `503 SOURCE_UNAVAILABLE` (нет зависимости `benchmarks` или авария сервиса; внутренние детали источника не раскрываются).

Endpoint не создаёт extraction jobs и не изменяет данные. Зависимость `benchmarks` проброшена через `MultiShopApiDeps` / `createMultiShopApi` (в production — defaultTransport, в тестах — мок).

### 1.4 CLI (`tools/benchmark-preflight.ts`)

```
bun tools/benchmark-preflight.ts --all
bun tools/benchmark-preflight.ts --shop 6028
bun tools/benchmark-preflight.ts --all --out output/benchmarks/preflight.json
bun tools/benchmark-preflight.ts --dry-run
```

npm-скрипты: `bun run benchmarks:preflight -- --all`, `bun run benchmarks:test`.

Вывод: количество проверенных/найденных магазинов, доступных источников и метрик, количество ошибок, статусы по каждому магазину и список блокирующих причин. Код возврата: `0` — блокирующих ошибок нет, `3` — есть PREFLIGHT_FAILED/ошибки реестра, `2` — ошибка аргументов.

`--dry-run` не выполняет ни одного обращения к Superset (в т.ч. authenticate).

---

## 2. Результаты автоматических тестов

Файл: `tests/server/ms3-benchmark-preflight.test.ts` (mock-транспорт, без реального Superset).

| # | Сценарий ТЗ | Тест | Результат |
|---|---|---|---|
| 1 | Все четыре магазина найдены | Registry 1 + Service 1 | PASS |
| 2 | Один магазин не найден | Service 2 | PASS |
| 3 | Источник Superset недоступен | Service 3 | PASS |
| 4 | Нет подходящего Source Profile | Service 4 | PASS |
| 5 | Магазин найден, метрика отсутствует | Service 5 | PASS |
| 6 | Временное поле не поддерживается | Service 6 | PASS |
| 7 | Preflight возвращает ошибку | Service 7 | PASS |
| 8 | Ошибка одного не прерывает пакет | Service 8 | PASS |
| 9 | Повторный запуск — корректная структура | Service 9 | PASS |
| 10 | Не создаёт extraction jobs | Service 10 | PASS |
| 11 | Не пишет в постоянное хранилище | Service 11 | PASS |
| 12 | forecastEligible=false не обходится | Service 12 | PASS |
| 13 | Неизвестный dataset без fallback на 3035 | Service 13 + Registry 13 | PASS |
| 14 | CLI --dry-run без запросов к Superset | Transport 14 | PASS |

Итоги прогонов:

- `bun test tests/server/ms3-benchmark-preflight.test.ts`: **21 pass / 0 fail** (46 expect).
- Существующие тесты `src/server/shops` (identity, source-profile, lookup, adapter): **42 pass / 0 fail**.
- Полный `tests/server`: **444 pass / 0 fail** (1929 expect, 24 файла).
- `bunx tsc --noEmit`: **0 ошибок**.

Проверка side effects: сервис не принимает JobsStore/Runner (архитектурно); transport в тестах — только мок; `--dry-run` не создаёт транспорт.

---

## 3. Ограничения существующих реестров

### Source Profile Registry (`source-profile.ts`)

- Подтверждён ровно один профиль: `darkstore-3035` (dataset 3035, `shopno: integer`, timezone ASSUMED).
- `getProfileByDatasetId` для неизвестного dataset возвращает `null` — fallback запрещён и в новом сервисе.
- Для эталонных магазинов, чьи данные лежат в других datasets, текущий реестр даст `SOURCE_PROFILE_UNSUPPORTED`. Это ожидаемый результат preflight, а не баг.

### Metric Profile Registry (`metric-profile.ts`)

- Зарегистрирована одна метрика: `qty_orders_delivered` (dataset 3035), `semanticsStatus = PROVISIONAL`, `forecastEligible = false`.
- `forecastEligible = false` не обходится: в `blockingReasons` фиксируется `FORECAST_NOT_ELIGIBLE`; прогнозирование вне объёма MS3-01.
- Если dataset не отдаёт список saved metrics, метрика получает `METRIC_UNCONFIRMED` (не `METRIC_AVAILABLE`).

### Прочее

- Shop Lookup/Status-поле: lookup подтверждает наличие строк магазина, но не историю и не пригодность к прогнозированию.
- Часовой пояс профиля — `ASSUMED` (Europe/Moscow), семантика даты атрибуции заказа не подтверждена.

---

## 4. Фактические результаты проверки четырёх магазинов

Реальный Superset в рамках задачи **не проверялся** (режим read-only без запуска live-запросов; live-проверка — действие оператора через CLI/API).

| shopNo | benchmarkId | lookupStatus | sourceStatus | preflightStatus | Факт источника |
|---|---|---|---|---|---|
| 6028 | benchmark-6028 | NOT_CHECKED | NOT_CHECKED | NOT_CHECKED | **NOT_CHECKED** |
| 8958 | benchmark-8958 | NOT_CHECKED | NOT_CHECKED | NOT_CHECKED | **NOT_CHECKED** |
| 8471 | benchmark-8471 | NOT_CHECKED | NOT_CHECKED | NOT_CHECKED | **NOT_CHECKED** |
| 9493 | benchmark-9493 | NOT_CHECKED | NOT_CHECKED | NOT_CHECKED | **NOT_CHECKED** |

Mock-результаты тестов не являются фактическими данными источников.

---

## 5. Условия перехода к следующему этапу

1. Выполнить операторский live-запуск `bun tools/benchmark-preflight.ts --all --out output/benchmarks/preflight.json` против реального Superset и зафиксировать фактические статусы.
2. По итогам live-проверки: для магазинов вне dataset 3035 — завести подтверждённые Source Profile; для новых метрик — зарегистрировать Metric Profile (semantics-аудит).
3. Подтвердить семантику `qty_orders_delivered` (правило атрибуции заказа к дате) и таймзону — до перехода `forecastEligible`.
4. Контролируемая выгрузка и прогнозирование — только после закрытия пунктов 1–3; в MS3-01 не выполнялись.
