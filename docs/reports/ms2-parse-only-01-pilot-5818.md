# MS2-PARSE-ONLY-01 — PILOT 5818 (Олимпийская)

**Дата:** 2026-12-01 · **HEAD:** `58caa03889fb941658aaaf41db2c36aab91fcf19`
**Результат: `BLOCKED_BY_ENVIRONMENT`** — источник недоступен из среды агента.

---

## 1. Параметры

| Параметр | Значение |
|---|---|
| ShopNo | `5818` |
| Название | Олимпийская |
| Dataset | `3035` |
| Metric | `qty_orders_delivered` |
| Time field / grain | `date_supply` / `day` (P1D) |
| Период | `2026-11-23 … 2026-11-30` |
| pageSize / maxPages | `50` / `2` |

## 2. Ход выполнения

| Шаг | Результат |
|---|---|
| Lookup | **не выполнен** (`SOURCE_UNAVAILABLE`) |
| Preflight | не выполнен |
| Extraction Job | **не создан** |
| Наблюдения | **0** |
| Запись в SQLite | нет |

Наличие магазина `5818` в источнике не подтверждено и не опровергнуто.

## 3. Ограничения

- Причина: HTTPS-запросы к `superset.svc.vkusvill.ru` из среды агента не завершаются.
- Семантика метрики остаётся `PROVISIONAL`; прогноз — `FORECAST_DISABLED`.
