# MULTI-SHOP-1 / Gate B — тестовая матрица

**Режим:** проектирование · **HEAD:** `6d4e736`

---

## 1. Каталог

| # | Кейс | Ожидание |
|---|---|---|
| C-1 | `GET /api/v1/shops` | `ok`, три магазина 7745/9108/8889 |
| C-2 | 7745 в каталоге | `sourceStatus=AVAILABLE`, `forecastStatus=SHADOW_AVAILABLE` |
| C-3 | 9108 в каталоге | `dataStatus=CONFIRMED`, `metricStatus=NOT_CONFIRMED`, `forecastStatus=DISABLED` |
| C-4 | 8889 в каталоге | то же, что 9108; limitations про гранулярность |
| C-5 | неизвестный `shopNo=0000` | `error`, код `UNKNOWN_SHOP`, HTTP 400 |
| C-6 | `enabled=false` | `error`, код `SHOP_DISABLED`, HTTP 409 |
| C-7 | каталог не содержит путей и секретов | в ответе нет `/`, `data/`, токенов |
| C-8 | capabilities не выводятся из названия магазина | маг. 9108 не имеет `canViewForecasts`, даже с похожим именем |

## 2. API

| # | Кейс | Ожидание |
|---|---|---|
| A-1 | `/api/v1/overview` без `shopNo` | поведение 7745, `meta.shopDefaulted=true` |
| A-2 | `/api/v1/history?shopNo=7745` | идентично A-1 по данным |
| A-3 | `shopNo=9108` для истории | `not_available`, `HISTORY_NOT_READY`, магазин в `meta.shopNo` |
| A-4 | `shopNo=8889` для прогноза | `not_available`, `FORECAST_NOT_AVAILABLE` |
| A-5 | `shopNo=9108` для сверок | `not_available`, `METRIC_NOT_CONFIRMED` |
| A-6 | неверный тип `shopNo=abc` | `error`, `INVALID_QUERY` (не 7745) |
| A-7 | отсутствующая метрика | не превращается в `0`; значение отсутствует |
| A-8 | все 9 маршрутов | принимают `shopNo`, сохраняют envelope |
| A-9 | `/api/health` | без изменений, без магазина |

## 3. Изоляция

| # | Кейс | Ожидание |
|---|---|---|
| I-1 | canonical 7745 vs 9108 | разные файлы, пересечений нет |
| I-2 | shadow 7745 vs 9108 | разные каталоги, кросс-чтение невозможно |
| I-3 | snapshot содержит `shopNo` | ID нового образца включает магазин |
| I-4 | reconciliation с чужим snapshot | отклоняется (`INVALID_SHOP_CONTEXT`) |
| I-5 | checksum одного магазина в ответе другого | невозможно; `meta.shopNo` подтверждает контекст |
| I-6 | manifest одного магазина | не влияет на проверки другого |
| I-7 | canonical-загрузчик | отвергает строки чужого `shop_no` (`DATA_SOURCE_CORRUPTED`) |

## 4. Frontend

| # | Кейс | Ожидание |
|---|---|---|
| F-1 | селектор меняет магазин | данные перезагружаются, шапка показывает выбранный магазин |
| F-2 | URL `#history/all?shop=9108` | прямой вход восстанавливает магазин |
| F-3 | `localStorage` после reload | выбранный магазин сохраняется |
| F-4 | переключение на Forecast | `mode`/`horizon` сохраняются (`#forecast/shadow/3`) |
| F-5 | устаревший ответ прошлого магазина | не перезаписывает DOM |
| F-6 | кэш страницы | не переиспользуется между магазинами |
| F-7 | 9108/8889 страницы History/Forecast | `NOT_READY`/`FORECAST_NOT_AVAILABLE`, без фиктивных графиков |
| F-8 | состояния | loading/empty/error/not_available различимы, без нулей вместо отсутствия |

## 5. Регрессия 7745

| # | Кейс | Ожидание |
|---|---|---|
| R-1 | `bun test tests/web tests/server` | полный набор зелёный |
| R-2 | `bunx tsc --noEmit` | 0 ошибок |
| R-3 | `bun run ui:build` | успешно |
| R-4 | ответы endpoint 7745 | состав и значения не изменились (только аддитивные `meta`) |
| R-5 | snapshot ID 7745 (старые записи) | читаются, трактуются как 7745, не пересчитываются |
| R-6 | `git diff --check`, PII gate | чисто |

## 6. Существующие тесты не ослабляются

Требование: любые новые проверки добавляются отдельно; изменение существующих assertions допускается только при доказанном изменении контракта (например, аддитивное `meta.shopNo`), без потери покрытия.
