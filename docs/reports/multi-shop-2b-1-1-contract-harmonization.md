# MULTI-SHOP-2B.1.1 — CONTRACT HARMONIZATION

**Дата:** 2026-11-30 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `1c1fdf79a882b971594d5894128b8a9ddcc3a5a7`
**Режим:** документальный. Production-код, API, БД, данные, `.env` не изменялись; live-запросы и Extraction не выполнялись.

---

## 1. Подтверждение решений D-1…D-8

| ID | Решение | Статус | Где зафиксировано |
|---|---|---|---|
| D-1 | `qty_orders_delivered = PROVISIONAL`; прогноз запрещён | утверждено | contracts §3, architecture §5, open-decisions D-1 |
| D-2 | `date_supply` для дневного пилота dataset 3035; `date_order` — отдельное измерение | утверждено | contracts §2,§7; architecture §5 |
| D-3 | таймзона не утверждать; `Europe/Moscow` = ASSUMED | утверждено | contracts §2,§7; architecture §5 |
| D-4 | глубина истории отложена; `minHistoryDays` не задан | утверждено | contracts §4; open-decisions O-2 |
| D-5 | `NULL ≠ 0`; пропуски отдельно; без интерполяции | утверждено | contracts §8; architecture §9 |
| D-6 | только `qty_orders_delivered` в 2B.2 | утверждено | contracts §3; plan §2.1 |
| D-7 | пилот 7745 → 9108 → 8889 | утверждено | architecture §1; plan §2.1,§4.1 |
| D-8 | прогноз только при `CONFIRMED`; `PROVISIONAL` → `FORECAST_DISABLED` | утверждено | contracts §4,§11; architecture §5 |

Все пять документов Stage 2B.1 приведены к этим решениям; повторное согласование не требуется.

---

## 2. Устранённые противоречия

| # | Противоречие в Stage 2B.1 | Решение |
|---|---|---|
| C-1 | Статусы смешивали `NOT_VERIFIED`, `NOT_CONFIRMED`, `NOT_AVAILABLE`, `UNKNOWN`, `NOT_CONFIGURED`, `PARTIAL`, `READY`, `FAILED`, `DATA_ERROR` | один набор enum на ось (§3) |
| C-2 | `canonicalEligible` смешивал техническое хранение и бизнес-подтверждение | заменён на `canonicalPersistenceAllowed` + `forecastEligible` |
| C-3 | `date_supply` назван `business_date` | роль/гранулярность/семантика/таймзона разведены (§5) |
| C-4 | Canonical Builder мог повторно суммировать дневную Saved Metric | `canonicalOperation = NONE`; повторный SUM запрещён (§6) |
| C-5 | Архитектура обещала не менять `/api/v1/*`, но план добавлял туда `shopNo` | legacy `/api/v1/*` не меняется; новый namespace (§7) |
| C-6 | `/api/health` назывался девятым Read Model маршрутом | health — инфраструктурный, отделён |
| C-7 | Job не фиксировал профили и версии | immutable snapshot (§8) |
| C-8 | `minHistoryDays` фигурировал как факт | значение не утверждено (D-4) |
| C-9 | Число legacy-маршрутов: 8 в задании vs 9 в коде | зафиксировано расхождение (O-9); используется фактический перечень |
| C-10 | Семантика `date_supply` считалась подтверждённой | `DAILY_GRAIN_VERIFIED`, не `SEMANTICS_CONFIRMED` |
| C-11 | Реестр метрик описывался как универсальный (417 метрик) | только `qty_orders_delivered` (D-6) |
| C-12 | Fallback на 7745 при неизвестном магазине допускался планом | fallback запрещён; `UNKNOWN_SHOP` |

---

## 3. Итоговые enum и переходы

```ts
type SourceAvailability = "UNKNOWN" | "AVAILABLE" | "UNAVAILABLE" | "NOT_CONFIGURED";
type MetricSemanticsStatus = "NOT_ASSESSED" | "PROVISIONAL" | "CONFIRMED" | "NOT_AVAILABLE";
type DataReadiness = "NOT_COLLECTED" | "COLLECTING" | "PARTIAL_HISTORY" | "HISTORY_READY" | "DATA_ERROR";
type ForecastReadiness = "FORECAST_DISABLED" | "FORECAST_NOT_READY" | "FORECAST_READY" | "FORECAST_ERROR";
type TimeFieldStatus = "NOT_ASSESSED" | "TECHNICALLY_SUPPORTED" | "DAILY_GRAIN_VERIFIED" | "SEMANTICS_CONFIRMED";
type TimezoneStatus = "NOT_CONFIRMED" | "ASSUMED" | "CONFIRMED";
type CanonicalOperation = "NONE" | "SUM" | "WEIGHTED_MEAN";
type JobStatus = "QUEUED" | "PREFLIGHT" | "RUNNING" | "NORMALIZING" | "SAVING" | "VERIFYING"
  | "SUCCESS" | "PARTIAL" | "NO_DATA" | "FAILED" | "CANCELLED" | "INTERRUPTED";
```

