# MS2-STAGE-2C — READ MODEL HARDENING & PAGINATION INTEGRITY

**Дата:** 2026-12-01 · **Ветка:** `feature/multi-shop-2-extraction`
**Тип:** исправление дефектов публичного read-контракта (offline, только синтетика и временные SQLite)
**Режим:** Implementer → Independent Reviewer → Validator

**Итог:** все шесть дефектов (FIX-A…FIX-F) устранены; `bunx tsc --noEmit` — exit 0; целевые тесты 44 + 31 + 16; регрессия M3 — 230 pass / 0 fail. Commit/push не выполнялись.

---

## 1. Базовый commit и фактический HEAD

| Параметр | Значение |
|---|---|
| Базовый commit (задание) | `70bdd2d635912596253582e620288cd392c90d65` |
| Фактический HEAD | `70bdd2d635912596253582e620288cd392c90d65` (совпадает) |
| Рабочая копия | содержит незакоммиченные изменения Stage 2A (базис) и Stage 2C |
| Ветка | `feature/multi-shop-2-extraction` |

Незакоммиченные артефакты Stage 2A (`shop-metric-gaps.ts`, отчёт Stage 2A) сохранены и вошли в базис Stage 2C. Изменения не перезаписывались.

---

## 2. Найденные дефекты

| ID | Дефект |
|---|---|
| FIX-A | `findLatestSuccessfulJob` использовал `LIMIT ? OFFSET ?` без согласованного снимка: смена статуса уже существующего задания между порциями сдвигала `OFFSET` → пропуск или повторное чтение кандидата |
| FIX-B | `lastObservation` в overview бралось из последней строки страницы (`LIMIT` по умолчанию 5000), поэтому при истории >5000 строк возвращалось не фактическое последнее значение |
| FIX-C | `interpretQuality` проверял наличие обеих проверок раньше FAIL: явный FAIL маскировался как `INCOMPLETE` при отсутствии второй проверки |
| FIX-D | `pageGaps` терял пропуски на границе страниц: разрыв между последней датой предыдущей страницы и первой датой текущей не обнаруживался |
| FIX-E | `totalObservations` не переносился в `ShopMetricSeries`; `observationsCount` означал размер страницы, а не всей серии → неоднозначность для клиента |
| FIX-F | Каждый запрос history перевыбирал последний успешный запуск, поэтому между страницами мог переключиться `runId` (смешивание запусков) |

---

## 3. Принятые технические решения

### FIX-A — согласованный снимок

Все порционные запросы выполняются внутри **одной read-транзакции** SQLite (`db.transaction`), поэтому смена статуса существующего задания другой connection не влияет на скан. Фильтры и порядок сохранены; поиск останавливается на первом валидном кандидате; история в память не загружается.

**Негативное доказательство:** при временном отключении транзакции тест `S2C-5` падает (валидный запуск теряется); после восстановления — проходит. Значит, тест проверяет именно свойство транзакции.

### FIX-B — отдельная сводка

Новый модуль `shop-metric-summary.ts`: `readShopMetricSummary` выполняет агрегатный запрос `COUNT(*)`, `MIN(date)`, `MAX(date)` и отдельный `ORDER BY date DESC, id DESC LIMIT 1` с фильтрами `run_id` + `shop_no` + `metric_profile_id`. Overview использует только сводку и не зависит от page limit; SUM/AVG не выполняются.

### FIX-C — приоритет Quality Gate

Порядок: известный FAIL → `FAIL`; отсутствие проверки или неизвестный/неполный `verification` → `INCOMPLETE`; `PASS` только при обеих успешных проверках. Смысл Quality Gate в Runner не изменялся.

### FIX-D — gaps на границах

`pageGaps` принимает `previousLastDate` из курсора и считает: разрыв `(previousLastDate, firstDate)`, пропуски внутри `[firstDate, lastDate+1)`, замыкающие пропуски только при полном чтении и заданном `to`. На первой странице даты до первой наблюдаемой записи пропуском не объявляются (граница покрытия источника не подтверждена); непрочитанные из-за лимита дни — тоже.

