# MULTI-SHOP-2B.2.1 — M3 HARDENING & PILOT RECOVERY

**Дата:** 2026-11-30 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD (до правок):** `f31fe9291e885ea211c5e56a4ba04f8382b1e014`
**Режим:** исправления реализации + тесты. Live-запросы **не выполнялись** (авторизация Superset недоступна).

**Статус:** четыре дефекта, найденные владельцем, исправлены; добавлены тесты. Live-пилот остаётся `BLOCKED`.

---

## 1. DEFECT 1 — Snapshot и хеширование

**Было:** `stableStringify` вызывал `JSON.stringify(value, Object.keys(value).sort())`. Список ключей-респондеров применялся и к вложенным объектам, поэтому `metricProfileVersions` и `queryParams` сериализовались как `{}`; `Object.freeze` замораживал только верхний уровень.

**Исправлено (`job-snapshot.ts`):**
- рекурсивная `stableStringify`: сортировка ключей на каждом уровне, поддержка массивов/`null`;
- `deepFreeze`: рекурсивная заморозка вложенных объектов и массивов; `deserializeSnapshot` также возвращает глубоко замороженный объект;
- `configVersion` теперь учитывает вложенные поля; `snapshotHash` — детерминированный хеш полного снимка.

**Доказательство:** снимки, отличающиеся только `queryParams.pageSize`, дают разные `configVersion` и `snapshotHash`; попытка изменить `snapshot.queryParams`, `snapshot.metricProfileIds`, `snapshot.metricProfileVersions` выбрасывает исключение.

---

## 2. DEFECT 2 — Идемпотентность

**Было:** snapshot получал `auto-${id}`, а в БД уходил `NULL`; индекс не был уникальным; повтор после `FAILED` не связывался с предыдущим заданием; проверка «существует/активно» была вне транзакции.

**Исправлено:**
- **Один ключ:** `idempotencyKey = parsed.idempotencyKey ?? auto-${id}` используется и в snapshot, и в БД (`extraction-api.ts`).
- **Уникальность:** частичный уникальный индекс `idx_jobs_idempotency ON extraction_jobs(idempotency_key) WHERE retry_of_job_id IS NULL` (`jobs-schema.ts`; старый не-уникальный индекс удаляется).
- **Атомарность:** новый метод `JobsStore.createJobIdempotent` в одной SQLite-транзакции возвращает `CREATED | REUSED | ACTIVE`:
  - `REUSED` — терминальный `SUCCESS/PARTIAL/NO_DATA`;
  - `ACTIVE` — задание выполняется (`409 JOB_ALREADY_ACTIVE`);
  - `CREATED` — новое задание; после терминального сбоя (`FAILED/CANCELLED/INTERRUPTED`) создаётся retry с `retry_of_job_id` предыдущего.
- **`retryOfJobId`** добавлен в `CreateJobInput`, `JobRecord`, `mapJob`, INSERT.
- **dataset только из профиля:** для Saved Metric источник берётся из `sourceProfileId` либо из активного профиля; `datasetId` из тела при расхождении → `INVALID_DATASET` (400). Произвольный dataset клиента выбрать нельзя.

**Доказательство:** `CREATED → ACTIVE → REUSED`; после `FAILED` создаётся retry с `retryOfJobId`; повторная вставка исходного ключа нарушает уникальный индекс; API-тест проверяет `INVALID_DATASET` и совпадение `snapshot.idempotencyKey === job.idempotencyKey`.

---

## 3. DEFECT 3 — Quality Gate и JobStatus

**Было:** итоговый статус зависел от наличия наблюдений, SQLite-верификации и пагинации; провал `duplicate_dates` не мешал `SUCCESS`.

**Исправлено (`jobs-runner-metric.ts`):** введён явный набор обязательных проверок:

| Проверка | Условие PASS |
|---|---|
| `counts_match` | `verify.countsMatch` |
| `row_balance` | `verify.balanceOk` |
| `hash_set` | `verify.hashSetMatches` |
| `time_bounds` | `verify.boundsWithinRange` |
| `duplicate_dates` | `droppedDuplicates === 0` |
| `timestamps_valid` | `invalidTimestamps === 0 && missingTimestamps === 0` |
| `pagination_complete` | `paginationComplete` |

