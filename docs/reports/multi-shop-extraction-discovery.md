# MULTI-SHOP-2 / STAGE 1 — SOURCE DISCOVERY: механизмы извлечения и рекомендуемая архитектура

**Дата:** 2026-11-30 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `53bddcd6d6f25808a79c6d912bce58d11ebe6c37`
**Режим:** только чтение. Production-код не изменялся; live-запросы, SQLLab и extraction jobs не запускались.

Обозначения: **FACT** — артефакт/код; **CODE** — анализ кода; **INFERENCE** — предположение; **NOT_VERIFIED**; **OWNER** — решение владельца.

---

## 1. Обзор существующих механизмов извлечения

| ID | Механизм | Точка входа | Магазин | Время | Пагинация | Артефакты | Готовность |
|---|---|---|---|---|---|---|---|
| M1 | Монолитный CLI 7745 | `tools/fetch-darkstore-aggregates.ts` (2 380 строк) | `--shopno`, по умолчанию 7745 | `--weeks`, `--from/--to` | по срезам 100–105, не по магазинам | `data/extraction/superset/7745/**` | работает для 7745 |
| M2 | Multi-shop CLI (Stage 2) | `tools/fetch-multi-shop-aggregates.ts` (151 строка) | `--shopno/--shops/--all` | `--from/--to` | time-slice + offset | `data/multi-shop-2/**` | пилот пройден (9108/8889/8145) |
| M3 | Серверный адаптер + jobs | `src/server/shops/superset-adapter.ts` + `jobs-runner.ts` | `shopNo` в задании | `from/to` | `row_offset` + `row_limit` | `extraction_jobs`, `shop_observations` | реализован, покрыт тестами |
| M4 | Lookup без задания | `src/server/shops/shop-lookup.ts` | `:shopNo` | — | `row_limit=1` | нет | реализован |
| M5 | Replay HAR 100–105 | `tools/fetch-darkstore-aggregates.ts` | 7745 | 6 срезов | нет | `data/extraction/superset/7745/**` | исторический |
| M6 | Freshness (5979) | slice 20161 | `shopno` | `date_update` | `row_limit=1` | нет | используется M1 |

**FACT.** `data/extraction/superset/` содержит 9 каталогов, все — контур 7745; каталогов других магазинов нет.

---

## 2. Детали механизмов

### M1 — монолитный CLI 7745

- **CODE.** Читает шесть тел HAR (`tools/har-out/100…105`), добавляет `date_supply` в `groupby`, шлёт `POST /api/v1/chart/data`, обрабатывает `202` + polling.
- **CODE.** Маршруты строго ограничены: login, CSRF, chart/data, chart/data GET (`ALLOWED_ROUTES`, строки 68–72).
- **CODE.** Секреты не пишутся на диск; PII редактируется (`tools/redact-pii.ts`).
- **FACT.** Результат — `manifest.json`, `observations_7745.csv`, `aggregate.csv`, `quality.json`, `requests/`, `responses/`.
- **Ограничение:** срезы и метрики зашиты под 7745; перенос на другой магазин — только через фильтр `shopno`, но без гарантии, что все шесть срезов применимы.

### M2 — multi-shop CLI (Stage 2)

- **CODE.** `--shopno/--shops/--all`, `--from/--to`, `--dataset`, `--metrics`, `--timeField`, `--dry-run/--live`, `--retry-failed`, `--resume`.
- **CODE.** Пагинация: time-slice по `timeField` + `row_offset`; проверка `pagination_complete`.
- **FACT.** Артефакты: `data/multi-shop-2/runs/<ISO>/manifest.json`, `raw/`, `normalized/`, `quality/`, `discovery/shops.csv`.
- **FACT.** Пилот: 9108 — 1 448 строк, 1 страница; 8889 — 18 страниц; 8145 — 18 страниц (`data/multi-shop-2/runs/`).
- **Ограничение:** метрики — 4 кандидата-колонки; `qty_orders_delivered` (saved metric) не входит.

