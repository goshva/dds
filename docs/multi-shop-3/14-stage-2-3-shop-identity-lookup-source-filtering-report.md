# MULTI-SHOP-3 / STAGE 2.3 — CHECKPOINT 0: discovery-отчёт

**Дата:** 2026-11-30 · **Branch:** `feature/multi-shop-2-extraction` · **HEAD:** `9eda7a912dbd83e2e76983b93da78e13bbfdc6c1`
**Рабочее дерево:** staged 0 · unstaged 2 (`tests/server/multi-shop-finalization.test.ts` — ITERATION 1.10; `docs/multi-shop-3/13-…-iteration-1-10-report.md`) · untracked 0
**Статус:** реализация **не начата**; внесён только этот discovery-документ.

---

## 1. Подтверждённые параметры источника (FACT, из кода и ранее подтверждённых артефактов)

| Параметр | Значение | Источник подтверждения |
|---|---|---|
| `shopField` | **`shopno`** | `src/server/shops/superset-adapter.ts:10` (`const SHOP_FIELD = "shopno"`); фильтр `periodFilters()` строка 59 |
| `timeField` | **`date_order`** | `superset-adapter.ts:9` (`const TIME_FIELD = "date_order"`) |
| типы полей (live-факт) | `shopno: Nullable(Int32)`, `date_order: Nullable(DateTime64(6))` — ранее `date_order` не-nullable в прочитанной выборке | Gate A.2/A.3 (Superset REST, документы `docs/multi-shop/shop-9108-api-discovery.md`, `shop-9108-compatibility.md`); в этом проходе live-запросы **не выполнялись** |
| фактический формат значения в ответах | epoch milliseconds (число), напр. `1795133011853` | сохранённый raw-артефакт прогона 8145 (`data/multi-shop-2/runs/…/raw/8145/page-0001.json`) |
| метрики | `qty_collected`, `restr_orders`, `was_collected`, `darkkitchen_ordered` | `superset-adapter.ts:11` |
| фильтр магазина (текущий) | `{ col: "shopno", op: "IN", val: [input.shopNo] }` — **строковое** значение | `superset-adapter.ts:59`; в Gate A.2 тот же вид фильтра (`val: ["9108"]`) вернул HTTP 200 на Int32-колонке |

## 2. Точки интеграции (FACT)

| Точка | Файл:строка | Текущее поведение |
|---|---|---|
| Формирование Chart Data API request | `superset-adapter.ts:97` (preflight), `:126` (fetch) | `filters: periodFilters(input)`, `metrics`, `groupby: [SHOP_FIELD, TIME_FIELD]`, `orderby`, `row_limit`, `row_offset` |
| Row-level проверка принадлежности | `superset-adapter.ts:132` | `String(row[SHOP_FIELD] ?? "") !== input.shopNo && row[SHOP_FIELD] !== Number(input.shopNo)` → **дублирующее сравнение**, подлежит замене на `matchesShopNo()` |
| Преобразование строк в `NormalizedObservation` | `superset-adapter.ts:133-145` | `parseTimestamp` → метрики → дедупликация через `normalizeObservation()` |
| Защита MIXED_DATA | `jobs-runner.ts:126` | `if (fetched.foreignRecords > 0) { finalize("FAILED", "MIXED_DATA"); return; }` — **уже есть**, ослаблять нельзя |
| Валидация shopNo в API | `extraction-api.ts:14,30` | `SHOP_RE = /^\d{3,6}$/`, код `INVALID_SHOPNO` |
| Существующие маршруты | `extraction-api.ts:47…112` | `POST /preflight`, `POST /jobs`, `GET /jobs`, `GET /jobs/:id`, `/events`, `/results`, `/quality`, `/storage`, `POST /jobs/:id/cancel` — **lookup отсутствует** |
| Retry-контекст | `retry-context.ts` (35), `jobs-runner-finalize.ts` (56) | не трогать |

## 3. Бюджет строк (ограничение 200)

`jobs-store.ts` 186 · `jobs-runner.ts` 173 · `superset-adapter.ts` 157 · `extraction-api.ts` 121 · `superset-http.ts` 93 · `jobs-schema.ts` 82 · `jobs-finalize.ts` 61 · `jobs-runner-finalize.ts` 56 · `retry-context.ts` 35 · `index.ts` 32.

Запас: `superset-adapter.ts` — 43 строки, `extraction-api.ts` — 79 строк. Поэтому lookup-логику и профиль выносим в **новые** модули, а в существующие файлы вносим минимальные правки.

## 4. План изменений (PATCH A–G, по одному шагу с проверкой)

