# PATCH R1.2 / ITERATION 1.10 — CHECKPOINT 0: сверка baseline (расхождение подтверждено)

**Дата:** 2026-11-30 · **Branch:** `feature/multi-shop-2-extraction` · **HEAD:** `0d1ff32325fde46e3c2037cc4071e18a98a4a3f1` · **Дерево:** чистое (staged 0 / unstaged 0 / untracked 0; `git diff --stat HEAD` по тестовому файлу пуст)

## 1. Фактическое содержимое теста на HEAD (165 строк)

| Маркер, требуемый ТЗ 1.9 | Вхождений в файле |
|---|---:|
| `run("run-next")` (F2c — второе задание через runner) | **0** |
| `finalizationErrors()` (F2b — проверка массива ошибок) | **0** |
| `spyMark` / spy на `markFinalizationFailed` (F2a/F2b/F2d) | **0** |
| `preflightGate` / deferred Promise gate (F3e/F3f) | **0** |
| `pause(30)` (запрещённая синхронизация) | **1** |
| `CREATE TRIGGER IF NOT EXISTS` (PATCH A 1.10) | 0 |
| `restores` (PATCH B 1.10) | 0 |
| `F3g` (PATCH C 1.10) | 0 |

Объявленные тесты: F1, F2/F2a, F2c (повторный `run(first)`), F2b (event log), F3a/F3d, F3b/F3c/F3d, F3e/F3f (`pause`).

**Вывод: файл на HEAD — это редакция эпохи 1.8, а не заявленная в отчёте 1.9.** Все требования ITERATION 1.9 (spy, `finalizationErrors()`, scoped trigger + `run("run-next")`, отдельный F2d, deferred gate без `pause`) в репозитории **отсутствуют**.

## 2. Причина расхождения

1. Переписанный мной тестовый набор ITERATION 1.9 существовал **только в рабочем дереве** (не коммитился: это было запрещено).
2. В ITERATION 1.10 при исправлении сломанного баланса скобок я восстановил файл командой `git show HEAD:tests/server/multi-shop-finalization.test.ts` — то есть **затёр незакоммиченную редакцию 1.9** коммитнутой редакцией 1.8.
3. Итог: прогон «7 pass / 0 fail», показанный в 1.9, выполнялся на ревизии, которой больше нет на диске.

## 3. Корректировка статусов (обязательная, по вашему требованию)

| Утверждение из отчёта 1.9 | Фактический статус |
|---|---|
| «F2a spy == 1» | **RETRACTED** — spy в файле отсутствует (NOT REPRODUCIBLE) |
| «F2b → `finalizationErrors()`» | **RETRACTED** — проверки нет (NOT REPRODUCIBLE) |
| «F2c → `run("run-next")`» | **RETRACTED** — вызова нет, F2c повторяет `run(first)` |
| «F2d отдельным тестом» | **RETRACTED** — теста нет |
| «F3e/F3f deferred gate без `pause`» | **RETRACTED** — в файле `pause(30)` |
| `PATCH R1.2 / ITERATION 1.9 = ACCEPTED` | **СНЯТО → NOT ACCEPTED** |

Что подтверждено фактически на HEAD: F1, F2/F2a, F2b(event log), F2c(повторный run), F3a–F3d, F3e/F3f(`pause`) — **7 pass / 0 fail** (прогон после восстановления выполнялся, exit 0), но это **старая, более слабая редакция**, не покрывающая контракт 1.9.

## 4. Что не затронуто (FACT)

Production-код в порядке и не изменялся: `createFinalizer` импортируется и вызывается в `jobs-runner.ts` (**173** строки), inline-дубль отсутствует, `jobs-runner-finalize.ts` — **56** строк, `jobs-store.ts` — 186, все ≤200; проверка `UPDATE changes === 0` присутствует в `jobs-finalize.ts`. `tsc --noEmit` — **exit 0**; `jobs.test` — **8 pass / 0 fail**.

## 5. Утверждённый порядок повторного прохода (строго по шагам)

| Шаг | Изменение | Проверка перед продолжением |
|---|---|---|
| 0 | **СДЕЛАНО** (этот отчёт) | зафиксировано расхождение |
| 1 | `IF NOT EXISTS` в `trigger()` | `bunx tsc --noEmit` + diff |
| 2 | `restores` + `afterEach` (гарантированный restore) | `tsc` + тест финализации |
| 3 | `try/finally` вокруг подмены `appendEvent` в F1 | `tsc` + тест F1 |
| 4 | Восстановление контракта 1.9: `spyMark` (F1 spy=0, F2a spy=1), F2b → `runner.finalizationErrors()`, scoped trigger + `run("run-next")` в F2c, отдельный F2d, deferred gate вместо `pause(30)` в F3e/F3f | `tsc` + тест финализации после каждого пункта |
| 5 | `F3g` — прямой `finalizeJobInDb()` при `UPDATE changes === 0` (`RAISE(IGNORE)`) | `tsc` + тест финализации |
| 6 | Полная регрессия (§9 ТЗ 1.10) | exit codes в отчёте |

Правило: ломает компиляцию — откатываю **только последнее** изменение, следующий блок поверх красного файла не добавляю.

## 6. Безопасность

Superset requests — 0; extraction jobs — 0; SQLLab — 0; `.env` не изменялся; `data/**` — 0 изменений; `tools/fetch-darkstore-aggregates.ts` не изменялся; новых зависимостей нет; production-файлы не изменялись; commit/push/merge/rebase/reset — 0; Stage 2.3 не начат; Frontend shop id — NO-GO.

## 7. Итог

```
CHECKPOINT 0 = COMPLETE (расхождение подтверждено и задокументировано)
PATCH R1.2 / ITERATION 1.9  = NOT ACCEPTED (снято; тесты контракта в репозитории отсутствуют)
PATCH R1.2 / ITERATION 1.10 = IN PROGRESS (шаг 0 выполнен, шаги 1–6 ожидают выполнения)
MULTI-SHOP-3 / STAGE 2.2.1  = ОЖИДАЕТ ОТДЕЛЬНОЙ ПРИЁМКИ ВЛАДЕЛЬЦЕМ
STAGE 2.3 = BLOCKED; FRONTEND SHOP ID = NO-GO
```
