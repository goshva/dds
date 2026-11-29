# MULTI-SHOP-3 / Stage 2.2.1 — PATCH R1: отчёт (не завершён)

**Дата:** 2026-11-29 · **Ветка:** `feature/multi-shop-2-extraction` · **Начальный HEAD:** `cb595a00a2d7f82f4502c0d4e9ebc73def52e0e0` (совпал с ожидаемым, дерево было чистым) · **Изменения не закоммичены**
**Статус: FAIL (патч не завершён: реализация есть, обязательные тесты R/L/P/D2 отсутствуют)**

---

## A. Baseline

| Параметр | Значение |
|---|---|
| HEAD на старте | `cb595a00a2d7f82f4502c0d4e9ebc73def52e0e0` ✓ |
| branch | `feature/multi-shop-2-extraction` |
| working tree | чистое на старте |
| Файлы до патча | adapter 197, runner 188, store 198 |

## B. Retry Context (реализовано)

- Новый модуль `src/server/shops/retry-context.ts` (35 строк): `RetryCounters`, `RetryEvent`, `RetryContext`, `createRetryContext(runId, onRetry)`, `registerRetry()`, `countersSum()`; глобального состояния нет.
- `jobs-runner.ts` создаёт **один контекст на задание** в `execute(jobId)` и передаёт его и в `preflight`, и в `fetch` (`{ retryContext: context }`); локальные счётчики внутри адаптера удалены.
- Терминальные исходы проходят через `finalize(status, errorMessage?)`: идемпотентно (`finalized` флаг) сохраняет **ровно одну** сводку `retry_summary` и обновляет статус задания. Покрыты успех, `SOURCE_NOT_AVAILABLE`, `MIXED_DATA`, общий `FAILED`, `PARTIAL`, `NO_DATA`.
- `jobs-store.ts` (199 строк): `saveRetrySummary(runId, counters)` — в транзакции удаляет прежнюю запись `retry_summary` для runId и пишет новую (идемпотентность).

## C. Authentication (реализовано)

- Новый модуль `src/server/shops/superset-http.ts` (91 строка): `HttpTransport` с **явным `authenticate()`**, `callWithRetry(label, stage, context, …)`, `extractStatus()` (достаёт HTTP-статус из исключения, чтобы 401/403 не превращались в сетевую ошибку), `defaultTransport()` без скрытого login внутри `get/post`.
- `superset-adapter.ts` (157 строк) вызывает `ensureAuthenticated(context)` **один раз на контекст** (`context.authenticated`), повторы аутентификации учитываются как `loginRetries`; политика 429/500/502/503/504 и сетевых сбоев — повтор, 401/403 — без повторов, прочие — без повторов.

## D. Parallel isolation (частично)

Существующие тесты изоляции мигрированы на `retryContext` и проходят, но **отдельных тестов P1–P4 (один экземпляр адаптера, один транспорт, два параллельных runId, проверка quality по каждому runId) не написано** — требование HIGH B3 не закрыто тестами.

## E. SQLite concurrency D2 (не выполнено)

Тест двух независимых подключений к одному временному SQLite-файлу (`JobsStore A` + `JobsStore B`, `Promise.all(createJobExclusive)`, «successful creations = 1», «active jobs = 1», поведение `SQLITE_BUSY`) **не написан**. Режим транзакции Bun SQLite (наличие `BEGIN IMMEDIATE`) не проверялся. D2 PASS не заявляется.

## F. Regression (фактические результаты)

| Команда | Результат |
|---|---|
| `bunx tsc --noEmit` | **exit 0**, 0 ошибок |
| 6 профильных наборов (`multi-shop-jobs`, `-hardening`, `-verification`, `-retry-isolation`, `-storage-api`, `-concurrent-jobs`) | **51 pass / 0 fail** |
| `MULTI_SHOP_DISABLED=1 bun test tests/server` | **240 pass / 0 fail** |
| Лимит 200 строк | adapter 157, superset-http 91, retry-context 35, runner 198, store 199 ✓ |

## G. Изменённые файлы

| Файл | Строк | Назначение |
|---|---:|---|
| `src/server/shops/retry-context.ts` (новый) | 35 | единый контекст повторов на runId |
| `src/server/shops/superset-http.ts` (новый) | 91 | транспорт с явной стадией authentication + retry-wrapper |
| `src/server/shops/superset-adapter.ts` | 157 | использует контекст и стадии login/metadata/fetch |
| `src/server/shops/jobs-runner.ts` | 198 | один контекст на задание, идемпотентная финализация сводки |
| `src/server/shops/jobs-store.ts` | 199 | `saveRetrySummary()` (идемпотентно) |
| `tests/server/multi-shop-retry-isolation.test.ts` | — | миграция на `retryContext` |
| `tests/server/multi-shop-jobs-verification.test.ts` | — | миграция хелпера на `retryContext` |

## H. Safety

Живых запросов к Superset — 0; SQLLab — не использовался; реальных extraction — 0; `.env` не изменялся (mtime 2026-11-21 00:32); `data/**` — 0 изменений; старый extractor в diff отсутствует; новых зависимостей нет; commit/push/merge/rebase не выполнялись.

## Итог

**FAIL** — блокеры B1/B2 закрыты кодом (единый контекст на runId, отдельная стадия authentication, идемпотентная сводка), регрессия зелёная, но обязательные тесты R1–R5 (сохранение сводки в SQLite при успехе и при провале preflight), L1–L7 (учёт login-повторов), P1–P4 (параллельная изоляция на одном экземпляре) и D2 (два SQLite-подключения) **не написаны**. Приёмка патча не заявляется.
