# MULTI-SHOP-2B.2 — PILOT 7745 (Млсфилм, контрольный магазин)

**Дата:** 2026-11-30 · **HEAD:** `e9b5c0229394eb682dc7e25ae33fa708f8fb273e`
**Режим:** controlled pilot. **Результат: `BLOCKED` — `SOURCE_UNAVAILABLE` (auth timeout).**

---

## 1. Параметры

| Параметр | Значение |
|---|---|
| ShopNo | `7745` |
| Название | Млсфилм |
| Роль | контрольный магазин, регрессия |
| Dataset | `3035` |
| Saved Metric | `qty_orders_delivered` |
| Time field / grain | `date_supply` / `P1D` |
| Период | `2026-11-23 … 2026-11-30` (верхняя граница исключительная) |
| Режим | read-only lookup/preflight + один Extraction Job |

---

## 2. Lookup

**Не выполнен.** `createShopLookupService().lookup("7745")` не получил сессию: `POST /api/v1/security/login` завершился timeout/abort.

- `SqlLabClient.login()` → `The operation was aborted.`
- `SupersetClient.login()` → `Network error after 5 retries: The operation was aborted.`
- TCP 443 до `superset.svc.vkusvill.ru` (10.210.254.19) — **доступен**; DNS разрешается.
- HTTPS-проба (`curl`) → клиентская TLS-ошибка окружения (`schannel: SEC_E_NO_CREDENTIALS`).

Lookup **не** вернул `UNKNOWN_SHOP`: магазин не проверялся из-за недоступности источника.

## 3. Доступность источника

`SOURCE_UNAVAILABLE` (аутентификация). Preflight не выполнялся.

## 4. Доступность Saved Metric

Не проверена live. Реестр метрики и mock-тесты подтверждают корректность запроса, но реальный ответ источника не получен.

## 5. Extraction Job

| Параметр | Значение |
|---|---|
| Job создан | **нет** |
| `runId` | — |
| Страниц | 0 |
| Наблюдений | 0 |
| min/max дата | — |
| Пропущенные дни | — |
| Дубликаты | — |
| NULL | — |
| `foreignRecords` | — |
| Статус Job | — |
| Quality | — |
| Snapshot / configVersion | — |

## 6. Запись данных

Записей в `shop_metric_observations` и `extraction_jobs` **нет** (`pilot-2b2-*` = 0). Canonical CSV 7745, shadow и legacy-таблицы не изменялись.

## 7. Ограничения и причина остановки

- Причина: `SOURCE_UNAVAILABLE` — auth timeout при доступном TCP.
- Бесконтрольные повторы не выполнялись: остановка после встроенной retry-политики клиента.
- Регрессионное сравнение с canonical CSV (эталон `2026-11-23 = 1545`) **не выполнено**.
- Семантика метрики остаётся `PROVISIONAL`; `forecastReadiness = FORECAST_DISABLED`.
