# MULTI-SHOP-2 / STAGE 1 — SOURCE DISCOVERY: карта метрик

**Дата:** 2026-11-30 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `53bddcd6d6f25808a79c6d912bce58d11ebe6c37`
**Режим:** только чтение. Production-код и данные не изменялись; live-запросы не выполнялись.

Обозначения: **FACT** — подтверждено артефактом/кодом; **CODE** — из чтения кода; **INFERENCE** — предположение; **NOT_VERIFIED**; **OWNER** — решение владельца.

---

## 1. Две несовместимые семьи метрик

| Семья | Назначение | Где определена | Пример | Единица |
|---|---|---|---|---|
| Бизнес-метрики источника | факт для истории/прогноза | Superset dataset 3035 (saved metrics + колонки) | `qty_orders_delivered` | заказы |
| Метрики качества прогноза | оценка модели | `docs/forecasting/contracts/metrics-contract.md` | `MAE`, `RMSE`, `WAPE`, `Bias` | заказы / % |

**FACT.** Это разные контракты: `metrics-contract.md:9-66` определяет MAE/RMSE/WAPE/Bias как функции `prediction_i − actual_i` и не описывает бизнес-метрики источника. Смешивать их нельзя.

---

## 2. Целевая (canonical) метрика 7745 — `qty_orders_delivered`

**FACT — сохранённая метрика dataset 3035.** Источник: `data/snapshots/phase-01-6-2/datasets.detail.json` (dataset `3035`, 165 колонок, **417 сохранённых метрик**, `main_dttm_col = date_supply`).

| Параметр | Значение |
|---|---|
| Техническое имя | `qty_orders_delivered` |
| verbose_name | «Ген.заказы в статусе Успешно завершен» |
| Определение (SQL) | `COUNT(DISTINCT IF(status_name = 'Успешно завершен', COALESCE(id_general, id_order), NULL))` |
| d3format | `,d` |
| Единица | заказы (штуки) |
| Тип | сохранённая метрика dataset (не колонка) |
| Dataset | `3035` `mart_mixed.darkstore_time_click` |
| Срез (slice) | `20624` |
| Гранулярность запроса | `date_supply`, `time_grain_sqla = P1D` |
| Фильтр магазина | `{col:"shopno", op:"IN", val:[<int>]}` |
| Статус семантики | **PROVISIONAL** |

**FACT — провенанс.** Canonical CSV `data/processed/forecasting/7745/canonical_daily_delivered_orders.csv`:
906 строк, `2024-06-01 … 2026-11-23`, `shop_no=7745`, `metric=qty_orders_delivered`, `source_slice_id=20624`, `source_dataset_id=3035`, `quality_status=full`.

**CODE — происхождение.** Срез 20624 зафиксирован решением `src/forecasting/analytics/canonical-dataset/decision.ts:22`; запросы воспроизводятся из `tools/har-out/103_POST__api_v1_chart_data.request.json`; canonical-формат — `src/forecasting/analytics/expansion/reports.ts:213-230`.

**CODE — статус семантики.** `src/forecasting/analytics/semantics/business-definition.ts:58,66,96-98,132-134,150`: гранулярность `date_supply`/`P1D` подтверждена запросом, но «точный бизнес-смысл поля `date_supply` (доставка/сборка) не подтверждён»; правило атрибуции заказа по дате не подтверждено → требуется письменное подтверждение. `docs/forecasting/.../stage-3.3-final-report.md` — определение «частично подтверждено» → PROVISIONAL.

---

## 3. Кандидаты multi-shop-адаптера (колонки dataset 3035)

**CODE.** `src/server/shops/superset-adapter.ts:12` и `src/server/shops/jobs-schema.ts:5`:

```ts
const METRICS = ["qty_collected", "restr_orders", "was_collected", "darkkitchen_ordered"];
```

**FACT** — профиль 9108 (`docs/multi-shop-2/02-shop-profiles.md:37-44`), SUM по фильтру `shopno=9108`:

| Метрика | Тип поля | SUM (9108) | min…max | Интерпретация | Статус семантики |
|---|---|---:|---|---|---|
| `qty_collected` | `Nullable(Int32)` | 11 281 | 1…50 | «собрано»; **не** эквивалент доставленного | NOT_CONFIRMED |
| `restr_orders` | `Nullable(Int32)` | 72 802 | 4…777 | смысл не подтверждён; величина несопоставима | NOT_CONFIRMED |
| `was_collected` | `Nullable(Int32)` | 1 661 | 0…1 | булевоподобный признак | NOT_CONFIRMED |
| `darkkitchen_ordered` | `Nullable(Int32)` | 59 | 0…1 | разреженный признак | NOT_CONFIRMED |