### 3.1 Переходы

| Ось | Допустимые переходы | Недопустимые |
|---|---|---|
| SourceAvailability | `UNKNOWN→AVAILABLE/UNAVAILABLE/NOT_CONFIGURED`; `UNAVAILABLE→AVAILABLE` | вывод `AVAILABLE` без preflight |
| MetricSemanticsStatus | `NOT_ASSESSED→PROVISIONAL`; `PROVISIONAL→CONFIRMED` (решение владельца); `*→NOT_AVAILABLE` | `PROVISIONAL→CONFIRMED` по HTTP-успеху |
| DataReadiness | `NOT_COLLECTED→COLLECTING→PARTIAL_HISTORY→HISTORY_READY`; `*→DATA_ERROR` | `HISTORY_READY` без Quality Gate |
| ForecastReadiness | `FORECAST_DISABLED→FORECAST_NOT_READY→FORECAST_READY`; `*→FORECAST_ERROR` | `FORECAST_READY` при `semanticsStatus≠CONFIRMED` |
| TimeFieldStatus | `NOT_ASSESSED→TECHNICALLY_SUPPORTED→DAILY_GRAIN_VERIFIED→SEMANTICS_CONFIRMED` | `SEMANTICS_CONFIRMED` без решения владельца |
| TimezoneStatus | `NOT_CONFIRMED→ASSUMED→CONFIRMED` | использование `ASSUMED` для сдвига границ |

### 3.2 Маппинг JobStatus → DataReadiness

| JobStatus | DataReadiness |
|---|---|
| `QUEUED`, `PREFLIGHT`, `RUNNING`, `NORMALIZING`, `SAVING`, `VERIFYING` | `COLLECTING` |
| `SUCCESS` (полный календарь) | `HISTORY_READY` |
| `SUCCESS`/`PARTIAL` (неполный календарь) | `PARTIAL_HISTORY` |
| `NO_DATA` | `NOT_COLLECTED` |
| `FAILED`, `INTERRUPTED` | `DATA_ERROR` |
| `CANCELLED` | предыдущее значение (не терминальная готовность) |

JobStatus не меняется; маппинг выполняется на уровне capabilities.

---

## 4. Согласованный контракт Metric Profile

```ts
interface MetricProfile {
  metricProfileId: "qty_orders_delivered";
  datasetId: 3035;
  metricName: "qty_orders_delivered";
  kind: "superset_saved_metric";
  unit: "orders";
  semanticsStatus: "PROVISIONAL";
  semanticsNote: string;                 // SQL + "атрибуция не подтверждена"
  allowedTimeFields: ["date_supply"];
  allowedGrains: ["day"];
  sourceAggregation: "COUNT_DISTINCT";   // выполняет Superset
  resultGrain: "day";
  canonicalOperation: "NONE";            // нет повторного суммирования
  analysisAggregationAllowed: "SUM_ACROSS_DISJOINT_DAYS" | "NONE";
  canonicalPersistenceAllowed: true;
  forecastEligible: false;               // PROVISIONAL
  version: "v1";
}
```

**Инварианты:** `forecastEligible=true` ⇒ `semanticsStatus=CONFIRMED`; `canonicalOperation=NONE` для дневной saved metric; numeric ID не обязателен.

---

## 5. Согласованный контракт Time Dimension

```ts
interface TimeDimension {
  field: "date_supply";
  role: "grouping_field";
  grain: "day";
  timezone: "Europe/Moscow";
  timezoneStatus: "ASSUMED";
  fieldStatus: "DAILY_GRAIN_VERIFIED";
  nullPolicy: "reject" | "quarantine";
  supported: true;
}
```

**Разведение:** техническая поддержка (`TECHNICALLY_SUPPORTED`), дневная пригодность (`DAILY_GRAIN_VERIFIED`), бизнес-семантика (`SEMANTICS_CONFIRMED`), таймзона (`TimezoneStatus`) — независимые характеристики. `date_supply` не объявляется `business_date`; `date_order` остаётся `TECHNICALLY_SUPPORTED`.

---

## 6. Правило агрегации Saved Metric (критично)

Saved Metric `qty_orders_delivered`:

```sql
COUNT(DISTINCT IF(status_name = 'Успешно завершен', COALESCE(id_general, id_order), NULL))
```