### FIX-E — полный контракт количества

`pageObservationsCount` (страница), `totalObservations` (полные фильтры), `truncated`, `nextCursor`; `nextFrom` сохранён для совместимости; `observationsCount` в history = размер страницы, в overview = общее число наблюдений серии.

### FIX-F — курсор с фиксацией запуска

Курсор `base64url(JSON{v, runId, shopNo, metricProfileId, from, to, lastDate, lastId})`. Сервер валидирует курсор против запроса и БД (магазин, метрика, `runId`, `to`, статус задания, snapshot), позиция — keyset `(date, id)`. Ошибки `INVALID_CURSOR` / `CURSOR_MISMATCH` → HTTP 400. Данные курсора не считаются доверенными; наблюдения по-прежнему фильтруются по `run_id` + `shop_no` + `metric_profile_id`.

---

## 4. Изменённые файлы

| Файл | Строк | Изменение |
|---|---:|---|
| `src/server/shops/shop-metric-jobs.ts` | 60 | **новый**: транзакционный поиск задания, `resolveJob` |
| `src/server/shops/shop-metric-cursor.ts` | 41 | **новый**: кодирование/декодирование курсора |
| `src/server/shops/shop-metric-summary.ts` | 65 | **новый**: агрегатная сводка для overview |
| `src/server/shops/shop-metric-read.ts` | 196 | keyset-страница `(date,id)`, курсор, `totalObservations` |
| `src/server/shops/shop-metric-gaps.ts` | 50 | разрывы между страницами, отказ от ведущих пропусков первой страницы |
| `src/server/shops/shop-metric-read-types.ts` | 142 | курсор, page/total counts, тип сводки |
| `src/server/shops/shop-read-model-api.ts` | 162 | overview на сводке, history на курсоре, 400 для курсорных ошибок |
| `src/server/shops/shop-read-model-quality.ts` | 45 | приоритет FAIL → INCOMPLETE → PASS |
| `src/server/shops/shop-read-model-validate.ts` | 43 | параметр `cursor` |
| `src/server/shops/jobs-store.ts` | 184 | делегат `readShopMetricSummary` |
| `tests/server/shop-metric-read.test.ts` | 640 | +5 тестов `S2C-1…S2C-5` |
| `tests/server/shop-read-model-api.test.ts` | 466 | +7 тестов `RM-24…RM-30` |
| `docs/reports/ms2-stage-2-read-model-api.md` | — | §13: обновлённый контракт |
| `docs/reports/ms2-stage-2c-read-model-hardening.md` | — | **новый**: этот отчёт |

Все production-файлы ≤ 200 строк. Запрещённые области не изменялись: `src/forecasting/**`, `/api/v1/*`, `src/server/routes.ts`, `src/server/sources.ts`, `src/server/services/read-models.ts`, `data/**`, frontend, legacy CSV 7745. Новых endpoints не создавалось.

---

## 5. Результаты тестов

| Команда | Результат |
|---|---|
| `bun test tests/server/shop-metric-read.test.ts` | **44 pass / 0 fail** |
| `bun test tests/server/shop-read-model-api.test.ts` | **31 pass / 0 fail** |
| `bun test tests/server/superset-adapter.test.ts` | **16 pass / 0 fail** |
| Регрессия M3 (18 целевых файлов) | **230 pass / 0 fail** |
| Полный `bun test` | не запускался |

Новые сценарии: продолжение по курсору на трёх страницах без дублей и смены `runId` (`S2C-1`, `RM-24`); разрыв между страницами (`S2C-2`); независимость `totalObservations` от лимита (`S2C-3`, `RM-26`); отклонение чужого/битого курсора и несовпадения `to`/`runId` (`S2C-4`, `RM-25`); конкурентная смена статуса во время сканирования (`S2C-5`); overview на 6000 строк (`RM-26`); `NULL` в последнем наблюдении (`RM-27`); приоритет Quality Gate (`RM-28`, `RM-29`, `RM-30`).

