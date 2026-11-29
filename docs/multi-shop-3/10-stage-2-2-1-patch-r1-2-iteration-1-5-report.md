# PATCH R1.2 / ITERATION 1.5 — FINALIZATION HARDENING: отчёт (PARTIAL)

**Дата:** 2026-11-29 · **Branch:** `feature/multi-shop-2-extraction` · **Baseline HEAD:** `6382312c119df53dfceeb023e5b3dec97a421079` (совпал, дерево чистое)
**Статус: PARTIAL — единственный невыполненный критерий: `jobs-runner.ts` = 202 строки (>200); остальные пункты итерации не доведены (см. §5)**

---

## 1. Изменённые файлы

| Файл | Строк | Изменение |
|---|---:|---|
| `src/server/shops/jobs-runner.ts` | **202** ⚠ | удалён локальный класс `FinalizationError` (импортируется из `jobs-finalize.ts`); добавлена защита `if (error instanceof FinalizationError) throw error;` **до** обычной обработки ошибок; аварийный путь (`markFinalizationFailed` + `finalizationErrors.push`) сохранён |
| `src/server/shops/jobs-finalize.ts` | 51 | добавлен экспортируемый `FinalizationError` |
| `src/server/shops/jobs-store.ts` | 186 | (ранее) удалён boolean-дубль `markFinalizationFailed` — в файле **ровно одно** определение |
| `tests/server/multi-shop-finalization.test.ts` | ~150 | без изменений в этой итерации |

## 2. Что подтверждено фактическими прогонами

| Проверка | Exit | Результат |
|---|---:|---|
| `bunx tsc --noEmit` | **0** | 0 ошибок |
| `bun test tests/server/multi-shop-finalization.test.ts` | 0 | **7 pass / 0 fail** |
| `bun test tests/server/multi-shop-jobs.test.ts` | 0 | **8 pass / 0 fail** (прогон предыдущего шага, код теста не менялся) |

| ID | Статус |
|---|---|
| F1 (event failure после commit) | TEST WRITTEN · TEST EXECUTED · **TEST PASSED** |
| F2a (trigger → fallback → FAILED) | TEST WRITTEN · TEST EXECUTED · **TEST PASSED** |
| F2b (`PERSISTENCE_UNAVAILABLE`, `persisted status cannot be guaranteed`) | TEST WRITTEN · TEST EXECUTED · **TEST PASSED** |
| F2c (второе задание выполняется, очередь свободна) | TEST WRITTEN · TEST EXECUTED · **TEST PASSED** |
| F2d (повторный запуск FAILED не повторяется) | TEST WRITTEN · TEST EXECUTED · **TEST PASSED** |
| F3a–F3d (терминальная неизменяемость) | TEST WRITTEN · TEST EXECUTED · **TEST PASSED** |
| F3e/F3f (один job не выполняется дважды) | TEST WRITTEN · TEST EXECUTED · **TEST PASSED** |

## 3. Схема обработки `FinalizationError` (реализовано)

```
finalize(status)
 ├─ store.finalizeJob(...)  → FINALIZED            → finalized = true → best-effort INFO/WARN
 ├─                        → JOB_ALREADY_FINALIZED → finalized = true, WARN, поля не переписываются
 ├─                        → UNKNOWN_JOB           → diagnostic + FinalizationError
 └─ throw → markFinalizationFailed(jobId, "RETRY_SUMMARY_PERSISTENCE_ERROR")
        ├─ FAILED_MARKED / ALREADY_TERMINAL → finalized = true
        └─ PERSISTENCE_UNAVAILABLE → «persisted status cannot be guaranteed»
     → finalizationErrors.push(diagnostic) → throw FinalizationError
execute():  if (error instanceof FinalizationError) throw error;   ← повторная финализация запрещена
run():      FinalizationError → finalizationErrors(), очередь продолжает работу
```

## 4. Не выполнено в этой итерации

1. **Лимит 200 строк:** `jobs-runner.ts` = **202** (перенос finalizer в `jobs-runner-finalize.ts` не выполнен).
2. **`finalizeJobInDb()`:** проверка `result.changes` после UPDATE и rollback при нулевом изменении строк — не внедрена (сейчас `FINALIZED` возвращается без проверки изменений).
3. **Тестовая доводка:** spy/счётчик вызова `markFinalizationFailed`, scoped trigger по первому `runId`, deferred-gate вместо `Promise.all` в F3e/F3f, отдельный тест на конкурентное изменение статуса — не внедрены.

## 5. Безопасность

Реальных запросов к Superset — 0; extraction jobs — 0; SQLLab — 0; `.env` не изменялся; `data/**` — **0 изменений**; `tools/fetch-darkstore-aggregates.ts` не изменялся; новых зависимостей нет; commit/push/merge/rebase/reset — 0; Stage 2.3 не начат; retry policy, recovery, direct preflight API, cancel API, `SupersetAdapter` не затрагивались.

## 6. Остаточные риски

- Нарушение лимита 200 строк в `jobs-runner.ts` блокирует приёмку итерации.
- Отсутствие проверки `changes` в `finalizeJobInDb()` теоретически допускает возврат `FINALIZED` без фактического обновления строки (покрывается только косвенно тестами F2a/F3).
- Синхронизация F3e/F3f через `Promise.all` ТЗ считает недостаточной (нужен deferred gate).

## 7. Итог

```
PATCH R1.2 / ITERATION 1.5 = PARTIAL
  ✔ FinalizationError не запускает повторную финализацию (guard добавлен, tsc 0)
  ✔ fallback вызывается, диагностика наблюдаема, F-набор 7/7, jobs.test 8/8
  ✘ jobs-runner.ts 202 > 200
  ✘ проверка changes в finalizeJobInDb
  ✘ тестовая доводка (spy / scoped trigger / deferred gate)

MULTI-SHOP-3 / STAGE 2.2.1 = NOT ACCEPTED
STAGE 2.3 = BLOCKED
```
