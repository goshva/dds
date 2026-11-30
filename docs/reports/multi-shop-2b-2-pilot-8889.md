# MULTI-SHOP-2B.2 — PILOT 8889 (Камунарка)

**Дата:** 2026-11-30 · **HEAD:** `e9b5c0229394eb682dc7e25ae33fa708f8fb273e`
**Режим:** controlled pilot. **Результат: `BLOCKED` — `SOURCE_UNAVAILABLE` (auth timeout).**

---

## 1. Параметры

| Параметр | Значение |
|---|---|
| ShopNo | `8889` |
| Название | Камунарка |
| Роль | второй новый пилот |
| Dataset | `3035` |
| Saved Metric | `qty_orders_delivered` |
| Time field / grain | `date_supply` / `P1D` |
| Период | `2026-11-23 … 2026-11-30` (исключительная верхняя граница) |

---

## 2. Lookup

**Не выполнен.** Аутентификация источника недоступна: `POST /api/v1/security/login` → timeout/abort.

- `SqlLabClient.login()` → `The operation was aborted.`
- `SupersetClient.login()` → `Network error after 5 retries: The operation was aborted.`
- TCP 443 доступен; HTTPS-проба завершается клиентской TLS-ошибкой окружения.

Наличие магазина `8889` в источнике не подтверждено и не опровергнуто; `UNKNOWN_SHOP` не возвращался.

## 3. Доступность источника

`SOURCE_UNAVAILABLE` (аутентификация). Preflight не выполнялся.

## 4. Доступность Saved Metric

Не проверена live (источник недоступен).

## 5. Extraction Job

| Параметр | Значение |
|---|---|
| Job создан | **нет** |
| `runId` | — |
| Страниц / наблюдений | 0 / 0 |
| min/max дата, пропуски, дубликаты, NULL, `foreignRecords` | — |
| Статус Job / Quality / snapshot | — |

## 6. Запись данных

Записей нет. Существующие данные не изменялись.

## 7. Ограничения и причина остановки

- Причина: `SOURCE_UNAVAILABLE` — auth timeout.
- Ранее (Stage 1) для 8889 отмечалась внутрисуточная гранулярность; live-проверка `date_supply/P1D` не выполнена.
- Семантика метрики остаётся `PROVISIONAL`; прогноз запрещён.