При `date_supply/P1D` Superset возвращает **дневное** значение.

| Слой | Операция |
|---|---|
| Superset (source) | `COUNT(DISTINCT ...)` — уже выполнена |
| Result grain | `day` |
| Canonical Builder | **`NONE`** — значение сохраняется как получено |
| Повторное суммирование дневных значений | **запрещено** |
| Дубли одной даты | ошибка/quality case, не суммирование |
| Анализ по нескольким дням | `SUM_ACROSS_DISJOINT_DAYS`, требует подтверждения (O-4) |

---

## 7. Правила NULL и calendar gaps

| Случай | Политика | Поле отчёта |
|---|---|---|
| NULL в значении | сохраняется как `null` | `nullValues` |
| NULL во времени | rejected/quarantine, не дата | `rejectedRows` + счётчик |
| Отсутствие календарной даты | отсутствующая строка | `calendarGaps` |
| Дублирующая дата | ошибка/quality case | `duplicateDates` |
| Отсутствующая страница | `paginationComplete=false` | `paginationComplete` |

Интерполяция и фиктивные наблюдения запрещены; отсутствие записи ≠ ноль.

---

## 8. Legacy API и новый Read Model namespace

| Контур | Маршруты | Изменение в 2B |
|---|---|---|
| Legacy | `/api/v1/*` — **9** аналитических GET-маршрутов | **не меняется** |
| Инфраструктура | `/api/health` | не Read Model; не меняется |
| Lookup | `/api/multi-shop/shops/:shopNo` | без изменений |
| Extraction | `/api/multi-shop/preflight`, `/api/multi-shop/jobs*` | аддитивное расширение |
| Новый Read Model | `/api/multi-shop/shops/:shopNo/read-model/*` | **новый** |

**Расхождение C-9/O-9:** задание называет 8 аналитических маршрутов, фактический код — 9 (`routes.ts:14-119`). Расхождение не блокирующее: legacy не меняется в любом случае; в документах используется фактический перечень, `/api/health` отделён.

**Запрещено:** fallback на 7745; добавление `shopNo` в legacy; изменение legacy-источников.

---

## 9. Snapshot и versioning Job

```ts
interface JobConfigSnapshot {
  sourceProfileId: string;
  sourceProfileVersion: string;
  metricProfileIds: string[];
  metricProfileVersions: Record<string, string>;
  datasetId: number;
  shopNo: ShopNo;
  timeField: string;
  timeGrain: TimeGrain;
  timezone: string;
  timezoneStatus: TimezoneStatus;
  from: string;
  to: string;
  queryParams: { rowLimit: number; pageSize: number };
  configVersion: string;
  idempotencyKey: string;
}
```

**Инварианты:** snapshot неизменяем; изменение реестра не меняет смысл существующего Job; секреты не хранятся.

**Идемпотентность:**

| Ситуация | Поведение |
|---|---|
| Тот же ключ, `SUCCESS/PARTIAL/NO_DATA` | вернуть существующий результат |
| Тот же ключ, `FAILED/CANCELLED/INTERRUPTED` | явный повторный запуск, `retryOfJobId` |
| Новый намеренный запуск | новый ключ и/или `configVersion` |
| Тот же ключ, активный job | `JOB_ALREADY_ACTIVE` (409) |

---

## 10. Cross-document consistency (обязательные точки)

| Область | Единый результат | Статус |
|---|---|---|
| Профили | четыре независимых слоя | ✅ |
| Статусы | один набор enum | ✅ |
| Семантика | `qty_orders_delivered = PROVISIONAL` | ✅ |
| Метрики | только `qty_orders_delivered` | ✅ |
| Время | `date_supply` для дневного пилота 3035 | ✅ |
| Timezone | не подтверждена | ✅ |
| Глубина истории | отложена | ✅ |
| NULL | не заменять нулём | ✅ |
| Calendar gaps | фиксировать отдельно | ✅ |
| Canonical aggregation | нет повторного суммирования | ✅ |
| Forecast | запрещён при `PROVISIONAL` | ✅ |
| Магазины | 7745 → 9108 → 8889 | ✅ |
| Legacy API | `/api/v1/*` без изменения | ✅ |
| Health | отдельный endpoint | ✅ |
| Jobs | immutable snapshot | ✅ |
| Versioning | версии профилей в Job | ✅ |

---

## 11. Таблица изменений пяти документов

