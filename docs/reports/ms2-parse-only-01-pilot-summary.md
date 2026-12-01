# MS2-PARSE-ONLY-01 — PILOT SUMMARY

**Дата:** 2026-12-01 · **Ветка:** `feature/multi-shop-2-extraction` · **HEAD:** `58caa03889fb941658aaaf41db2c36aab91fcf19`
**Итог:** реализация парсера — **DONE** (145 тестов, tsc exit 0); live-пилот — **BLOCKED_BY_ENVIRONMENT**. Записей пилота нет.

---

## 1. Результаты по магазинам

| ShopNo | Название | Lookup | Источник | Job | Наблюдения | Статус |
|---|---|---|---|---|---|---|
| 7745 | Млсфилм | не выполнен | `SOURCE_UNAVAILABLE` | не создан | 0 | `BLOCKED` |
| 9107 | не указано | не выполнен | `SOURCE_UNAVAILABLE` | не создан | 0 | `BLOCKED` |
| 8889 | Камунарка | не выполнен | `SOURCE_UNAVAILABLE` | не создан | 0 | `BLOCKED` |
| 5818 | Олимпийская | не выполнен | `SOURCE_UNAVAILABLE` | не создан | 0 | `BLOCKED` |

Параметры: `qty_orders_delivered`, `date_supply`, `day/P1D`, период `2026-11-23 … 2026-11-30`, `pageSize=50`, `maxPages=2`.

---

## 2. Диагностика среды (evidence)

| Проверка | Результат |
|---|---|
| Общий egress `https://example.com/` | **HTTP 200** (202 мс) |
| Общий egress `https://api.github.com/` | **HTTP 200** (185 мс) |
| TCP 443 `superset.svc.vkusvill.ru` (10.210.254.19) | доступен |
| `fetch("https://superset.svc.vkusvill.ru/")` | **timeout 20 с и 60 с** |
| `defaultTransport.authenticate()` → `POST /api/v1/security/login` | timeout/abort (5 попыток) |
| Proxy-переменные (`HTTP(S)_PROXY`, `ALL_PROXY`) | не заданы |
| Git Bash (`bash.exe`) в песочнице | не запускается (`NtCreateDirectoryObject … 0xC0000022`) |
| Jobs `parse-*` в БД | **0** |
| Строк в `shop_metric_observations` | **0** |

Общий интернет доступен, но конкретный хост Superset по HTTPS из среды агента недоступен. Владелец подтвердил HTTP 200 из своей среды (раздел 2.1 задания); следовательно, ограничение относится к сетевому пути агентской песочницы, а не к коду.

---

## 3. Состояние данных

| Таблица | Строк |
|---|---:|
| `daily_metrics` | 6 881 (не изменено) |
| `raw_extractions` | 8 |
| `shops` | 1 |
| `extraction_jobs` (`parse-*`) | 0 |
| `shop_metric_observations` | 0 |

Аддитивная миграция применена: `shop_metric_observations.source_ts_ms`, `date_source`. Legacy-данные не изменялись.

---

## 4. Критерии приёмки

| Блок | Критерий | Статус |
|---|---|---|
| A | Авторизация через `defaultTransport`, Dataset 3035, Chart API | ⛔ блокировано средой |
| B | `shopNo` определяет выборку; разбор timestamp; fail-closed; без повторной агрегации; NULL = NULL | ✅ (тесты) |
| C | Изоляция: чужие записи не проходят, магазины не смешиваются, `shop_no` сохранён | ✅ (тесты) |
| D | Сохранение в `shop_metric_observations`; полнота, дубли, диапазон, hash set; доступ через API | ✅ (тесты) |
| E | Пилот: 7745 — 7 наблюдений; 9107/8889/5818 — отдельные результаты | ⛔ блокировано средой |
| F | Прогнозирование не запускается; контракты не изменены; `forecastEligible=false` | ✅ |

---

## 5. Требуется от владельца

1. Запустить пилот из среды с доступом к `superset.svc.vkusvill.ru` (как при проверке раздела 2.1), либо
2. Предоставить агенту рабочий сетевой путь (proxy/CA/client-cert) к этому хосту.

Команда для повторного запуска (после восстановления доступа):

```bash
bun run <pilot-script>.ts   # shopNo: 7745 → 9107 → 8889 → 5818
```

---

## 6. Подтверждение

- Прогнозирование **не реализовывалось и не запускалось**; `src/forecasting/**` не изменялся.
- Legacy `/api/v1/*`, canonical CSV 7745 и shadow не изменялись.
- Семантика `qty_orders_delivered` — `PROVISIONAL`; `forecastEligible=false`; `canonicalOperation=NONE`; `timezoneStatus=ASSUMED`.
- Массовая выгрузка и SQL Lab не запускались.
