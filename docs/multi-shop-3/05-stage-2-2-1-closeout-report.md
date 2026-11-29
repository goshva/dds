# MULTI-SHOP-3 / Stage 2.2.1 — Closeout Report (частично выполнен)

**Дата:** 2026-11-29 · **HEAD:** `0017347f909901e4c3dc93720da1b98f6dab30ef` · **Branch:** `feature/multi-shop-2-extraction` · **Дерево:** чистое (0 / 0 / 0)
**Статус: FAIL (closeout не завершён)** — Итерация A выполнена, Итерации B/C/D не реализованы, Итерация E выполнена частично.

---

## 1. Итерация A — диагностика падений полной регрессии (ВЫПОЛНЕНА)

| Параметр | Значение |
|---|---|
| Набор | `catalog.sqlite is never written` |
| Файл | `src/phase1-4/tests/sqlite-readonly.test.ts:16` |
| Падающий тест | `readonly quick_check and counts match backup` |
| Причина | **таймаут 5000 мс** на холодном чтении крупной `data/catalog.sqlite` (≈1,8 ГБ) при параллельной нагрузке полного прогона |
| Затронутый ресурс | только тест; SQLite не изменяется (это подтверждают проходящие тесты readonly и «write attempt fails») |
| Воспроизводимость | **нестабильная**: количество падений меняется между прогонами (1 → 5 → 4), изолированно тест проходит (~1,7 с) |
| Зависимость от порядка | **есть**: проявляется только в полном прогоне под параллельной нагрузкой |

**Сравнение с родительским коммитом `0bd7e54`:** `git diff --name-only 0bd7e54..HEAD` показывает только 5 файлов:
`docs/multi-shop-3/04-…md`, `src/server/shops/jobs-store.ts`, `tests/server/multi-shop-jobs{,-hardening,-verification}.test.ts`.
Файл `src/phase1-4/tests/sqlite-readonly.test.ts` **не изменялся** ни в Stage 2.2.1, ни в восстановлении.

**Независимое подтверждение (предшествующие отчёты репозитория):**
- `reports/public/code-review/final-live-aggregator-acceptance.md:129` — «Единственный FAIL — `catalog.sqlite is never written > readonly quick_check and counts match backup`: таймаут 5000 ms … изолированно проходит за ~1.7 c. Дефект теста (слишком жёсткий лимит), **не продукта**; по ограничению ТЗ тест не “починен” ради зелёного»;
- `reports/forecasting/stage-3.4.4/stage-3.4.4-final-report.md:126` — тот же FAIL зафиксирован ранее (432 pass / 1 fail), повторный прогон — 0 fail.

**Вывод:** падения **существовали до Stage 2.2.1**, связаны с жёстким лимитом 5000 мс в тесте и параллельной нагрузкой, не вызваны изменениями этапа, воспроизводятся нестабильно. Тест не отключался и не изменялся.

## 2. Итерация B — retry isolation: НЕ ВЫПОЛНЕНА

Счётчики `RetryCounters` по-прежнему принадлежат экземпляру адаптера (`createSupersetAdapter().counters()`); разделения по `runId` нет, теста с двумя параллельными контекстами запусков нет. Требование «получение результатов одного запуска не меняет показатели другого» **не доказано**.

## 3. Итерация C — Storage API contract (B4): ЧАСТИЧНО

Реализовано ранее: `/storage` возвращает **сохранённый** результат (`extraction_quality.check_name = 'verification'`), а не ожидания из `observationsCount`; при отсутствии записи — `not_available VERIFICATION_NOT_SAVED`. Не покрыто тестами: повторная отправка verification, несовпадение expected/actual через API, некорректный runId для verification, проверка отсутствия реконструкции ожиданий.

## 4. Итерация D — concurrent job creation (D3): ЧАСТИЧНО

`createJobExclusive()` реализован (транзакционная проверка активных заданий без LIMIT + вставка), API использует его и возвращает 409 при конфликте. **Конкурентного теста (два одновременных POST, проверка «active jobs = 1») нет** — гарантия не доказана тестом.

## 5. Итерация E — регрессия (фактические результаты)

| Команда | Результат |
|---|---|
| `bunx tsc --noEmit` | **exit 0**, 0 ошибок |
| `bun test tests/server/multi-shop-jobs*.test.ts` (3 файла) | **33 pass / 0 fail** |
| `MULTI_SHOP_DISABLED=1 bun test tests/server` | **222 pass / 0 fail** |
| `bun test` (полный проект) | **921 pass / 4 fail** — все в наборе `catalog.sqlite is never written` (см. §1) |
| Лимит 200 строк | production: максимум 198 (`jobs-store.ts`); тесты: 200 (`multi-shop-jobs-verification.test.ts`) |

## 6. Изменённые файлы (восстановление Stage 2.2.1, коммит `0017347`)

`src/server/shops/jobs-store.ts` (пересчёт хеша из сохранённых полей, `recomputedMismatches`, сравнение по пересчитанному набору, 198 строк);
`tests/server/multi-shop-jobs.test.ts` (147), `tests/server/multi-shop-jobs-hardening.test.ts` (178), `tests/server/multi-shop-jobs-verification.test.ts` (200) — fixtures как независимый источник ожиданий, `invalidOrRejectedRows`, актуальная сигнатура `fetch`, негативные тесты (метрика изменена при неизменном хеше, `NULL → 0`, пропуск/лишняя запись, чужой магазин, дубль, диапазон, пустой набор → `VERIFICATION_INCOMPLETE`).

## 7. Безопасность и неизменность

`.env` не изменялся (mtime 2026-11-21 00:32); `data/**` — 0 изменений; старый `tools/fetch-darkstore-aggregates.ts` не изменялся; реальные запросы к Superset, выгрузки и SQLLab не выполнялись; commit/push/merge/rebase в этом проходе не выполнялись.

## 8. Вердикт

**FAIL** — обязательные проверки closeout выполнены не полностью: Итерации B, C (тесты), D (тест) отсутствуют. При этом падения полной регрессии **доказанно не связаны со Stage 2.2.1** (§1): файл не изменялся, причина — жёсткий таймаут теста под параллельной нагрузкой, подтверждено предыдущими отчётами репозитория. Приёмка Stage 2.2.1 владельцем **не объявляется**.