Итоговый статус: `NO_DATA` (0 наблюдений) → иначе `FAILED` при любом провале обязательной проверки → иначе `SUCCESS`. Провалившиеся проверки фиксируются отдельной записью `mandatory_checks` и в событии задания.

**Доказательство:** `duplicate_dates FAIL` → `FAILED`; неполная пагинация → `FAILED`; валидный набор → `SUCCESS`.

---

## 4. DEFECT 4 — Временные метки при неподтверждённой таймзоне

**Было:** числовая метка (`epoch ms`) преобразовывалась в дату через `new Date(value).toISOString()`, т.е. с произвольным UTC-сдвигом при неподтверждённой таймзоне (D-3).

**Исправлено (`saved-metric-adapter.ts`):**
- `parseDailyBucket` для числа возвращает `{ date: null, tsMs: value, source: "epoch_ms_ambiguous" }` — без преобразования;
- при обнаружении такой метки `fetch` выбрасывает `SavedMetricTimestampError("AMBIGUOUS_TIMESTAMP")`; задание завершается `FAILED` с явной причиной (fail closed);
- строковая bucket-дата сохраняется как есть, без сдвига (`dateSource: "bucket_label"`).

**Доказательство:** числовые метки → `rejects.toThrow("AMBIGUOUS_TIMESTAMP")`; строковая bucket-дата сохраняется без UTC-сдвига и даёт стабильный `observationHash`.

---

## 5. Изменённые файлы

| Файл | Строк | Изменение |
|---|---:|---|
| `src/server/shops/job-snapshot.ts` | 108 | Рекурсивная сериализация, `deepFreeze`, хеш |
| `src/server/shops/jobs-store.ts` | 169 | `createJobIdempotent`, `retryOfJobId`, делегирование verify |
| `src/server/shops/jobs-storage-verify.ts` | 53 | **новый**: вынесенная сверка legacy-хранилища |
| `src/server/shops/jobs-schema.ts` | 112 | Частичный уникальный индекс идемпотентности |
| `src/server/shops/jobs-runner-metric.ts` | 77 | Обязательные quality-проверки → статус |
| `src/server/shops/saved-metric-adapter.ts` | 197 | Fail-closed на неоднозначную метку |
| `src/server/shops/jobs-runner.ts` | 194 | Лог провалившихся обязательных проверок |
| `src/server/shops/extraction-api.ts` | 190 | Единый ключ, атомарная идемпотентность, dataset из профиля |
| `src/server/shops/metric-observations.ts` | 113 | `dateSource` только `bucket_label` |
| `tests/server/multi-shop-saved-metric.test.ts` | — | Обновлён контракт метки |
| `tests/server/multi-shop-2b-2-1-hardening.test.ts` | — | **новый**: 12 тестов на четыре дефекта |

Все production-файлы контура ≤ 200 строк.

---

## 6. Проверки

| Проверка | Результат |
|---|---|
| `bunx tsc --noEmit` | **exit 0** |
| Новые hardening-тесты | **12 pass / 0 fail** |
| Saved-metric тесты (обновлённые) | **14 pass / 0 fail** |
| Регрессия M3 (15 файлов) | **132 pass / 0 fail** |
| Live-запросы Superset | **0** |
| Legacy `/api/v1/*`, canonical CSV 7745, shadow | не изменялись |

---

## 7. Ограничения и следующий шаг

- Live-пилот остаётся **BLOCKED**: `POST /api/v1/security/login` по-прежнему завершается timeout/abort; в `shop_metric_observations` — 0 строк.
- Требуется восстановление доступа к Superset (VPN, TLS-сертификаты, клиентская аутентификация, прокси) отдельным действием владельца.
- После восстановления доступа пилот повторяется строго в порядке **7745 → 9107 → 8889 → 5818**.
- Семантика `qty_orders_delivered` остаётся `PROVISIONAL`; прогноз — `FORECAST_DISABLED`.

**Stage 2B.3 не начинать.** Canonical Builder требует реальных наблюдений и принятого Quality Gate.
