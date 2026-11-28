# MULTI-SHOP-1 / Gate B — аудит текущего состояния

**Режим:** чтение; изменений кода/данных нет · **HEAD:** `6d4e736`

---

## 1. Зависимости от единственного магазина (FACT, по коду)

| Файл:строка | Текущая зависимость | Риск | Предлагаемое изменение |
|---|---|---|---|
| `src/server/sources.ts:21` | `CANONICAL_CSV = data/processed/forecasting/7745/canonical_daily_delivered_orders.csv` | путь зашит в модуль | заменить на `canonicalPath(shopNo)` из каталога |
| `src/server/sources.ts:22` | `SHADOW_DIR = data/shadow/7745` | один каталог shadow | `shadowDir(shopNo)` из каталога |
| `src/server/sources.ts:23` | `SHOP_NO = "7745"` | идентификатор магазина в коде | удалить константу, брать из каталога |
| `src/server/sources.ts:44` | `storePaths(SHADOW_DIR)` | пути shadow фиксированы | `storePaths(shadowDir(shopNo))` |
| `src/server/sources.ts:55` | `readHistory(csvPath = CANONICAL_CSV)` | default-путь одного магазина | обязательный `shopNo`, без default |
| `src/server/sources.ts:93-98` | проверка `shop_no !== SHOP_NO` → `DATA_SOURCE_CORRUPTED` | защита от смешивания привязана к одному магазину | сравнивать с `shopNo` запроса |
| `src/server/sources.ts:133,140,147,220` | читатели snapshots/reconciliations/errors/manifest по `SHADOW_DIR` | чтение чужого магазина при ошибке вызова | явный `shopNo` в каждом вызове |
| `src/web/app-render.ts:51` | `topbar({ shopNo: "7745" })` | UI всегда показывает 7745 | передавать выбранный магазин из контекста |
| `tools/reference/render-shell.ts:37` | `shopNo: "7745"` в эталоне | эталон-артефакт, не runtime | оставить как FIXTURE с пометкой |
| `src/check-darkstore-7745.ts:22` | `DARKSTORE` из окружения (default 7745) | — | использовать как образец параметризации |
| Все 9 маршрутов `src/server/routes.ts` | не принимают магазин | данные одного магазина для всех запросов | добавить `shopNo` + `UNKNOWN_SHOP` |
| идентификатор снапшота (формула из документации) | без `shopNo` | возможное пересечение ID разных магазинов | включить `shopNo`, старые = 7745 |

## 2. Архитектурные предположения о единственном магазине (INFERENCE)

1. `readHistory` и читатели shadow имеют **default-параметры** — код может «случайно» прочитать 7745, если новый вызов забудет передать магазин.
2. API-слой не имеет понятия контекста магазина: `meta.source` описывает файл, но не магазин.
3. Frontend не имеет состояния магазина: ни URL, ни кэша, ни селектора.
4. Каталог магазинов отсутствует полностью — нет места, где хранится «что этот магазин умеет».
5. Проверка `shop_no` существует только для canonical CSV; для shadow JSONL такой проверки нет (NOT_VERIFIED).

## 3. Проверенные подсистемы (FACT)

| Подсистема | Состояние |
|---|---|
| Backend API | `src/server/routes.ts` — 10 GET-маршрутов + catch-all 405 |
| Источники | `src/server/sources.ts` (258 строк): canonical CSV, shadow JSONL, manifest, проверки |
| Read-models | `src/server/services/read-models.ts`, `forecasting-read-models.ts` |
| Config | `src/config.ts`: `SUPERSET_*`, `HTTP_TIMEOUT_SECONDS`, `PAGE_SIZE`, `MAX_PAGES`, `RATE_LIMIT_MS`, `SQLITE_PATH`, `SQL_EXECUTION_ENABLED` |
| Frontend | `src/web/main.ts` (24), `app-render.ts` (200), `routing.ts` (195), `pages/*` (5 модулей + forecast-модули) |
| Тесты | `tests/server` 5 файлов, `tests/web` 12 файлов, `tests/forecasting` |
| Документация | `docs/multi-shop/*` (6 отчётов Gate A), `docs/ui/*`, `docs/final-frontend/*` |
| Хранилище | `data/forecast/forecasting.sqlite` (6,8 МБ), `data/processed/forecasting/7745`, `data/shadow/7745` |

## 4. Что подтверждено о магазинах (FACT из Gate A)

| Магазин | Источник | Данные | Метрика | История | Прогноз |
|---|---|---|---|---|---|
| 7745 | canonical CSV + shadow | подтверждено | `qty_orders_delivered` (PROVISIONAL) | ~906 дневных наблюдений | replay/shadow h1/h3 |
| 9108 | dataset 3035, `shopno Int32` | 1 620 строк, окно ≈24,1 ч | целевая отсутствует | нет дневного ряда | недоступен |
| 8889 | dataset 3035, `shopno Int32` | 1 607 строк, окно ≈26,1 ч | целевая отсутствует | нет дневного ряда | недоступен |

## 5. Границы изменений для Gate C/D (предложение)

**Backend:** `src/server/shops/**` (новое), `src/server/sources.ts`, `src/server/routes.ts`, `src/server/services/**`, тесты `tests/server/**`.
**Frontend:** `src/web/app-render.ts`, `routing.ts`, новые `src/web/shop-context.ts` (или аналог), тесты `tests/web/**`.
**Не изменять:** forecasting core (кроме контракта canonical), `.env`, `data/**` (кроме новых каталогов магазинов на этапе 6), Superset-конфигурацию.

## 6. NOT_VERIFIED

- ~~состав таблиц SQLite~~ — **снято**: инвентаризация read-only показала 13 таблиц, см. `data-isolation.md`;
- точная строка вычисления формулы snapshot ID: функция `snapshotId` экспортируется из `src/forecasting/shadow/index.ts`, но её тело в этом проходе не читалось;
- наличие проверки `shop_no` для shadow JSONL;
- поведение reference-эталонов при появлении магазинов (эталоны — FIXTURE, вне runtime).