| PATCH | Файл | Содержание | Оценка строк |
|---|---|---|---|
| A | `src/server/shops/shop-identity.ts` (**новый**) | `ShopNo` (branded string), `normalizeShopNo`, `matchesShopNo(actual, expected, fieldType)`, `toSourceShopNo(shopNo, fieldType)`; запрет неоднозначного `"08145" → 8145` | ~65 |
| A | `tests/server/shop-identity.test.ts` (**новый**) | матрица из §4.4 ТЗ (trim, ведущие нули, дробные, `NaN`, `Infinity`, string/integer сравнение, отказ преобразования) | ~110 |
| B | `src/server/shops/source-profile.ts` (**новый**) | `SourceProfile { id, datasetId, shopField, timeField, shopFieldType }`, registry (профиль `darkstore-3035`), `getProfileByDatasetId`, `activeProfile()` | ~55 |
| C | `src/server/shops/superset-adapter.ts` (правка) | использовать поля профиля вместо локальных констант; заменить строку 132 на `matchesShopNo(...)`; при `toSourceShopNo() === null` — отказ до отправки запроса | +10/−6 |
| D | `src/server/shops/shop-lookup.ts` (**новый**) + одна строка монтирования | `lookupShop(shopNo, profile)` — read-only `COUNT`-проба через тот же транспорт, без job/событий/fetch-пагинации; маршрут `GET /api/multi-shop/shops/:shopNo` c кодами 400/404/503/200 | ~90 |
| E | `tests/server/shop-lookup.test.ts` (**новый**) | матрица §8 ТЗ: 400/404/503/200, zero side effects (jobs/events/quality/observations не меняются), проверка фактического payload фильтра | ~150 |
| F | `tests/server/shop-isolation.test.ts` (**новый**) | F1 свой магазин → `foreignRecords = 0`, SUCCESS; F2 подмешан чужой → `MIXED_DATA`/FAILED, чужая строка не сохранена; F3 два задания 8145/9108 через один runner — результаты не смешиваются; F4 `"08145" ≠ "8145"` | ~170 |
| G | — | сквозная проверка пути `HTTP → normalize → profile → toSourceShopNo → filter → row guard → observation → SQLite/runId` | тесты E/F |

## 5. Требуются решения владельца (NEEDS OWNER DECISION)

1. **Тип фильтра для Int32-колонки.** Профиль по типу источника — `integer`; тогда `toSourceShopNo("8145", "integer") = 8145` и payload станет `val: [8145]` (число). Ранее live подтверждён **строковый** вариант `val: ["9108"]` (HTTP 200). Числовой вариант live не проверялся, а live-запросы в этом этапе запрещены.
   Варианты: **(a)** `shopFieldType: "integer"` + числовой фильтр (нужна одна live-проверка позже, вне Stage 2.3); **(b)** оставить строковый фильтр, зафиксировав `shopFieldType: "string"` — но это расходится с подтверждённым `Nullable(Int32)`. Прошу выбрать; по умолчанию буду реализовывать **(a)**, тесты — на mock transport.
2. **Источник истины для lookup.** Независимого локального реестра магазинов в проекте нет. Lookup придётся строить на read-only `COUNT`-пробе Chart Data API (mock в тестах). Подтвердите, что это допустимо как «ограниченная проверка существования» (полного fetch, пагинации и записи observations не будет).
3. **Семантика 404 vs 503** при недоступном источнике: 503 `SOURCE_UNAVAILABLE` без утверждения, что магазина нет (как в §7.3 ТЗ) — подтверждаю по умолчанию.

## 6. Безопасность (на момент CHECKPOINT 0)

Live Superset requests — **0**; extraction jobs — 0; SQLLab — 0; `.env` не изменялся; `data/**` — 0 изменений; `tools/fetch-darkstore-aggregates.ts` не изменялся; новых зависимостей нет; commit/push/merge/rebase/reset — 0; frontend не затрагивался.

## 7. Статус

```
MULTI-SHOP-3 / STAGE 2.3 = IMPLEMENTED: NO (только CHECKPOINT 0)
SHOP IDENTITY = NOT STARTED · LOOKUP API = NOT STARTED · SOURCE FILTERING = NOT STARTED · DATA ISOLATION = NOT STARTED
FRONTEND SHOP ID = NO-GO
OWNER ACCEPTANCE = PENDING
```

---

# ITERATION 3.3 / 3.4 — Adapter mock-тесты и финализация отчёта

**Дата:** 2026-11-30 · **Branch:** `feature/multi-shop-2-extraction` · **Production-коммит (последний проверенный):** `7e4522e5ba30092d947be22bc970ecb14954f4b6`
**ВАЖНО:** все результаты ниже — **прогоны агента в рабочем дереве**, а не повторный независимый запуск.

## 1. Новый тестовый файл

`tests/server/superset-adapter.test.ts` — **121 строка** (незакоммичен). Использует реальные `createSupersetAdapter()` и `prepareSourceInput()` с mock `HttpTransport`, который фиксирует вызовы `authenticate` / `get` / `post` и тела запросов. Live Superset не использовался.

