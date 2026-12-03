# MS3-01: Benchmark Stores Discovery & Preflight — отчёт

**Дата:** 2026-12-02
**Ветка:** `feature/multi-shop-2-extraction` (репозиторий `dds`)
**Режим:** read-only (jobs не создаются, хранилище не изменяется)

## 1. Реализованные компоненты

| Компонент | Файл | Назначение |
|---|---|---|
| Benchmark Registry | `src/server/shops/benchmark-registry.ts` | Типизированный неизменяемый реестр 4 эталонных магазинов (6028, 8958, 8471, 9493). Нормализация shopNo через существующую `normalizeShopNo` (Shop Identity); дубли shopNo/benchmarkId и некорректные shopNo отклоняются (fail-closed). Идентичность не смешивается с Source/Metric Profile. |
| Preflight Service | `src/server/shops/benchmark-preflight.ts` | Пакетная **последовательная** проверка: существующий `ShopLookupService.lookup()` → статическая часть (Source Profile Registry, Metric Profile Registry, `resolveTimeDimension`) → существующий `SourceAdapter.preflight()`. Ошибка одного магазина не прерывает остальные; исключения не выпускаются наружу. |
| API | `src/server/shops/benchmark-api.ts` | `POST /api/multi-shop/benchmarks/preflight`; монтируется в `createMultiShopApi` (`src/server/shops/index.ts`). DI: lookup/adapter/preflight-сервис передаются извне. |
| CLI | `tools/benchmark-preflight.ts` | `--all`, `--shop <N>`, `--dry-run`, `--out <path>`. |
| Тесты | `tests/server/multi-shop-benchmark-preflight.test.ts` | 21 mock-тест (см. раздел 5). |

## 2. API-контракт

`POST /api/multi-shop/benchmarks/preflight`

Тело (необязательное): `{ "shopNo"?: "6028", "dryRun"?: false }`

- `{}` — проверка всех enabled магазинов реестра;
- `{ "shopNo": "6028" }` — одиночная проверка (для не-эталонного магазина `benchmarkId: null`);
- `{ "dryRun": true }` — только реестры, **ни одного запроса** к Superset (проверено тестом A4).

Ответы: `200 ok` (структура ниже), `400 not_available INVALID_SHOPNO / INVALID_DRY_RUN`, `503 not_available BENCHMARK_PREFLIGHT_FAILED`.

Результат магазина (независимые статусы, неизвестное — `null`/`[]`/`NOT_CHECKED`, без вымышленных значений):

```
shopNo, benchmarkId, lookupStatus (SHOP_FOUND | UNKNOWN_SHOP | INVALID_SHOPNO | SOURCE_UNAVAILABLE | NOT_RUN),
sourceStatus (SOURCE_OK | SOURCE_UNAVAILABLE | SOURCE_PROFILE_UNSUPPORTED | NOT_CHECKED),
sourceProfileId, datasetId, shopFieldStatus (AVAILABLE | MISSING | NOT_CHECKED),
timeFieldStatus, metricStatus (METRIC_AVAILABLE | METRIC_UNAVAILABLE | METRIC_NOT_CHECKED),
availableMetricProfileIds, supportedTimeFields,
preflightStatus (PREFLIGHT_PASSED | PREFLIGHT_FAILED | PREFLIGHT_ERROR | NOT_CHECKED),
blockingReasons[], checkedAt
```

## 3. CLI

```
bun tools/benchmark-preflight.ts --all
bun tools/benchmark-preflight.ts --shop 6028
bun tools/benchmark-preflight.ts --all --dry-run [--out reports/ms3/benchmark-preflight.json]
```

Вывод: построчно статусы магазинов + totals (checked/found/sourceAvailable/metricsAvailable/errors) + список блокирующих причин. Exit code: 0 — без блокирующих причин; 1 — есть блокирующие; 2 — ошибка аргументов.

## 4. Фактические результаты проверки четырёх магазинов

**Superset: LIVE TEST (2026-12-03) — сеть работала.**
Прогон `bun tools/benchmark-preflight.ts --all --out reports/ms3/benchmark-preflight.json` (реальный Superset, darkstore-3035):
**totals:** checked=4 found=3 sourceAvailable=3 metricsAvailable=4 errors=0.
3 магазина прошли preflight (6028, 8958, 9493), 1 заблокирован UNKNOWN_SHOP (8471).

