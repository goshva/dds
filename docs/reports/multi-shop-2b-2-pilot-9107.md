# MULTI-SHOP-2B.2 — PILOT 9107 (новый пилот)

**Дата:** 2026-11-30 · **HEAD:** `e9b5c0229394eb682dc7e25ae33fa708f8fb273e`
**Режим:** controlled pilot. **Результат: `BLOCKED` — `SOURCE_UNAVAILABLE` (auth timeout).**

---

## 1. Параметры

| Параметр | Значение |
|---|---|
| ShopNo | `9107` |
| Название | не указано (не выдумывалось) |
| Роль | первый новый пилот |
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

Наличие магазина `9107` в источнике **не подтверждено и не опровергнуто**. `UNKNOWN_SHOP` не возвращался.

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
- Дневные значения `qty_orders_delivered` для 9107 не получены.
- `9108` (Stage 2A) остаётся отдельным техническим reference и в новый пилот не входит.
- Семантика метрики остаётся `PROVISIONAL`; прогноз запрещён.