### M3 — серверный адаптер + jobs

- **CODE.** `createSupersetAdapter` (`superset-adapter.ts:119-190`): `preflight` → `fetch` → `verify`; `jobs-runner.ts` — очередь, отмена, идемпотентность, статусы `QUEUED/RUNNING/SUCCESS/PARTIAL/FAILED/CANCELLED/NO_DATA`.
- **CODE.** `jobs-schema.ts` — `extraction_jobs`, `shop_observations`, `extraction_events`, `extraction_quality`; hash наблюдения; `NULL ≠ 0`.
- **CODE.** `extraction-api.ts` — маршруты `POST /api/multi-shop/jobs`, `GET /jobs`, `/jobs/:id`, `/events`, `/results`, `/quality`, `/storage`, `POST /cancel`, `POST /preflight`.
- **FACT.** Retry/backoff, concurrency=1, пауза ≥2 c, `foreignRecords`-изоляция.
- **Ограничение:** 4 метрики-колонки; дневная агрегация не реализована; `jobs-runner` не строит canonical CSV.

### M4 — Lookup

- **CODE.** `POST /api/v1/chart/data` с `row_limit:1`; коды `SHOP_FOUND / UNKNOWN_SHOP / SOURCE_UNAVAILABLE`.
- **FACT.** Не создаёт заданий и не запускает extraction (`docs/multi-shop-3/15-...md:17`).

### M5/M6 — HAR replay и freshness

- **FACT.** 100–105 — сохранённые тела; 5979 — freshness, `row_limit=1`.
- **INFERENCE.** Пригодны как эталон запросов, но не как универсальный механизм.

---

## 3. Сравнение по критериям Stage 2

| Критерий | M1 | M2 | M3 |
|---|---|---|---|
| Произвольный магазин | частично | да | да |
| Сохранённая метрика `qty_orders_delivered` | да | нет | нет |
| Дневная агрегация | да (`date_supply`) | нет | нет |
| Пагинация | по срезам | time-slice + offset | offset |
| Идемпотентность/повтор | ограниченная | да | да |
| Отмена | нет | нет | да |
| Артефакты/манифест | да | да | SQLite |
| Retry/backoff | да | да | да |
| Изоляция магазинов | нет | да | да |
| Готовность к UI | через canonical CSV | через canonical builder | через jobs API |

**INFERENCE.** Для Stage 2 оптимальна комбинация: **M3** как серверный контур + **M2** как CLI-инструмент + **M1** как источник методики дневной агрегации по `date_supply`.

---

## 4. Рекомендуемая архитектура Stage 2 (четыре сущности)

**FACT/CODE.** Разделение уже зафиксировано в `docs/multi-shop/architecture.md:8,15-26` и `docs/multi-shop/migration-plan.md`.

1. **Shop Identity** — `shopNo` (строка 3–6 цифр), `normalizeShopNo`, `toSourceShopNo`, `matchesShopNo` (`shop-identity.ts`). Никаких бизнес-свойств.
2. **Source Profile** — dataset, `shopField`, `timeField`, тип поля, адаптер, retry (`source-profile.ts`). Один профиль на dataset/движок.
3. **Metric Profile** — метрика, поле/сохранённое определение, единица, гранулярность, статус семантики, флаг подтверждения. Новый модуль (в репозитории пока нет).
4. **Forecast Profile** — готовность к прогнозу, модель, горизонты, shadow/replay. Новый модуль; отсутствие = `FORECAST_NOT_AVAILABLE`.

**CODE.** Поток: `main.ts → AppShopState → app-bootstrap.ts → renderApp()` → backend `read-models` → `Shop Identity → Source Profile → Metric Profile → Forecast Profile`.

**Рекомендуемые шаги Stage 2:**

