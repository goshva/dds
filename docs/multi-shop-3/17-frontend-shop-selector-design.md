# FE-0 — Frontend Shop Selector: preflight и контракт

**Дата:** 2026-11-30 · **Branch:** `feature/multi-shop-2-extraction` · **Исходный HEAD:** `71bd8851bce1f54c9e70d279d1fbf8a4204de70c`
**Рабочее дерево:** чистое (`git status --short` — пусто; локальные правки D.11.2b отсутствуют → были опубликованы внешней автоматизацией вне моего участия)
**Статус этапа:** FE-0 = PREFLIGHT COMPLETE · реализация FE-1…FE-5.1 не начата

## 1. Фактическое состояние frontend (read-only)

| Файл | Строк | Установленный факт |
|---|---:|---|
| `src/web/routing.ts` | 195 | `parseHash(hash)` (стр. 52) делает `raw.split("/")` (стр. 54) — **query не отделяется** от path; `segmentCount` считается по всем частям; `normalizeForecastParams` требует `segmentCount === 3`; `forecastHref(mode, horizon)` (стр. 111) **не принимает shop** |
| `src/web/api/client.ts` | 88 | `get()` (стр. 29): `if (!response.ok) throw new ApiClientError("HTTP_"+status)` (стр. 40) — **`not_available`-envelope и `meta.reason` теряются**; затем `INVALID_JSON` (46), `INVALID_RESPONSE` (49), `TIMEOUT` (53), `NETWORK_ERROR` (54) |
| `src/web/components/shell.ts` | 66 | `TopbarProps { shopNo: string; … }` (стр. 7–9); `topbar()` (38) рендерит `Магазин ${escapeHtml(props.shopNo)}` внутри `.ds-row.ds-topbar-meta` (45–46) — **блок скрывается на ≤560 px** |
| `src/web/app-render.ts` | **205** | жёсткая передача `shopNo: "7745"` (стр. 51). Файл **уже превышает лимит 200** (наследственное состояние) — в рамках FE его нельзя увеличивать |
| `src/web/main.ts` | 24 | точки входа; логики Shop Selector нет |
| `src/web/app-events.ts` | 31 | делегирование событий |
| `src/web/components/index.ts` | 8 | реэкспорт компонентов |
| `src/web/styles/components.css` / `responsive.css` | 50 / 29 | design tokens и адаптив |
| `vite.config.ts` | — | proxy есть для `/api/health` (стр. 18) и `/api/v1` (стр. 19) → `http://127.0.0.1:8787`; **`/api/multi-shop` не проксируется** |
| `tests/web/*` | 13 файлов | тестов Shop Selector/Lookup/Context пока нет |

Backend (для справки, не изменяется): `GET /api/multi-shop/shops/:shopNo` → 200 `SHOP_FOUND` / 400 `INVALID_SHOPNO` / 404 `UNKNOWN_SHOP` / 503 `SOURCE_UNAVAILABLE` (реализация PATCH D, отчёт `15-…md`).

## 2. Контракт Shop Selector (зафиксирован)

| Элемент | Решение |
|---|---|
| Вид контроля | поле ввода ShopNo + кнопка «Проверить и выбрать» (dropdown/каталог не создаётся) |
| Значение | **строка** (никаких `parseInt`/`Number`, ведущие нули значимы) |
| Формат | 3–6 цифр (локальная предпроверка); окончательное решение — backend |
| Verification | `GET /api/multi-shop/shops/:shopNo` с `encodeURIComponent` |
| 200 `SHOP_FOUND` | FOUND (выбор применяется) |
| 400 `INVALID_SHOPNO` | INVALID |
| 404 `UNKNOWN_SHOP` | NOT_FOUND |
| 503 `SOURCE_UNAVAILABLE` | UNAVAILABLE |
| битый JSON / нет сети / timeout | ERROR |
| Default | `7745` (обратная совместимость) |
| URL | `#<route>?shop=<ShopNo>` (query внутри hash, **не** сегмент route) |
| Storage | `localStorage`, ключ `dss.selectedShopNo`; пишется только успешно проверенный ShopNo |
| Приоритет восстановления | URL → storage → `7745`; явно неверный `shop` в URL **не** подменяется; неизвестный магазин **не** подменяется на 7745 |
| Состояние из storage | показывается как `NOT_CHECKED` до явной повторной проверки; автозапросов на рендер/навигацию нет |

## 3. Обязательные технические правки (по фактам preflight)

