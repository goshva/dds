# MULTI-SHOP-1 / Gate A.1 — разведка магазина 8464

**Дата:** 2026-11-28 · **HEAD:** `6d4e736` · **Branch:** `main` · **Сетевые запросы: выполнены (8, read-only)** · **Итоговый статус: `PARTIAL`**

---

## 1. Preflight (FACT)

| Проверка | Значение |
|---|---|
| HEAD / origin/main | `6d4e736` (совпадает) |
| Branch | `main` |
| staged / unstaged / untracked | 0 / 1 / 3 — пользовательские и прежние изменения не тронуты |
| `.env` | не изменялся (mtime `2026-11-21 00:32`); значения не выводились |
| Данные 7745 | canonical CSV 54 455 Б; `shadow/7745` — `forecasts.jsonl` 2 055 097 Б, `reconciliations.jsonl` 1 245 880 Б, `manifest.json` 498 Б, `shadow-monitor.json` 1 706 Б — **не изменялись** |
| Артефакты разведки | только `C:\Temp\shop-8464-probe.ts` и `C:\Temp\shop-8464-probe2.ts` — **вне репозитория** |

## 2. Аудит существующего скрипта (FACT, этап 1)

`src/check-darkstore-7745.ts` (206 строк) выполняет ≈6–7 запросов: login, GET metadata датасетов `3035`/`5454`, CSRF, POST `/api/v1/chart/data` (чарт **27050**, принадлежит 7745), POST `/api/v1/sqllab/execute/` (`databaseId 92`, `mart_mixed`, `limit 50`). Побочный эффект: `mkdirSync(OUT_DIR)` + `writeFileSync(OUT_DIR/darkstore_<N>_check.json)`. Циклов по датам и массовой выгрузки нет; SQLite не изменяется. Для 8464 скрипт непригоден (пишет файл и опрашивает чужой чарт), поэтому использовался отдельный пробник без записи на диск.

## 3. Выполненные запросы (FACT)

| № | Запрос | HTTP / результат |
|---|---|---|
| 1 | `SupersetClient.login` | **OK** |
| 2 | `GET /api/v1/dataset/3035` | **OK** — `mart_mixed.darkstore_time_click`, столбцов: 165; столбцы магазина: **`shopno`**, `cafebakery_shopno`, `is_returned_store` |
| 3 | `GET /api/v1/dataset/5454` | **OK** — `Report.Предфасовка 7745`, столбцов: 10; столбец магазина: **`shopno`** |
| 4 | `GET /api/v1/chart/?q=…8464…` (rison с `val`) | **HTTP 400** — `Not a valid rison schema 'value' is a required property` |
| 5 | `GET /api/v1/dataset/?q=…8464…` (rison с `val`) | **HTTP 400** — та же схема |
| 6 | повторный login (retry) | **OK** |
| 7 | `GET /api/v1/chart/?q=(filters:!((col:slice_name,opr:ctxt,val:8464)))` | **HTTP 400** — требуется ключ `value` |
| 8 | `GET /api/v1/dataset/?q=(filters:!((col:table_name,opr:ctxt,val:8464)))` | **HTTP 400** — требуется ключ `value` |

**Итого 8 запросов** (лимит согласования — 9), пауза ≥1,1 с между запросами, все — чтение; запись на диск отсутствует.

## 4. Что подтверждено, а что нет

**FACT:**

1. Доступ к Superset есть, авторизация проходит (login OK).
2. В подтверждённых датасетах присутствует столбец **`shopno`** (`mart_mixed.darkstore_time_click` и `Report.Предфасовка 7745`) — фильтрация по магазину технически возможна на уровне датасета.
3. Поиск по метаданным в этой версии Superset требует rison-фильтр с ключом **`value`** (вариант с `val` отклоняется HTTP 400).

**NOT_VERIFIED:**

1. Существование магазина **8464** в фактических данных — поиск по метаданным не выполнен успешно (4 запроса отклонены схемой), строк с `shopno = 8464` не получено.
2. Dataset/chart ID, соответствующие 8464.
3. Наличие метрики, эквивалентной `qty_orders_delivered`, и её семантика для 8464.
4. Доступный период и объём истории 8464.
5. Состояние `SQL_EXECUTION_ENABLED` — ключ в конфиге не прочитан (`NOT_READ`), поэтому SQL-проба **не выполнялась**.

**INFERENCE:** поскольку `shopno` есть в датасете `mart_mixed.darkstore_time_click` (165 столбцов, ClickHouse, db 92), проверка принадлежности строк магазину 8464 возможна одним read-only `SELECT` с обязательным фильтром `shopno` и `LIMIT 5`, если флаг SQL разрешён.

## 5. Ограничения и ошибки

| Ошибка/ограничение | Причина | Следствие |
|---|---|---|
| HTTP 400 на поиске чартов/датасетов | rison-схема этой версии требует `value`, а не `val` | поиск по 8464 не завершён |
| SQL-проба не выполнена | флаг `SQL_EXECUTION_ENABLED` не прочитан (имя поля в `Config` иное) | принадлежность строк 8464 не подтверждена |
| Лимит 9 запросов | согласование Gate A.1 | после 8 запросов дальнейшие пробы остановлены |
| Массовая выгрузка, canonical CSV, shadow JSONL | запрещены | не выполнялись |

## 6. Итоговый статус

**`PARTIAL`** — магазин обнаружен не был, но и опровергнут быть не может: поиск по метаданным отклонён схемой запроса, а SQL-проба не запускалась. Доступ к Superset подтверждён, структура для фильтрации по магазину (`shopno`) существует.

**Минимальный следующий шаг (требует отдельного согласования, 2–3 запроса):**

1. `GET /api/v1/chart/?q=(filters:!((col:slice_name,opr:ctxt,value:8464)))` и `GET /api/v1/dataset/?q=(filters:!((col:table_name,opr:ctxt,value:8464)))` — исправленная rison-схема;
2. при подтверждённом имени флага SQL — один read-only `SELECT shopno, count() FROM mart_mixed.darkstore_time_click WHERE shopno IN ('8464', 8464) GROUP BY shopno LIMIT 5`.

## 7. Git

```
HEAD: 6d4e736 (без изменений)   branch: main   origin/main: совпадает
staged 0 · unstaged 1 · untracked 3
```
Commit/push/staging не выполнялись; `.env`, SQLite, данные 7745 и shadow-файлы не изменялись; результаты разведки в репозиторий не записывались (пробники — в `C:\Temp`).