| ID | Проверка | Результат |
|---|---|---|
| A | preflight: фильтр `{ col: "shopno", op: "IN", val: [8145] }`, `typeof val[0] === "number"`, `col` = `profile.shopField`, `authenticate` — первым вызовом | pass |
| B | fetch: `groupby = ["shopno","date_order"]`, `orderby = [["date_order", true]]`, числовой фильтр, timestamp прочитан по `profile.timeField` (`tsMs === 1795133011853`), `foreignRecords = 0` | pass |
| C | row-level: строки `8145`, `9108`, `null`, `"abc"` → **`foreignRecords = 3`**, в `observations` только своя строка | pass |
| C2 | integer-профиль: `"8145"` принят (1 observation), `"08145"` отклонён (`foreignRecords = 1`) — ведущие нули не теряются | pass |
| D | до HTTP: `dataset 9999 → SOURCE_PROFILE_NOT_FOUND`; `"12"`/`"abc" → INVALID_SHOPNO`; `"08145" → INVALID_SHOPNO_FOR_PROFILE`; **transport calls = 0** | pass |
| D2 | `prepareSourceInput(" 8145 ")` → канон `"8145"`, `sourceShopNo === 8145` (number), профиль `darkstore-3035` | pass |

## 2. Результаты проверок (прогон агента)

| Проверка | Exit | Результат |
|---|---:|---|
| `bunx tsc --noEmit` | 0 | 0 ошибок |
| `bun test tests/server/superset-adapter.test.ts` | 0 | **6 pass / 0 fail** |
| Общая регрессия (7 наборов: shop-identity, source-profile, superset-adapter, jobs-hardening, multi-shop-finalization, multi-shop-jobs, jobs-verification) | 0 | **65 pass / 0 fail** |
| `git diff --check` | 0 | чисто |

## 3. Что переведено на Source Profile (PATCH C, C-1/C-2)

- локальные константы `SHOP_FIELD` / `TIME_FIELD` **удалены** (остатков — 0);
- `groupby` / `orderby` / чтение timestamp и shopNo — только через `source.profile.*`;
- row-guard: `matchesShopNo(row[source.profile.shopField], source.shopNo, source.profile.shopFieldType)`; старого сравнения `String(row[...]) !== … && row[...] !== Number(…)` в файле нет;
- `METRICS` остаётся отдельной константой (в профиль не переносилась);
- `PreparedSourceInput` + `SourceInputError` (`SOURCE_PROFILE_NOT_FOUND` / `INVALID_SHOPNO` / `INVALID_SHOPNO_FOR_PROFILE`) — ошибки подготовки возникают **до** `authenticate`/HTTP;
- размер `superset-adapter.ts` — **190 строк** (≤200).

## 4. Ограничения (не скрывать)

1. **Numeric filter `val: [8145]` для Int32-колонки подтверждён только mock-тестами**; live-запрос не выполнялся. Ранее live подтверждался строковый вариант (`val: ["9108"]` → HTTP 200), поэтому числовой вариант требует одной live-проверки по отдельному разрешению владельца.
2. Live Superset в ITERATION 3.3/3.4 — **0 запросов**; extraction jobs — 0; SQLLab — 0.
3. Runner MIXED_DATA guard **сохранён** (`jobs-runner.ts:126`, файл не изменялся).
4. Запрещённые к изменению файлы (`shop-identity.ts`, `source-profile.ts`, `jobs-runner.ts`, `jobs-store.ts`, `extraction-api.ts`, `superset-http.ts`, `.env`, `data/**`, legacy extractor) — **не изменялись**.
5. `autocommit.sh` не запускался; commit/push/merge/rebase/reset/checkout не выполнялись.

## 5. Статус

```
PATCH A / SHOP IDENTITY     = DONE
PATCH B / SOURCE PROFILE    = DONE
PATCH C-1 / C-2             = IMPLEMENTED
PATCH C-3                   = TESTED (6/6, по результатам агента)
PATCH C                     = READY FOR OWNER ACCEPTANCE / NOT ACCEPTED
PATCH D / LOOKUP API        = NOT STARTED
STAGE 2.3                   = IMPLEMENTATION IN PROGRESS / NOT ACCEPTED
FRONTEND SHOP ID            = NO-GO
```
---

# OWNER DECISION — PATCH C (обновление статуса)

**Дата:** 2026-11-30

```
PATCH C = ACCEPTED WITH LIMITATION
INT32 NUMERIC FILTER LIVE VALIDATION = PENDING
```

1. Реализация использует **числовое** значение фильтра для integer-профиля (`val: [8145]`).
2. Mock-тест подтверждает формирование фильтра `{ col: "shopno", op: "IN", val: [8145] }` и тип `number`.
3. Реальный запрос к Superset с числовым фильтром **не выполнялся**.
4. Mock-тест **не является** доказательством live-совместимости.
5. Live-проверка — отдельная задача с отдельным разрешением владельца.