1. **`parseHash`**: отделять query от path **до** `split("/")`; `segmentCount` считать только по path; сохранить строгость Forecast (`segmentCount === 3`), отклонение пустых/лишних сегментов и работу старых маршрутов без `shop`.
2. **`forecastHref(mode, horizon, shopNo?)`** и все построители ссылок (sidebar, Overview, History, Quality, Provenance, Forecast, Forecast Quality/Diagnostics, Replay/Shadow, horizon, применение/сброс периода) — сохраняют текущий `shop`.
3. **Новый узкий клиент `src/web/api/shop-lookup.ts`**: читает `not_available`-envelope **до** проверки `response.ok`, извлекает `meta.reason`, возвращает типизированный результат; обычный `ApiClient.get()` остаётся строгим и не ослабляется.
4. **Vite proxy**: добавить `"/api/multi-shop": { target: "http://127.0.0.1:8787", changeOrigin: false }`.
5. **Topbar**: отдельный слот (не внутри `.ds-topbar-meta`), чтобы селектор был виден на 360/390 px; `app-render.ts` передаёт ShopNo из контекста вместо литерала `"7745"` **без роста файла сверх текущих 205 строк** (при необходимости вынести dispatch в отдельный модуль).
6. **Гонки**: монотонный generation-token для проверки магазина (поздний ответ старого ShopNo не меняет selection/URL/storage); `renderRequestSeq` сохраняет прежнюю роль.
7. **Кэш**: включить ShopNo в ключ, сбрасывать кэш/индекс страницы при успешной смене магазина. **Точное расположение кэша в коде на FE-0 не подтверждено** (`main.ts` — 24 строки, в нём `historyCache`/`historyPageKey` не найдены) → на FE-4 первым шагом установить фактического владельца кэша и не дублировать логику.

## 4. Ключевое ограничение backend (зафиксировано)

Существующие `/api/v1/*` read-endpoints **не принимают `shopNo`** и читают данные `7745`.

**Наличие успешного Lookup не означает, что история, прогнозы и аналитика выбранного магазина готовы.**

До появления shop-scoped read-models:
- для `7745` — прежнее поведение без изменений;
- для любого другого найденного магазина — **не** запрашивать старые `/api/v1/*` для отображения его данных, **не** показывать данные 7745 под другим номером, показывать состояние `READ_MODEL_NOT_READY` без нулей и фиктивных графиков;
- `SHOP_FOUND` не выдавать за `HISTORY_READY`/`FORECAST_READY`;
- контракты `/api/v1/*` в этой задаче не менять.

Полное переключение read-models на разные магазины — отдельная backend-задача **Data Isolation** (catalog/capabilities + `shopNo` в девяти read-маршрутах + shop-scoped источники). В рамках FE она не реализуется.

## 5. Каталог магазинов — зависимость, а не заглушка

`GET /api/v1/shops` отсутствует; Lookup возвращает только факт существования. Если потребуется dropdown, **статический список во frontend не создаётся** — фиксируется зависимость «нужен backend-контракт каталога» и работа останавливается до решения владельца.

## 6. План этапов (с проверкой после каждого)

| Этап | Результат | Ключевые файлы |
|---|---|---|
| FE-1 | `shop-context.ts` (100–160 строк) + `tests/web/shop-context.test.ts` (11 сценариев) | новый модуль, `routing.ts` (parseHash/forecastHref) |
| FE-2 | `src/web/api/shop-lookup.ts` + proxy + `tests/web/shop-lookup.test.ts` | client-модуль, `vite.config.ts` |
| FE-3 | `src/web/components/shop-selector.ts` (7 состояний, a11y, экранирование) | компонент, `components/index.ts` |
| FE-4 | интеграция в Topbar + делегирование событий + race-token + кэш по ShopNo | `shell.ts`, `app-render.ts`, `app-events.ts`, `main.ts`, CSS |
| FE-4.1 | `READ_MODEL_NOT_READY` для не-7745, запрет cross-shop данных | рендер/страницы |
| FE-5 | матрица F-01…F-10, A-01…A-10, R-01…R-05, S-01…S-05 | `tests/web/**` |
| FE-5.1 | визуальная приёмка 1440/1280/1024/768/390/360 | `18-…-acceptance.md` |

Проверки каждого этапа: `bun test tests/web`, `bunx tsc --noEmit`, `bun run ui:build`, `git diff --check`, лимит 200 строк. Полный `bun test` — только с отдельным разрешением. Визуальная проверка в браузере в этой сессии **не выполнялась** → `RESPONSIVE UI = NOT VERIFIED`.

## 7. Риски, зафиксированные на FE-0

1. `app-render.ts` — 205 строк (уже >200): любое добавление требует выноса кода в отдельный модуль.
2. `routing.ts` — 195 строк: правка `parseHash` + `forecastHref` почти исчерпает лимит → вероятен вынос hash-разбора в отдельный модуль.
3. Расположение history-кэша не подтверждено.
4. `/api/multi-shop` пока не проксируется Vite.
5. `.ds-topbar-meta` скрывается на мобильных — селектор нельзя размещать только там.
