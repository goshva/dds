# MULTI-SHOP-3 / Stage 2.2.1 — PATCH R1.2 / Iteration 1.2 — отчёт (НЕ ЗАВЕРШЕНО)

**Дата:** 2026-11-29 · **Branch:** `feature/multi-shop-2-extraction` · **Начальный HEAD:** `13781dbc5f41ce3300d24d1422fc9f03e166e834` (совпал с ожидаемым), дерево на старте чистое · **Изменения не закоммичены**
**Статус: FAIL / PARTIAL — ITERATION 1.2 NOT ACCEPTED, STAGE 2.2.1 NOT ACCEPTED, STAGE 2.3 BLOCKED**

---

## 1. Причина отсутствия аварийного пути в предыдущем коммите

В `jobs-runner.ts` предыдущего коммита вызов `store.markFinalizationFailed(...)` **отсутствовал**: скриптовая правка `catch`-блока вокруг `store.finalizeJob()` не применилась (несовпадение шаблона), поэтому при отказе INSERT `retry_summary` задание оставалось в `VERIFYING` — активном статусе, блокирующем `createJobExclusive()`.

## 2. Новая схема финализации (реализована частично)

- Новый модуль `src/server/shops/jobs-finalize.ts` (46 строк): `TERMINAL_STATUSES`, `finalizeJobInDb(db, input)` → `FINALIZED | JOB_ALREADY_FINALIZED | UNKNOWN_JOB`, `markFinalizationFailedInDb(db, runId, code)` → типизированный результат `FAILED_MARKED | ALREADY_TERMINAL | UNKNOWN_JOB | PERSISTENCE_UNAVAILABLE`. Второе подключение к БД не открывается — используется переданный `Database`.
- `jobs-runner.ts` (193 строки): добавлен сбор `finalizationErrors()`; `finalize()` различает `FINALIZED` / `JOB_ALREADY_FINALIZED` (сверка фактического статуса, без перезаписи) / `UNKNOWN_JOB` и `catch` с аварийным вызовом `markFinalizationFailed(jobId, "RETRY_SUMMARY_PERSISTENCE_ERROR")`, выставлением `finalized = true` при подтверждённом аварийном переходе и выбросом `FinalizationError`; в `execute()` добавлена защита `if (error instanceof FinalizationError) throw error;` (без повторной финализации); `run()` больше не глотает ошибку молча — сообщение попадает в `finalizationErrors()`, очередь продолжает работу.
- `jobs-store.ts` (198 строк) должен делегировать в новый модуль.

## 3. Фактическое состояние (FACT)

| Проверка | Результат |
|---|---|
| `bunx tsc --noEmit` | **exit 1** — 3 ошибки: `jobs-store.ts(72,3)` и `(78,3)` `Duplicate function implementation` (при делегировании остались прежние inline-реализации `finalizeJob`/`markFinalizationFailed`), `multi-shop-finalization.test.ts(107,36)` — приведение типа `() => boolean` к новой сигнатуре с типизированным результатом |
| Тесты F-набора | **NOT RUN** в этом состоянии (запуск при красном tsc не имеет смысла) |
| Размеры файлов | `jobs-finalize.ts` 46, `jobs-runner.ts` 193, `jobs-store.ts` **198** ✓ (лимит 200 соблюдён) |

## 4. Что осталось до PASS (2 узких шага)

1. Удалить из `jobs-store.ts` старые inline-тела `finalizeJob()` и `markFinalizationFailed()` (оставить только делегирование в `jobs-finalize.ts`) — устранит `Duplicate function implementation`.
2. Обновить тест F2b: `store.markFinalizationFailed = (() => ({ status: "PERSISTENCE_UNAVAILABLE", errorCode: "TEST" })) as typeof store.markFinalizationFailed;` (типизированный результат вместо `boolean`), затем выполнить F2a–F2d и F3e/F3f (deferred gates) и зафиксировать фактические результаты.

## 5. Безопасность

Реальных запросов к Superset — 0; extraction jobs — 0; SQLLab — 0; `.env` не изменялся; `data/**` — 0 изменений; `tools/fetch-darkstore-aggregates.ts` не изменялся; новых зависимостей нет; commit/push/merge/rebase/reset не выполнялись; Stage 2.3 не начат; recovery, direct preflight API, cancel API, retry policy и `SupersetAdapter` не затрагивались.

## 6. Остаточные риски

- Пока tsc красный, ни один критерий A1–A8/F1/F2a–F2d/F3a–F3f не подтверждён фактическим прогоном.
- Аварийный путь не проверен на живом наборе тестов: возможно расхождение в ожиданиях F2c (ограничение trigger по runId) и F2b (наблюдаемость `FinalizationError` через `runner.finalizationErrors()`).
- Лимит 200 строк соблюдён сейчас, но при добавлении кода в runner потребуется повторная проверка.