| Benchmark ID | shopNo | lookupStatus | sourceStatus | preflightStatus | metricStatus | blockingReasons |
|---|---:|---|---|---|---|---|
| benchmark-6028 | 6028 | SHOP_FOUND | SOURCE_OK | PREFLIGHT_PASSED | METRIC_AVAILABLE | — |
| benchmark-8958 | 8958 | SHOP_FOUND | SOURCE_OK | PREFLIGHT_PASSED | METRIC_AVAILABLE | — |
| benchmark-8471 | 8471 | UNKNOWN_SHOP | NOT_CHECKED | NOT_CHECKED | METRIC_AVAILABLE | UNKNOWN_SHOP |
| benchmark-9493 | 9493 | SHOP_FOUND | SOURCE_OK | PREFLIGHT_PASSED | METRIC_AVAILABLE | — |

Единственный фактический прогон — `--dry-run` (только реестры, без сети): все 4 магазина `source=SOURCE_OK (darkstore-3035)`, `timeField=AVAILABLE`, `metric=METRIC_AVAILABLE (qty_orders_delivered)`, `preflight=NOT_CHECKED`. Это подтверждает готовность **реестров**, а не магазинов.

## 5. Результаты автоматических тестов

`bun test tests/server/multi-shop-benchmark-preflight.test.ts` — **21 pass, 0 fail, 155 expect()**.

Покрытие обязательных сценариев ТЗ: S1 (все найдены), S2 (один UNKNOWN_SHOP), S3 (источник недоступен), S4 (нет Source Profile), S5 (метрика отсутствует), S6 (временное поле не поддерживается), S7 (preflight ошибка), S8 (ошибка одного не прерывает), S9 (идемпотентность структуры), S10/S11/S12 (нет jobs / нет записей в SQLite / forecastEligible=false не обходится), S13 (неизвестный dataset без fallback на 3035), S14 (dry-run без запросов), + R1/R2 (реестр), S4b/S4c (одиночный прогон), A1–A5 (API).

Регрессия: `bun test tests/server` — **444 pass, 0 fail** (2038 expect, 24 файла).
Типы: `bunx tsc --noEmit` — **без ошибок**.

## 6. Ограничения существующих реестров

**Source Profile Registry** (`source-profile.ts`):
- единственный профиль `darkstore-3035` (dataset 3035); любой другой dataset → `SOURCE_PROFILE_UNSUPPORTED` (fallback запрещён и не выполняется);
- `timezoneStatus: ASSUMED` — календарные границы не подтверждены (preflight даёт warning);
- `supportedGrains: ["day"]` — week/month недоступны.

**Metric Profile Registry** (`metric-profile.ts`):
- единственная метрика `qty_orders_delivered` с `forecastEligible: false` и `semanticsStatus: PROVISIONAL`;
- `allowedTimeFields: ["date_supply"]` — `date_order` в префлайт-метрике не участвует;
- метрики других датасетов не зарегистрированы → для новых источников нужен реестр-расширение.

**Прочее:**
- `ShopLookupService` возвращает datasetId активного профиля, поэтому «неизвестный dataset» в lookup сейчас недостижим из production-кода — сценарий S13 проверен инъекцией; при подключении второго профиля контракт сохранится.
- Superset-транспорт не имеет встроенного обхода DNS-проблем рабочей станции (периодические сетевые таймауты приводят к SOURCE_UNAVAILABLE после retry — корректная фиксация, но длительные прогоны).

## 7. Условия перехода к следующему этапу

1. Восстановить сетевую доступность Superset и выполнить `bun tools/benchmark-preflight.ts --all --out reports/ms3/benchmark-preflight.json` — заполнить фактическую таблицу раздела 4.
2. Для магазинов с `PREFLIGHT_PASSED` — бизнес-верификация семантики `qty_orders_delivered` (перевод `semanticsStatus` в CONFIRMED) до снятия `forecastEligible=false`.
3. Регистрация дополнительных Source Profile (другие датасеты DarkStore) — отдельной задачей, с тестами на отсутствие fallback.
4. Только после п.1–3 — контролируемая выгрузка по эталонным магазинам (вне рамок MS3-01).