1. Ввести `Metric Profile` с явным `semanticsStatus` и `confirmedBy`.
2. Расширить `Source Profile` полем `defaultTimeField` и `dailyGranularityField` (для 3035 — `date_supply`).
3. Добавить в M3 поддержку сохранённых метрик (не только колонок) и дневной агрегации.
4. Реализовать canonical builder по магазину (по образцу `expansion/reports.ts`).
5. Подключить `shopNo` во все 9 read-model маршрутов и в `sources.ts`.
6. Добавить каталог магазинов с capabilities и limitations.

---

## 5. Сценарий подключения нового магазина

1. **Lookup** `GET /api/multi-shop/shops/<shopNo>` → `SHOP_FOUND`.
2. **Preflight** `POST /api/multi-shop/preflight` → `sourceAvailable`, `totalRawRows`, `firstTs/lastTs`.
3. **Проверка метрики:** подтвердить `qty_orders_delivered` как saved metric (или назначить иную).
4. **Проверка дневной агрегации:** bounded-запрос по `date_supply` с `time_grain_sqla=P1D`.
5. **Extraction** (M3) с `shopNo`, `from/to`, `metrics`, `timeField=date_supply`.
6. **Canonical builder** → `data/processed/forecasting/<shop>/canonical_daily_<metric>.csv`.
7. **Quality gate** → статус `HISTORY_READY`.
8. **Forecast Profile** → `FORECAST_READY` или `DISABLED`.
9. **UI** → capabilities и limitations.

**INFERENCE.** Шаги 1–2 уже реализованы; 3–9 — предмет Stage 2.

---

## 6. Архитектурные риски

| Риск | Влияние | Митигация |
|---|---|---|
| Смешение магазинов | неверные данные в UI | `shop_no` NOT NULL, `foreignRecords`, shop-scoped чтение |
| Ложная готовность | прогноз без метрики | `Metric Profile` + `FORECAST_NOT_AVAILABLE` |
| Разная семантика `qty_orders_delivered` | несопоставимость | письменное подтверждение, `PROVISIONAL` |
| Дневная гранулярность через `date_order` | пустой/неверный ряд | `date_supply` + `P1D` |
| Массовая выгрузка ≥1000 магазинов | нагрузка на Superset | rate-limit, concurrency=1, приоритеты |
| `sources.ts` hardcode 7745 | регрессия | shop-scoped пути, обратная совместимость |
| Ratio-метрики без числителя | неверные агрегаты | явный `NOT_AVAILABLE` |
| `date_supply` = NULL | пропуски | `NULL ≠ 0`, календарная проверка |

---

## 7. Неизвестные вопросы и решения владельца

**Ограничения:**

1. M1 не является универсальным: срезы и метрики зашиты под 7745.
2. M2/M3 работают только с 4 метриками-колонками; сохранённые метрики (в т.ч. `qty_orders_delivered`) не поддержаны.
3. Дневная агрегация в M2/M3 отсутствует; canonical builder для не-7745 не реализован.
4. Все 9 read-model маршрутов не принимают `shopNo`; `sources.ts` привязан к 7745.
5. Каталог магазинов и `Metric Profile`/`Forecast Profile` в коде отсутствуют.
6. Полный список магазинов не получен (≥1000).

**Неизвестные:**

- Полный список магазинов и приоритет.
- Целевая метрика для 9108/8889.
- Глубина истории для новых магазинов.
- Поведение `date_supply` при NULL.
- Нужны ли отдельные датасеты для магазинов вне 3035.

**OWNER:**

1. Подтвердить `qty_orders_delivered` для 9108/8889 или назвать иную метрику.
2. Разрешить один bounded-запрос дневной агрегации по `date_supply` для 9108.
3. Утвердить объём Stage 2 (каталог, метрики, canonical builder, UI).
4. Утвердить перечень магазинов для пилота.

---

## 8. Условие остановки

Отчёты подготовлены. Stage 2, Extraction и live-сбор **не начаты**. Коммиты и публикация не выполнялись. Требуется отдельная приёмка владельца.