| Документ | Основные изменения |
|---|---|
| `multi-shop-2b-1-current-m3-audit.md` | HEAD → `1c1fdf79`; статусы приведены к единому набору; legacy API разделён (9 аналитических + health); зафиксировано расхождение 8/9; матрица переиспользования обновлена |
| `multi-shop-2b-1-architecture.md` | enum-набор гармонизирован; добавлены TimeFieldStatus/TimezoneStatus; API-границы (legacy vs новый namespace); canonical operation = NONE; NULL-политика D-5; пилот D-7 |
| `multi-shop-2b-1-contracts.md` | Source Profile (`dailyTimeField`, `timeFieldStatus`, `timezoneStatus`, `version`); Metric Profile (source aggregation, result grain, `canonicalOperation=NONE`, `canonicalPersistenceAllowed`, `forecastEligible`); Time Dimension без `business_date`; Job snapshot + идемпотентность; Read Model namespace |
| `multi-shop-2b-1-implementation-plan.md` | scope 2B.2/2B.3/2B.4 по §8 задания; запрет повторного SUM (тест 2B.3-T11); snapshot/versioning; legacy не меняется; пилот 7745→9108→8889 |
| `multi-shop-2b-1-open-decisions.md` | D-1…D-8 как утверждённые; O-1…O-9 как открытые; обновлённая матрица блокировок |

---

## 12. Документы, требующие отдельного обновления в последующих этапах

Не изменялись в Stage 2B.1.1; содержат утверждения, расходящиеся с гармонизированными контрактами:

| Документ | Расхождение | Когда обновлять |
|---|---|---|
| `docs/multi-shop/api-contracts.md` | утверждает, что `qty_orders_delivered` отсутствует у 9108; предлагает `shopNo` в `/api/v1/*` | Stage 2B.4 |
| `docs/multi-shop/architecture.md` | предлагает добавить `shopNo` в 9 legacy-маршрутов; решения 6–8 | Stage 2B.4 |
| `docs/multi-shop/migration-plan.md` | Этап 2 добавляет `shopNo` в `/api/v1/*`; Этап 4 — frontend | Stage 2B.4 |
| `docs/multi-shop/data-isolation.md` | каталог canonical/shadow без учёта нового namespace | Stage 2B.3/2B.4 |
| `docs/multi-shop-2/02-shop-profiles.md` | «`qty_orders_delivered` отсутствует» (проверялись только колонки) | Stage 2B.2 |
| `docs/multi-shop/shop-9108-compatibility.md` | `METRIC_NOT_CONFIRMED` без учёта saved metric | Stage 2B.2 |
| `docs/multi-shop/shop-8889-discovery.md` | аналогично 9108 | Stage 2B.4 |
| `docs/reports/multi-shop-metric-mapping.md` | статусы `NOT_CONFIRMED` для кандидатов | Stage 2B.2 |
| `docs/reports/multi-shop-9108-bounded-preflight.md` | `Europe/Moscow` упомянута как настройка контура (совместимо, но требует пометки ASSUMED) | Stage 2B.3 |
| `docs/ui/source-to-ui-mapping.md` | semantics `PROVISIONAL` без новых осей | Frontend этап |

---

## 13. Оставшиеся открытые вопросы и блокировки

| Вопрос | 2B.2 | 2B.3 | 2B.4 |
|---|---|---|---|
| O-1 таймзона | нет | да | да |
| O-2 глубина истории / `minHistoryDays` | нет | нет | да |
| O-3 бизнес-смысл `date_supply` | нет | да | да |
| O-4 агрегация по нескольким дням | нет | да | да |
| O-5 формат canonical | нет | да | нет |
| O-6 numeric saved metric ID | нет | нет | нет |
| O-7 quarantine NULL-времени | нет | да | нет |
| O-8 критерии 8889 | нет | нет | да |
| O-9 расхождение 8/9 маршрутов | нет | нет | нет |

**Stage 2B.2 не блокирован.** Stage 2B.3 требует O-3, O-4, O-5, O-7. Stage 2B.4 требует O-1, O-2, O-8.

**BLOCKED_BY_OWNER:** отсутствуют. Все выявленные противоречия разрешены на основании утверждённых D-1…D-8; оставшиеся вопросы (O-1…O-9) сформулированы как отложенные проверки и не блокируют старт 2B.2.

---

## 14. Готовность к Stage 2B.2

**Готово:** единый набор enum; контракт Metric Profile; контракт Time Dimension; правило `canonicalOperation=NONE`; правила NULL/пропусков; immutable snapshot Job; границы legacy API и нового namespace; пилот 7745 → 9108 → 8889; запрет прогноза при `PROVISIONAL`.

**Не блокирует 2B.2:** O-1…O-9.

**Стоп:** Stage 2B.2 не начат; TypeScript-контракты не созданы; миграции не созданы; Extraction не запускался; frontend не изменялся. Требуется проверка и отдельная приёмка владельца.
