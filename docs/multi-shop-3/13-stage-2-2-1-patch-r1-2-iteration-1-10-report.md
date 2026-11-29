# PATCH R1.2 / ITERATION 1.10 — TEST HARDENING & FINALIZATION UPDATE-0: отчёт

**Дата:** 2026-11-30 · **Branch:** `feature/multi-shop-2-extraction` · **HEAD:** `9eda7a912dbd83e2e76983b93da78e13bbfdc6c1` · **Статус: `PATCH R1.2 / ITERATION 1.10 = ACCEPTED`**

---

## 1. Baseline и рабочее дерево

| Параметр | Значение |
|---|---|
| Baseline (на старте 1.10) | `0d1ff32325fde46e3c2037cc4071e18a98a4a3f1` |
| HEAD при закрытии | `9eda7a912dbd83e2e76983b93da78e13bbfdc6c1` |
| Изменённые файлы | только `tests/server/multi-shop-finalization.test.ts` (+ этот отчёт) |
| `git status --short` | `M tests/server/multi-shop-finalization.test.ts` |
| Production-код | **не изменялся** (0 файлов в `src/**`) |

## 2. Матрица шагов 1–6

| Шаг | Содержание | Статус |
|---|---|---|
| 1 | `CREATE TRIGGER IF NOT EXISTS` | **DONE** |
| 2 | Реестр `restores` + `afterEach` (гарантированное снятие подмен) | **DONE** |
| 3 | `restores.push` для `store.appendEvent` (F1) | **DONE** |
| 4a | spy: F1 `count() === 0`, F2a `count() === 1`; F2b → `runner.finalizationErrors()` + фраза `persisted status cannot be guaranteed` | **DONE** |
| 4b | F2c: scoped trigger только на первый `run_id`; `createJobExclusive` + `run("run-next")` → `SUCCESS`, summary(second)=1, adapter вызван | **DONE** |
| 4c | F2d: повторный `run` терминального `FAILED` → preflight/fetch/mark не растут, summary = 0 | **DONE** |
| 4d | F3e/F3f: deferred Promise gate вместо `pause(30)`; preflight = 1, fetch = 1, summary = 1, `SUCCESS`; третий run не вызывает adapter | **DONE** |
| 5 | F3g: `UPDATE changes === 0` → `FINALIZATION_UPDATE_NO_CHANGES`, статус остаётся `QUEUED`, summary = 0, rollback | **DONE** |
| 6 | Регрессия + отчёт | **DONE** |

## 3. Матрица тестов (WRITTEN · EXECUTED · PASSED)

| ID | Проверяемое поведение |
|---|---|
| F1 | Отказ INFO `RETRY SUMMARY` и WARN после commit: `SUCCESS` сохранён, summary = 1, **spy fallback = 0**, `finalizationErrors()` пуст |
| F2a | SQLite-триггер на summary → транзакция откатывается, **spy = 1**, статус `FAILED` (не `VERIFYING`, не `SUCCESS`), `errorMessage` содержит `FINALIZATION_FAILED`, summary = 0 |
| F2b | Mock `PERSISTENCE_UNAVAILABLE` → **`runner.finalizationErrors()` не пуст**, содержит `persisted status cannot be guaranteed`, mark = 1, ≠ `SUCCESS`, summary = 0 |
| F2c | Scoped trigger на первый job → first `FAILED` (summary = 0, spy = 1); `createJobExclusive` → `run("run-next")` → `SUCCESS`, summary = 1, adapter второго исполнен (`["preflight","fetch"]`) |
| F2d | Повторный `run` терминального `FAILED`: preflight/fetch/mark не растут, summary = 0, статус `FAILED` |
| F3a–F3d | Идемпотентность и запрет конфликтующих статусов: `JOB_ALREADY_FINALIZED`, поля и summary неизменны |
| F3e/F3f | Deferred gate: preflight = 1, fetch = 1, summary = 1, `SUCCESS`; третий run после терминала adapter не вызывает |
| F3g | `UPDATE changes === 0` → исключение `FINALIZATION_UPDATE_NO_CHANGES`, статус `QUEUED`, summary = 0, ложного `error_message` нет |

## 4. Exit codes (§6.1, после последних правок)

| Команда | Exit | Результат |
|---|---:|---|
| `bunx tsc --noEmit` | **0** | 0 ошибок |
| `bun test tests/server/multi-shop-finalization.test.ts` | **0** | **9 pass / 0 fail** |
| `bun test tests/server/multi-shop-jobs.test.ts` | **0** | **8 pass / 0 fail** |
| `git diff --check` | **0** | чисто |
| `git status --short` | — | только тест-файл изменён |
| `wc -l src/server/shops/*.ts` | — | все ≤200 (см. §5) |
| `rg -n "createFinalizer" src/server/shops/jobs-runner.ts` | — | **2**: импорт (стр. 4) + вызов (стр. 102) |
| `rg -n "markFinalizationFailed\(" src/server/shops` | — | `jobs-runner-finalize.ts:23` (fallback), `jobs-store.ts:72` (единственное определение) |
| `rg -n "FinalizationError" src/server/shops` | — | объявление в `jobs-finalize.ts:59-60`, использование в `jobs-runner-finalize.ts` и guard в `jobs-runner.ts:166` |

## 5. Размеры production-файлов (`src/server/shops/*.ts`)

`jobs-store.ts` 186 · `jobs-runner.ts` 173 · `superset-adapter.ts` 157 · `extraction-api.ts` 121 · `superset-http.ts` 93 · `jobs-schema.ts` 82 · `jobs-finalize.ts` 61 · `jobs-runner-finalize.ts` 56 · `retry-context.ts` 35 · `index.ts` 32 — **все ≤200** ✓

## 6. Wiring (подтверждение)

- `createFinalizer` **импортируется и вызывается** в `jobs-runner.ts`; inline-реализация finalize удалена (0 вхождений `markFinalizationFailed` в runner).
- В `JobsStore` — ровно **одно** определение `markFinalizationFailed()` (делегирует в `jobs-finalize.ts`).
- Проверка `FinalizationError` в общем `catch` runner сохранена (повторная финализация запрещена).

## 7. Safety checklist

```
Real Superset requests: 0
Real extraction jobs: 0
SQLLab SQL execution: 0
.env modifications: 0
data/** modifications: 0
Legacy extractor modifications: 0
New dependencies: 0
Commit/push/merge/rebase/reset: 0
Stage 2.3 changes: 0
Frontend changes: 0
```

## 8. Остаточные риски и ограничения

1. Тестовый файл — 268 строк (test-файлы формальным лимитом 200 в проекте не ограничены; при желании хелперы можно вынести отдельным модулем).
2. Триггер в F2c/F3g создаётся подстановкой `runId` в SQL-строку; идентификаторы — только тестовые константы, пользовательский ввод не участвует (замечание review учтено как необязательное улучшение).
3. Проверки `foreignRecords`/MIXED_DATA на уровне job остаются в `multi-shop-jobs.test.ts` (8 pass); расширение изоляции — предмет Stage 2.3.
4. Production-код не менялся, поэтому Stage 2.2.1 **не** считается принятым этим отчётом.

## 9. Итог

```
PATCH R1.2 / ITERATION 1.10 = ACCEPTED
MULTI-SHOP-3 / STAGE 2.2.1 = NOT ACCEPTED  (до отдельной приёмки владельцем)
STAGE 2.3 = BLOCKED BY 2.2.1
FRONTEND SHOP ID = NO-GO
```