---

## 6. Результат TypeScript

`bunx tsc --noEmit` → **exit 0**.

---

## 7. Результат Independent Review

_Ожидается: независимый ревьюер проверяет фактический diff и код, не принимая этот отчёт за доказательство. Результаты будут внесены в этот раздел._

---

## 8. Замечания Validator

Validator (отдельная фаза, без изменения кода) подтверждает только реально выполненные команды:

- `bun test tests/server/shop-metric-read.test.ts` → 44 pass / 0 fail;
- `bun test tests/server/shop-read-model-api.test.ts` → 31 pass / 0 fail;
- `bun test tests/server/superset-adapter.test.ts` → 16 pass / 0 fail;
- регрессия M3 (18 целевых файлов) → 230 pass / 0 fail;
- `bunx tsc --noEmit` → exit 0;
- все production-файлы ≤ 200 строк (max 196);
- запрещённые области без изменений; секретов и временных выгрузок нет.

Негативное доказательство FIX-A выполнено Validator'ом: при отключённой транзакции `S2C-5` падает, при включённой — проходит.

---

## 9. Оставшиеся ограничения

1. `shop_metric_observations` пуста (0 строк): проверки — на синтетических данных во временных SQLite; рабочая база не открывалась.
2. Read-транзакция даёт согласованный снимок внутри одного вызова; между отдельными HTTP-запросами консистентность обеспечивается курсором (фиксация `runId`), а не транзакцией.
3. `pageGaps` обходит не более 36 525 дней (~100 лет) на окно — защита от патологического цикла.
4. `COUNT(*)` и страничная выборка — отдельные операторы внутри одного вызова; при конкурентной вставке между ними возможно расхождение `totalObservations` со страницей (в контуре concurrency = 1).
5. Курсор опционален: без него продолжение по `from` может переключиться на новый запуск (поведение сохранено для совместимости; курсор — рекомендуемый путь).
6. `runId`-фиксация и курсор не заменяют проверку качества: при не-`PASS` фактические данные не отдаются.
7. Коммит Stage 2C не создавался; изменения в рабочем дереве поверх `70bdd2d`.

---

## 10. Статус задач FIX-A…FIX-F

| ID | Статус | Подтверждение |
|---|---|---|
| FIX-A | **DONE** | read-транзакция; `S2C-5` + негативное доказательство |
| FIX-B | **DONE** | `readShopMetricSummary`; `RM-26`, `RM-27` |
| FIX-C | **DONE** | приоритет FAIL → INCOMPLETE → PASS; `RM-28`, `RM-29`, `RM-30` |
| FIX-D | **DONE** | gaps между страницами; `S2C-2`, `RM-17`, `HARD-C3` (обновлён) |
| FIX-E | **DONE** | `pageObservationsCount` / `totalObservations` / `nextCursor`; `S2C-3`, `RM-26` |
| FIX-F | **DONE** | курсор с фиксацией запуска и валидацией; `S2C-1`, `S2C-4`, `RM-24`, `RM-25` |

---

## 11. Метрики этапа

| Метрика | Значение |
|---|---|
| Время от начала этапа до прохождения тестов | ≈ 45 минут |
| Возвратов Implementer | 1 (исправление двух тестов под новую семантику gaps и overview) |
| Замечаний Independent Reviewer | ожидается (см. §7) |
| Дефектов, пойманных до приёмки | 6 (FIX-A…FIX-F) + негативное доказательство FIX-A |
| Целевые тесты | PASS (44 + 31 + 16) |
| Регрессия M3 | PASS (230) |
| TypeScript | PASS (exit 0) |
| Изменённых production-файлов | 10 (3 новых, 7 изменённых) |

Строки кода, число коммитов и число агентских сессий показателями успешности не считаются.

---

## Стоп

Frontend, live extraction, операционный пилот, наполнение магазинов и прогнозирование не запускались. Commit/push не выполнялись. Переход к подключению frontend — только после независимой приёмки этого этапа.
