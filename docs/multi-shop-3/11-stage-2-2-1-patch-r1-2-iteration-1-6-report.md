# PATCH R1.2 / ITERATION 1.6 — FINALIZATION ACCEPTANCE CLOSURE: отчёт (PARTIAL / NOT ACCEPTED)

**Дата:** 2026-11-29 · **Branch:** `feature/multi-shop-2-extraction` · **Baseline HEAD:** `da1d467706034816d402337851c472b0c095b8c7` · **Изменения не закоммичены**

## 1. Фактическое состояние после прогонов

| Проверка | Exit | Результат |
|---|---:|---|
| `bunx tsc --noEmit` | **0** | 0 ошибок |
| `bun test tests/server/multi-shop-finalization.test.ts` | **0** | **7 pass / 0 fail** |
| `bun test tests/server/multi-shop-jobs.test.ts` | **0** | **8 pass / 0 fail** |
| `wc -l src/server/shops/*.ts` | — | `jobs-runner.ts` = **202** ⚠ (>200), остальные ≤186 |

## 2. Что не выполнено в этой итерации

| Пункт ТЗ | Состояние | Причина |
|---|---|---|
| **PATCH A** — вынос finalizer в `jobs-runner-finalize.ts` | **НЕ ВЫПОЛНЕНО** | файл остался 202 строки; требуется отдельный модуль |
| **PATCH B** — конфликт `JOB_ALREADY_FINALIZED` (запрет ложного `TASK SUCCESS`) | **НЕ ВЫПОЛНЕНО** | скриптовая замена блока не сработала (шаблон не совпал с фактическим текстом), повторять regex-подход запрещено самим ТЗ — нужна правка через построчное чтение |
| **PATCH C** — усиление F1 (spy fallback, отказ INFO и WARN) | **НЕ ВЫПОЛНЕНО** | — |
| **PATCH D** — spy/counter в F2a, проверка `runner.finalizationErrors()` в F2b | **НЕ ВЫПОЛНЕНО** | тесты проходят, но без требуемых spy-доказательств |
| **PATCH E** — scoped trigger в F2c, отдельный тест F2d | **НЕ ВЫПОЛНЕНО** | — |
| **PATCH F** — deferred gate вместо `pause(30)` в F3e/F3f | **НЕ ВЫПОЛНЕНО** | — |
| **PATCH G** — прямой тест атомарности `finalizeJobInDb()` при `changes === 0` | **НЕ ВЫПОЛНЕНО** | сама проверка `changes` реализована ранее (итерация 1.5) |

## 3. Что уже реализовано ранее и подтверждено текущими прогонами

- Аварийная финализация через `store.markFinalizationFailed()` с типизированным `FailureMarkResult` (`FAILED_MARKED / ALREADY_TERMINAL / UNKNOWN_JOB / PERSISTENCE_UNAVAILABLE`).
- Защита от повторной финализации: `if (error instanceof FinalizationError) throw error;` в общем `catch` runner'а; диагностика складывается в `finalizationErrors()`.
- Проверка `UPDATE changes` в `finalizeJobInDb()` (итерация 1.5): при нулевом изменении строки — исключение внутри транзакции, полный rollback (ложная `retry_summary` не остаётся), повторное чтение состояния (`UNKNOWN_JOB` / `JOB_ALREADY_FINALIZED` / ошибка → fallback).
- В `jobs-store.ts` ровно одно определение `markFinalizationFailed()` (boolean-дубль удалён).

## 4. Классификация тестов

| ID | Статус |
|---|---|
| F1 | TEST WRITTEN · TEST EXECUTED · TEST PASSED (без spy-доказательств, требуемых PATCH C) |
| F2a | TEST WRITTEN · TEST EXECUTED · TEST PASSED (без spy-счётчика fallback) |
| F2b | TEST WRITTEN · TEST EXECUTED · TEST PASSED (проверяется event log, не `finalizationErrors()`) |
| F2c | TEST WRITTEN · TEST EXECUTED · TEST PASSED (trigger не scoped по первому runId; второе задание через runner не запускается) |
| F2d | **NOT RUN** (отдельный тест отсутствует) |
| F3a–F3d | TEST WRITTEN · TEST EXECUTED · TEST PASSED |
| F3e/F3f | TEST WRITTEN · TEST EXECUTED · TEST PASSED (deferred gate не внедрён) |
| UPDATE changes | **NOT RUN** (прямой тест отсутствует; логика реализована) |

## 5. Размеры production TypeScript-файлов

`jobs-runner.ts` **202** ⚠ · `jobs-store.ts` 186 · `superset-adapter.ts` 157 · `extraction-api.ts` 121 · `superset-http.ts` 93 · `jobs-schema.ts` 82 · `jobs-finalize.ts` 61 · `retry-context.ts` 35 · `index.ts` 32.

## 6. Соблюдение запретов

Superset requests — 0; extraction jobs — 0; SQLLab — 0; `.env` не изменялся; `data/**` — 0 изменений; `tools/fetch-darkstore-aggregates.ts` не изменялся; новых зависимостей нет; `concurrency = 1` не менялся; retry policy, recovery, direct preflight API, cancel API и `SupersetAdapter` не затрагивались; commit/push/merge/rebase/reset — 0; Stage 2.3 не начат.

## 7. Остаточные риски и минимальный путь до ACCEPTED

1. **Блокирующий:** привести `jobs-runner.ts` к ≤200 строкам — вынести finalizer (обработка `FinalizeOutcome`, `FailureMarkResult`, диагностика, best-effort журналирование) в новый `src/server/shops/jobs-runner-finalize.ts`; правку выполнять построчным чтением файла, **без regex** (дважды не сработал).
2. **PATCH B:** в ветке `JOB_ALREADY_FINALIZED` сравнить фактический статус (`store.getJob(jobId)?.status`) с запрошенным; при расхождении — `finalizationErrors.push(...)` + `FinalizationError`, чтобы исключить публикацию `TASK SUCCESS` при фактическом `FAILED`.
3. **PATCH C–G:** spy-счётчики fallback (F1/F2a), проверка `runner.finalizationErrors()` (F2b), scoped trigger и запуск второго задания через runner (F2c), отдельный F2d, deferred gate (F3e/F3f), прямой тест `changes === 0` с SQLite-триггером на `extraction_jobs`.

## 8. Итог

```
PATCH R1.2 / ITERATION 1.6 = PARTIAL / NOT ACCEPTED
MULTI-SHOP-3 / STAGE 2.2.1 = NOT ACCEPTED
STAGE 2.3 = BLOCKED
```
