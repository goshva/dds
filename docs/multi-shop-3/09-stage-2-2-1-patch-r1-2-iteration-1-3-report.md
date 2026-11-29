# PATCH R1.2 / ITERATION 1.3 — RUNNER FALLBACK INTEGRATION — отчёт (НЕ ПРИНЯТО)

**Дата:** 2026-11-29 · **Branch:** `feature/multi-shop-2-extraction` · **Начальный HEAD:** `08d9d708fb4b27ff4eaa5b74844175379f0ab3c5` (совпал, дерево чистое) · **Изменения не закоммичены**
**Статус: FAIL — ITERATION 1.3 NOT ACCEPTED; STAGE 2.2.1 = NOT ACCEPTED; STAGE 2.3 = BLOCKED**

---

## 1. Фактическое состояние

| Проверка | Результат |
|---|---|
| `bunx tsc --noEmit` | **exit 1** — `jobs-store.ts(72,3)` и `(78,3)`: `TS2393 Duplicate function implementation` |
| `bun test tests/server/multi-shop-finalization.test.ts` | **4 pass / 3 fail** (exit 1) |
| `bun test tests/server/multi-shop-jobs.test.ts` | **8 pass / 0 fail** (exit 0) |
| Размеры production-файлов | `jobs-store.ts` 198, `jobs-runner.ts` 193, `superset-adapter.ts` 157, `extraction-api.ts` 121, `superset-http.ts` 93, `jobs-schema.ts` 82, `jobs-finalize.ts` 46, `retry-context.ts` 35, `index.ts` 32 — все ≤200 ✓ |

## 2. Тесты по статусам ТЗ

| ID | Статус |
|---|---|
| F1 (ошибка журналирования после commit) | TEST WRITTEN · TEST EXECUTED · **TEST PASSED** |
| F2/F2a (SQLite trigger, rollback, аварийный FAILED) | TEST WRITTEN · TEST EXECUTED · **TEST FAILED** — статус остаётся `VERIFYING`, fallback не даёт эффекта |
| F2b (недоступность аварийной фиксации) | TEST WRITTEN · TEST EXECUTED · **TEST FAILED** — сообщение `persisted status cannot be guaranteed` не появляется |
| F2c (восстановление очереди) | TEST WRITTEN · TEST EXECUTED · **TEST FAILED** — создание второго задания блокируется активным `VERIFYING` |
| F2d (повторный запуск аварийного job) | TEST WRITTEN · **NOT RUN** отдельно |
| F3a–F3d (неизменяемость терминального статуса) | TEST WRITTEN · TEST EXECUTED · **TEST PASSED** |
| F3e/F3f (один job не выполняется дважды) | TEST WRITTEN · TEST EXECUTED · **TEST PASSED** (синхронизация через `Promise.all` и проверку счётчика вызовов; deferred-gate версия не реализована) |

## 3. Причина провала (FACT)

1. В `jobs-store.ts` по-прежнему **две реализации** `markFinalizationFailed()`: делегирующая в `jobs-finalize.ts` и старая inline c `boolean`. При двух объявлениях TypeScript сообщает `TS2393`, а в рантайме используется первая (старая) реализация — поэтому типизированный аварийный путь из runner не получает ожидаемого результата, задание остаётся в `VERIFYING`.
2. Скриптовые правки удаления дублей **не применились** повторно (несовпадение шаблонов блоков по строкам/комментариям), хотя счётчик `markFinalizationFailed(` равен 2 и после правки.
3. Правка теста F2b на типизированный результат `{ status: "PERSISTENCE_UNAVAILABLE", errorCode: "TEST" }` **применена** (tsc-ошибка по приведению исчезла).

## 4. Что осталось (минимальный объём до PASS)

1. **Удалить дублирующие тела** в `jobs-store.ts` вручную (через построчный просмотр файла, а не regex): оставить ровно одну реализацию `finalizeJob()` и одну `markFinalizationFailed()`, делегирующие в `jobs-finalize.ts`; убрать возврат `boolean`.
2. Убедиться, что `catch` вокруг `store.finalizeJob()` в `jobs-runner.ts` вызывает `store.markFinalizationFailed(jobId, "RETRY_SUMMARY_PERSISTENCE_ERROR")`, обрабатывает `FAILED_MARKED / ALREADY_TERMINAL / UNKNOWN_JOB / PERSISTENCE_UNAVAILABLE`, ставит `finalized = true` только при подтверждении и кладёт `FinalizationError` в `finalizationErrors()`.
3. Заменить F3e/F3f на deferred-gate синхронизацию, ограничить trigger в F2c первым `runId`, добавить отдельный прогон F2d.
4. Повторить `bunx tsc --noEmit`, оба тестовых файла, `git diff --check`, `git status --short`, `wc -l src/server/shops/*.ts` и приложить фактические exit codes.

## 5. Безопасность

Реальных запросов к Superset — 0; extraction jobs — 0; SQLLab — 0; `.env` не изменялся; `data/**` — 0 изменений; `tools/fetch-darkstore-aggregates.ts` не изменялся; новых зависимостей нет; commit/push/merge/rebase/reset — 0; Stage 2.3 не начат; retry policy, recovery, direct preflight API, cancel API и `SupersetAdapter` не затрагивались; секреты и токены в диагностику не попадают.

## 6. Итог

```
PATCH R1.2 / ITERATION 1.3 = NOT ACCEPTED (FAIL)
MULTI-SHOP-3 / STAGE 2.2.1 = NOT ACCEPTED
STAGE 2.3 = BLOCKED
```
