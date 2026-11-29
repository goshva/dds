# MULTI-SHOP-3 / Этап 2.3 — единая идентичность магазина и фильтрация по источнику

**Дата:** 2026-11-29 · **Branch:** `feature/multi-shop-2-extraction` · **HEAD:** `0bd7e54ddcb445fe7d02969a03b2dfbfc888fc1a` (= базовая область задания) · **Рабочее дерево: чистое (0 / 0 / 0)** · **Статус: Итерация 0 выполнена, Итерации 1–9 НЕ начаты**

---

## 1. Итерация 0 — Baseline (FACT)

| Пункт | Значение |
|---|---|
| branch | `feature/multi-shop-2-extraction` |
| HEAD | `0bd7e54ddcb445fe7d02969a03b2dfbfc888fc1a` («multi shop») — совпадает с указанным в задании |
| working tree | чистое: staged 0, unstaged 0, untracked 0 |
| **TypeScript** | **КРАСНЫЙ**: 7 ошибок, все в тестовых файлах — `invalidOrRejectedRows` отсутствует в тестовых дублях адаптера, `expectedHashes` отсутствует в вызовах `verifyStorage`, сигнатура тестового `fetch` не совпадает с интерфейсом |
| tests (профильные) | **25 pass / 7 fail** (`multi-shop-jobs.test.ts`, `multi-shop-jobs-hardening.test.ts`, `multi-shop-jobs-verification.test.ts`) |
| files >200 lines (модуль) | нет: `jobs-store.ts` 189, `jobs-runner.ts` 181, `superset-adapter.ts` 196, `extraction-api.ts` 121, `jobs-schema.ts` 82, `index.ts` 32. Вне модуля исторически много крупных файлов (`src/forecasting/**`, `src/phase1-*`, `src/web/app-render.ts` 205) — вне области этапа |
| existing shopNo validation | `extraction-api.ts:14` `SHOP_RE = /^\d{3,6}$/`; `extraction-api.ts:30` проверка в `validateJobInput` |
| existing shopNo filters | `periodFilters()` в `superset-adapter.ts` формирует `{ col: "shopno", op: "IN", val: [input.shopNo] }` (строка) |
| existing dataset profile | единый глобальный `SHOP_FIELD = "shopno"`, `TIME_FIELD = "date_order"`, `datasetId` по умолчанию 3035 — **не вынесено в профиль источника** |
| confirmed source field type | `shopno: Nullable(Int32)` для dataset 3035 (исторический подтверждённый факт; в этом проходе Superset не опрашивался) |
| unresolved Stage 2.2.1 defects | (1) красный tsc и 7 падающих тестов (тестовые дубли не обновлены); (2) счётчики retry не разделены по runId; (3) негативные тесты A3/B4/C3/D3 не написаны; (4) 5 падений `catalog.sqlite is never written` не исследованы |

## 2. Что найдено по предмету этапа 2.3 (FACT)

- Единого модуля идентичности магазина **нет**: нормализация выполняется регулярным выражением в API-слое, сравнение — в адаптере через `String(row[SHOP_FIELD]) !== input.shopNo && row[SHOP_FIELD] !== Number(input.shopNo)` (два конкурирующих способа сравнения — как раз то, что запрещает ТЗ).
- `matchesShopNo`, `normalizeShopNo`, `toSourceShopNo`, `buildShopFilter`, `buildPeriodFilter`, `ShopSourceProfile` — **отсутствуют**.
- Endpoint `GET /api/multi-shop/shops/:shopNo` — **отсутствует**.
- `createJobExclusive()` уже реализован (атомарный допуск одного активного задания) — Итерация 4 частично закрыта предыдущим этапом.
- Разделение HTTP-статусов (400/404/409/502/503) — **не реализовано**: API использует `not_available` с кодом и статусом 400/409.
- `data/**` — 0 изменений; `.env` не изменялся (mtime 2026-11-21 00:32); старый extractor в diff отсутствует.

## 3. Блокирующее условие для продолжения

ТЗ этапа 2.3 прямо требует: «Если тесты красные, исправлять текущую итерацию, а не двигаться дальше» и «Stage 2.2.1 остаётся непринятым; Stage 2.3 не должен обходить или маскировать его ошибки». Текущее дерево **красное** (tsc 7 ошибок, 7 падающих тестов профиля), поэтому переход к Итерациям 1–9 без решения владельца означал бы работу поверх незавершённого этапа.

## 4. Требуется решение владельца

1. **Вариант A (рекомендуется):** сначала закрыть хвост этапа 2.2.1 — механически обновить тестовые дубли (`invalidOrRejectedRows`, сигнатура `fetch`) и вызовы `verifyStorage` (передать `expectedHashes`, рассчитанные через `observationHash`), доведя tsc до 0 и профильные тесты до зелёного; затем продолжать 2.3 с чистым baseline.
2. **Вариант B:** продолжать 2.3 (идентичность, профиль источника, единый фильтр, GET endpoint) поверх красного дерева, с обязательным исправлением тестов в конце — риск смешивания дефектов двух этапов.
3. **Вариант C:** зафиксировать этап 2.3 как `BLOCKED` до отдельной приёмки 2.2.1.

## 5. Git и безопасность

```
HEAD: 0bd7e54ddcb445fe7d02969a03b2dfbfc888fc1a   branch: feature/multi-shop-2-extraction
staged 0 · unstaged 0 · untracked 0
```
Реальные запросы к Superset не выполнялись, SQLLab не использовался, выгрузки не запускались, `.env` и `data/**` не изменялись, старый extractor не затрагивался, commit/push/merge/rebase не выполнялись.

## 6. Вердикт по итерации 0

**BASELINE ЗАФИКСИРОВАН; STATUS: FAIL (красный baseline).** Итерации 1–9 не начаты: ни один пункт критериев приёмки этапа 2.3 не выполнен, объявлять PASS нечего.
