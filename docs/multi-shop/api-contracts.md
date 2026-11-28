# MULTI-SHOP-1 / Gate B — API-контракты

**Режим:** проектирование; API не изменялся · **HEAD:** `6d4e736`

---

## 1. Каталог магазинов

```http
GET /api/v1/shops
```

Ответ — существующий envelope проекта:

```json
{
  "status": "ok",
  "data": {
    "shopNo": "7745",
    "shops": [
      {
        "shopNo": "7745",
        "name": "Магазин 7745",
        "enabled": true,
        "sourceStatus": "AVAILABLE",
        "dataStatus": "CONFIRMED",
        "metricStatus": "PROVISIONAL",
        "historyStatus": "READY_WITH_LIMITATIONS",
        "forecastStatus": "SHADOW_AVAILABLE",
        "capabilities": { "canViewOverview": true, "canViewHistory": true, "canViewForecasts": true, "canViewReconciliation": true, "canRunShadow": true, "canRunReplay": true },
        "limitations": ["семантика метрики PROVISIONAL", "production-readiness модели не подтверждена"]
      },
      {
        "shopNo": "9108",
        "name": "Магазин 9108",
        "enabled": true,
        "sourceStatus": "AVAILABLE",
        "dataStatus": "CONFIRMED",
        "metricStatus": "NOT_CONFIRMED",
        "historyStatus": "NOT_READY",
        "forecastStatus": "DISABLED",
        "capabilities": { "canViewOverview": false, "canViewHistory": false, "canViewForecasts": false, "canViewReconciliation": false, "canRunShadow": false, "canRunReplay": false },
        "limitations": ["целевая метрика qty_orders_delivered отсутствует", "дневная гранулярность не подтверждена"]
      }
    ]
  },
  "meta": { "generatedAt": "…", "source": "shop_catalog", "readOnly": true }
}
```

Требования: read-only; без путей файловой системы; без секретов; capabilities вычисляются backend'ом на основании профилей, а не названий магазинов.

**Инвариант каталога:** магазин, у которого нет подтверждённой метрики, не получает `canViewHistory/canViewForecasts`; магазин без shadow-каталога не получает `canViewReconciliation`.

## 2. Передача `shopNo`: сравнение вариантов

| Критерий | A. Query-параметр `?shopNo=7745` | B. Path-сегмент `/api/v1/shops/7745/overview` |
|---|---|---|
| Изменения маршрутов | минимальные (добавить чтение query) | 9 маршрутов переписываются |
| Совместимость 7745 | полная: без параметра поведение прежнее | старые URL ломаются или требуют алиасов |
| Кэширование/логирование | простое | требует нормализации пути |
| OpenAPI/документация | параметр в одном месте | дублирование путей |
| Валидация | единая функция `parseShopNo(query.shopNo)` | своя для каждого пути |
| Риск ошибок | низкий | средний (больше точек изменения) |

**Решение: вариант A** — query-параметр `shopNo`, валидируемый из курируемого каталога. Магазин никогда не берётся из произвольного пользовательского ввода: значение сверяется с каталогом, после чего используется для выбора профиля и путей.

Изменяемые маршруты (все — с `shopNo`): `/api/v1/overview`, `/api/v1/history`, `/api/v1/history/coverage`, `/api/v1/shadow/forecasts`, `/api/v1/shadow/reconciliations`, `/api/v1/shadow/monitor`, `/api/v1/forecasts`, `/api/v1/forecasts/quality`, `/api/v1/forecasts/errors`. `/api/health` остаётся инфраструктурным (без магазина).

## 3. Обратная совместимость

1. Отсутствие `shopNo` → магазин 7745 (default), в `meta` добавляется `shopNo: "7745"` и признак `shopDefaulted: true`.
2. Ответы для 7745 не меняют состав полей и значения (проверяется regression-этапом 3).
3. Новые поля `meta.shopNo`/`meta.shopDefaulted` — аддитивные, не ломают существующий frontend.
4. Параметр `shopNo` документируется как основной; default помечается как временный (депрекация после появления селектора).
5. Неизвестный магазин **никогда** не подменяется 7745: возвращается ошибка `UNKNOWN_SHOP`.

## 4. Единые ошибки

| Код | Когда | HTTP | Форма ответа |
|---|---|---|---|
| `UNKNOWN_SHOP` | `shopNo` отсутствует в каталоге | 400 | `error` envelope |
| `SHOP_DISABLED` | `enabled: false` | 409 | `error` |
| `SOURCE_NOT_AVAILABLE` | источник магазина недоступен | 503 | `not_available` |
| `HISTORY_NOT_READY` | нет canonical-ряда/дневной истории | 200 | `not_available` |
| `METRIC_NOT_CONFIRMED` | метрика не подтверждена владельцем | 200 | `not_available` |
| `FORECAST_NOT_AVAILABLE` | нет профиль прогноза | 200 | `not_available` |
| `INVALID_SHOP_CONTEXT` | конфликт контекста (например, shop не согласован с snapshot) | 400 | `error` |

Правила: сохраняется существующая модель `ok | not_available | error`; отсутствие функциональности **не** превращается в `ok` с нулями; `null ≠ 0`; ошибки не раскрывают пути файловой системы.

## 5. Примеры ответов для неподготовленных магазинов

- `GET /api/v1/history?shopNo=9108` → `not_available`, `meta.reason = "HISTORY_NOT_READY"` (в `meta.shopNo = "9108"`).
- `GET /api/v1/forecasts?shopNo=8889&mode=shadow&horizon=1` → `not_available`, `meta.reason = "FORECAST_NOT_AVAILABLE"`.
- `GET /api/v1/shadow/reconciliations?shopNo=9108` → `not_available`, `meta.reason = "METRIC_NOT_CONFIRMED"` (сверок без подтверждённой метрики нет).

## 6. Совместимость с текущим frontend

Frontend продолжает работать без изменений при отсутствии `shopNo`; после Gate D добавляет параметр ко всем запросам. API-контракт не требует изменений в клиенте, кроме передачи параметра и отображения `meta.shopNo`.