**CODE — хранение.** `shop_observations` (`jobs-schema.ts:48-61`) содержит ровно эти четыре колонки + `ts_ms/ts_iso/rows_total/observation_hash`. Добавление метрики требует миграции таблицы.

**FACT.** Перенос семантики 7745 на эти метрики запрещён (`docs/multi-shop-2/02-shop-profiles.md:44`).

---

## 4. Прочие метрики, встречающиеся в запросах 7745

**FACT** — `tools/har-out/101…105` (slices 20403/20404/20405/20623):

| Метрика | Роль | Ограничение |
|---|---|---|
| `qty_orders_delivered` | знаменатель/база | см. §2 |
| `qty_orders_declined` | аддитивная | смысл не подтверждён |
| `qty_orders_in_work` | аддитивная | смысл не подтверждён |
| `qty_not_in_slot_all` | аддитивная (числитель) | — |
| `sum_without_bonuses`, `sum_with_bonuses` | денежные | **NOT_VERIFIED**: единицы и определение не подтверждены (`reports/forecasting/stage-3.1/data-quality-report.md` фиксирует вопросы по денежным метрикам) |
| `share_orders_delivered` | ratio | зависит от знаменателя |
| `share_delivered_taxi` | ratio | **числитель в daily_metrics отсутствует** — восстановление невозможно (`data-quality-report.md:149-151`) |
| `share_not_in_slot_all` | ratio | числитель есть (`qty_not_in_slot_all`) |
| `share_not_in_slot_under_all` | ratio | **числитель отсутствует** (`data-quality-report.md:147-148`) |
| `share_not_in_slot_above_all` | ratio | **числитель отсутствует** (`data-quality-report.md:144-146`) |

**CODE.** Взвешивание ratio при агрегации — по общему знаменателю `qty_orders_delivered` (`tools/fetch-darkstore-aggregates.ts:23,77`).

---

## 5. Временные поля и гранулярность

**FACT** — `docs/multi-shop-2/02-shop-profiles.md:21` (8 временных полей dataset 3035):

| Поле | Тип | Роль | Подтверждённая дневная гранулярность |
|---|---|---|---|
| **`date_supply`** | `Nullable(DateTime64(6))` | `main_dttm_col`; granularity запросов 7745 | **да** для 7745: canonical 906 дневных строк |
| **`date_order`** | `DateTime64(6)` NOT NULL | время события; используется multi-shop адаптером/CLI | **нет**: `P1D` игнорируется, окно внутрисуточное (`02-shop-profiles.md:25-33`) |
| `date_supply_double` | `Nullable(DateTime64(6))` | — | NOT_VERIFIED |
| `date_collect_start_` | `Nullable(Date)` | — | NOT_VERIFIED |
| `date_collect_start` | `Nullable(DateTime64(6))` | — | NOT_VERIFIED |
| `date_collected` | `Nullable(DateTime64(6))` | — | NOT_VERIFIED |
| `date_delivery_start` | `Nullable(DateTime64(6))` | — | NOT_VERIFIED |
| `order_closed_offline_dttm` | `Nullable(DateTime64(6))` | — | NOT_VERIFIED |

**CODE.** Формат `date_order` — epoch milliseconds (`superset-adapter.ts:72-87`); секунды и младшие единицы отклоняются.

**INFERENCE (важная гипотеза).** Для дневного ряда нового магазина корректным временным полем, вероятно, является `date_supply` (как в контуре 7745), а не `date_order`. Профиль 9108 использовал `date_order` и потому заключил «дневная гранулярность не подтверждена». Гипотеза требует проверки одним bounded-запросом (не в этом этапе).

---

## 6. Правила полноты и качества (CODE)

`src/server/shops/jobs-runner.ts:136-162`:

| Проверка | Критерий |
|---|---|
| counts_match | `stored == normalized` |
| row_balance | `rowsReceived == foreignRecords + invalidOrRejectedRows + observations + droppedDuplicates` |
| hash_set | совпадение множества `observation_hash` (SHA-256 от `runId|shop|ts|rows|metrics`) |
| time_bounds | фактические границы внутри запрошенных |
| timestamps_valid | 0 invalid/missing меток |
| counts_consistent | `uniqueTimestamps == observations.length` |
| pagination_complete | последняя страница: `rows < pageSize` и пустая следующая |
| retries | login/metadata/fetch раздельно |
| Итоговый статус | `NO_DATA` при 0 наблюдений; `SUCCESS` при всех PASS; иначе `PARTIAL` |

**FACT — пример расхождения.** `data/multi-shop-2/manifests/9108.json`: `expectedRowsFromProfile=1624`, `actualRows=1448`, `matchesProfile=false`, причина — фильтр `TEMPORAL_RANGE` 2026-11-27…28 ограничил выборку одним днём (фактическое окно `2026-11-27T00:04:48Z … 23:58:18Z`).

---

## 7. Разрешённая коллизия: «`qty_orders_delivered` отсутствует в датасете 3035»

**FACT.** Профиль 9108 (`docs/multi-shop-2/02-shop-profiles.md:17,44`) и `docs/multi-shop/shop-9108-compatibility.md:39` утверждают: целевая метрика `qty_orders_delivered` в датасете 3035 **отсутствует** → `METRIC_NOT_CONFIRMED`.

**FACT.** При этом dataset 3035 содержит **417 сохранённых метрик**, среди которых `qty_orders_delivered` присутствует с определением `COUNT(DISTINCT IF(status_name = 'Успешно завершен', COALESCE(id_general, id_order), NULL))` (`data/snapshots/phase-01-6-2/datasets.detail.json`).

**INFERENCE (объяснение).** Профиль 9108 проверял **колонки** (165), а `qty_orders_delivered` — **сохранённая метрика**, а не колонка. Отсюда ложный вывод «отсутствует».

**Следствия:**

1. Формулировка `limitations: ["целевая метрика qty_orders_delivered отсутствует"]` в `docs/multi-shop/api-contracts.md:43` **неточна** и подлежит исправлению при Stage 2.
2. Метрика доступна для произвольного магазина через фильтр `shopno IN` — отдельный dataset не нужен.
3. Открытыми остаются **семантика** (PROVISIONAL, атрибуция по дате) и **дневная агрегация** (см. §5), а не наличие метрики.

**OWNER.** Требуется решение: считать ли `qty_orders_delivered` доступной для 9108/8889 и подтвердить её семантику письменно.

---

## 8. Матрица доступности метрик по магазинам

| Магазин | Источник | `qty_orders_delivered` | 4 кандидата адаптера | Дневной ряд | Прогноз |
|---|---|---|---|---|---|
| 7745 | canonical CSV + shadow | **есть** (PROVISIONAL, 906 дней) | есть | READY_WITH_LIMITATIONS | SHADOW_AVAILABLE |
| 9108 | dataset 3035 | **есть как saved metric** (требует подтверждения) | есть (NOT_CONFIRMED) | NOT_VERIFIED (гипотеза: через `date_supply`) | DISABLED |
| 8889 | dataset 3035 | **есть как saved metric** (требует подтверждения) | есть (NOT_CONFIRMED) | NOT_VERIFIED | DISABLED |
| 8145 | dataset 3035 | не исследовано | выгружено (18 страниц, `data/multi-shop-2/runs/2026-11-29T16-28-24-878Z`) | NOT_VERIFIED | DISABLED |
| ≥1000 прочих | dataset 3035 | теоретически есть | есть | NOT_VERIFIED | DISABLED |

---

## 9. Ограничения, неизвестные, решения владельца

**Ограничения:**

1. Семантика `qty_orders_delivered` — PROVISIONAL; письменного подтверждения нет.
2. Дневная гранулярность новых магазинов не подтверждена.
3. Денежные метрики (`sum_*`) и ratio-метрики частично невосстановимы из `daily_metrics`.
4. Поле `date_supply` как бизнес-дата не подтверждено документально.

**Неизвестные:**

- Единицы и определение `sum_with_bonuses`/`sum_without_bonuses`.
- Правило атрибуции заказа к дате для `date_supply`.
- Полнота `date_supply` по магазинам (NULL-дни).

**OWNER:**

- Подтвердить `qty_orders_delivered` как целевую метрику для 9108/8889 (или назвать иную).
- Разрешить проверочный запрос дневной агрегации по `date_supply` для 9108.
- Утвердить перечень метрик, выводимых в UI для неподтверждённых магазинов.
