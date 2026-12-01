# MS2-STAGE-0 — SECURITY CONTAINMENT & WORKSPACE BASELINE

**Дата:** 2026-12-01 · **Ветка:** `feature/multi-shop-2-extraction` · **Исходный HEAD:** `cdf0a2eac35e6fb7e372672f1a2d10ffcb6fbba9` (совпадает)
**Режим:** локальная проверка, очистка чувствительных артефактов, целевые SQLite-тесты. Новая бизнес-функциональность не реализовывалась.

**Итог:** чувствительные артефакты удалены из рабочего дерева; рабочая копия однозначно установлена; исправление `SQLITE_CANTOPEN` проверено 10 целевыми тестами; `tsc` — exit 0. Остаются два блокера: **ротация учётных данных не подтверждена** и **очистка Git-истории не выполнена**.

---

## 1. Результат проверки секретов

Просканировано **1187** отслеживаемых файлов; шаблонов-совпадений — 44. Отчёт содержит только путь, тип и статус (значения не выводились).

| Область | Находка | Оценка |
|---|---|---|
| `curl.txt` | password-assignment (2) | **реальный пароль** → файл удалён |
| `response.headers` | jwt-like (2), session-cookie (1), async-token (1) | **реальные токены/cookie** → файл удалён |
| `response.html` | совпадений нет | временный ответ авторизации → удалён |
| `_tmp_fetch9107.ts` | password-assignment (1), tls-bypass (1), hardcoded-ip (2) | **пароль + обход TLS + IP** → удалён |
| `_tmp_9107_daily.json` | совпадений нет | временная выгрузка магазина → удалена |
| `laststep.txt` | password-assignment (6), hardcoded-ip (2), host-header (1), access-token-value (1) | **секреты в открытом виде** → удалён, заменён санитизированным отчётом |
| `src/config.ts`, `src/superset.ts`, `src/phase1-6/client.ts`, `src/phase1-6-2/*`, `tools/*` | password/token-assignment | ссылки на `cfg.*`/`Bun.env.*`, не литералы — **безопасно** |
| `tools/redact-pii.test.ts` | bearer/authorization | тестовые фикстуры для редактора PII — **безопасно** |
| `src/phase1-audit.ts:304` | «literal password» | **ложное срабатывание**: строка режима `"username-password"` перед `: "bearer"` |
| `tools/fetch-darkstore-aggregates.security.test.ts:20` | literal PASSWORD | тестовая фикстура (fixture-like) — **безопасно** |
| `docs/reports/*`, `reports/phase-01-*` | hardcoded-ip | внутренний IP в документации (не секрет); pre-existing, не изменялось |

**Литеральных учётных данных в production-коде не обнаружено.** Реальные секреты содержались только в шести временных артефактах.

---

## 2. Удалённые файлы

| Файл | Тип риска |
|---|---|
| `curl.txt` | открытый пароль |
| `response.headers` | session cookie, async-token, JWT |
| `response.html` | временный ответ авторизации |
| `_tmp_fetch9107.ts` | пароль, обход TLS, hardcoded IP |
| `_tmp_9107_daily.json` | временная выгрузка данных магазина |
| `laststep.txt` | журнал с секретами |

Заменяющий документ: `docs/reports/ms2-laststep-sanitized.md`.
`.gitignore` дополнен правилами (`_tmp_*`, `laststep.txt`, `curl.txt`, `response.headers`, `response.html`); проверено `git check-ignore --no-index`.

---

## 3. Результат проверки Git-истории

| Файл | Коммит(ы) |
|---|---|
| `curl.txt`, `response.headers`, `response.html` | `fe0a067` (2026-12-01) |
| `_tmp_fetch9107.ts`, `_tmp_9107_daily.json`, `laststep.txt` | `cdf0a2e` (2026-12-01) |

Всего в ветке 94 коммита; секреты затрагивают **2** коммита.

---

## 4. Статус необходимости очистки истории

**Требуется.** План (не выполнен, force-push и rewrite запрещены без письменного разрешения):

1. Согласовать с владельцем перечень коммитов `fe0a067`, `cdf0a2e`.
2. Выбрать инструмент (`git filter-repo`/BFG) и окно простоя.
3. Переписать историю, удалив шесть путей.
4. Сменить учётные данные **до** публикации переписанной истории (иначе секреты остаются валидными).
5. Force-push и уведомление всех потребителей репозитория.
6. Ротация ключей/токенов CI и повторная проверка сканером.

Текущий статус: `HISTORY_CLEANUP_PENDING_OWNER_APPROVAL`.

---

## 5. Подтверждение ротации

**Не подтверждено.** Владелец должен самостоятельно сменить пароль Superset, аннулировать активные сессии и подтвердить это.

**Статус: `SECURITY_CONTAINMENT_BLOCKED`.** До подтверждения ротации считать пароль и токены из удалённых файлов скомпрометированными.

---

## 6. Выбранная рабочая директория

| Параметр | Значение |
|---|---|
| Repository root | `C:/soft/bun/dds` |
| Remote | `git@github.com:goshva/dds.git` |
| Branch | `feature/multi-shop-2-extraction` |
| HEAD | `cdf0a2eac35e6fb7e372672f1a2d10ffcb6fbba9` (совпадает с ожидаемым) |
| Dirty/clean | Есть незакоммиченные изменения Stage 0 (см. §12) |
| `.env` | присутствует (825 байт), **не** отслеживается |
| SQLite | `data/forecast/forecasting.sqlite` (6 889 472 байт) |
| `data/` | присутствует |

`D:\soft\bun\dds`, `D:\soft\bun\stat\dds`, `C:\soft\bun\stat\dds` — **отсутствуют** в этой среде. Основная (и единственная) рабочая копия — `C:\soft\bun\dds`.

---

## 7. Процесс на порту 8787

| Параметр | Значение |
|---|---|
| Listener на 8787 | **отсутствует** |
| Процессы `bun`/`node` | не найдены |
| `GET /api/health` | connection refused |
| `GET /api/v1/overview` | connection refused |
| `GET /api/v1/history?limit=10` | connection refused |

**Статус: `API_NOT_RUNNING`.** Процесс не запущен; остановка/перезапуск не выполнялись (и не требовались). Версию работающего процесса и его рабочую директорию установить невозможно, поскольку процесс отсутствует.

---

## 8. Путь используемой SQLite

По коду (`src/server/shops/superset-adapter.ts:191-200`, `src/server/app.ts`):

```text
MULTI_SHOP_DB ?? "data/forecast/forecasting.sqlite"
```

Файл существует: `data/forecast/forecasting.sqlite`, 6 889 472 байт. Legacy-таблицы (`daily_metrics` 6 881, `raw_extractions` 8, `shops` 1) не изменялись.

---

## 9. Изменения `superset-adapter.ts`

Коммит `cdf0a2e` добавил:

```ts
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
...
export const MULTI_SHOP_DB_DEFAULT = resolveDbPath();
// SQLite не создаёт промежуточные директории: без mkdir путь вида data/forecast/... даёт SQLITE_CANTOPEN.
export function resolveDbPath(): string {
  const raw = process.env.MULTI_SHOP_DB ?? "data/forecast/forecasting.sqlite";
  if (raw !== ":memory:" && !raw.startsWith("file::memory:")) {
    const dir = dirname(raw);
    if (dir && dir !== "." && dir !== "/") mkdirSync(dir, { recursive: true });
  }
  return raw;
}
```

В рамках Stage 0 добавлен только `export` для целевого тестирования; логика не изменена. Файл — 200 строк (лимит соблюдён).

---

## 10. Результаты SQLite-тестов

Добавлены в существующий модуль `tests/server/superset-adapter.test.ts`:

| ID | Проверка | Результат |
|---|---|---|
| DB-01 | отсутствующая родительская директория создаётся, база открывается | PASS |
| DB-02 | существующая база не перезаписывается | PASS |
| DB-03 | повторное открытие существующей базы | PASS |
| DB-04 | `:memory:` работает, директории не создаются | PASS |
| DB-05 | `file::memory:` возвращается как есть | PASS |
| DB-06 | относительный путь → директория относительно cwd | PASS |
| DB-07 | абсолютный путь обрабатывается | PASS |
| DB-08 | ошибка доступа к каталогу возвращается явно | PASS |
| DB-09 | `MULTI_SHOP_DB` определяет путь; default `data/forecast` | PASS |
| DB-10 | Runner и API указывают на один файл базы | PASS |

Команда: `bun test tests/server/superset-adapter.test.ts` → **16 pass / 0 fail** (10 новых + 6 существующих).
Production-база в тестах не открывалась; использовались временные каталоги, очищаемые в `afterAll`.

---

## 11. Результаты TypeScript

Команда: `bunx tsc --noEmit` → **exit 0**.
(Первый вызов упал на записи в кэш `bunx`; повтор с `BUN_INSTALL_CACHE_DIR` в временном каталоге — успешно.)

---

## 12. Оставшиеся риски и ограничения

| Риск | Статус |
|---|---|
| Ротация пароля/сессий Superset | **`SECURITY_CONTAINMENT_BLOCKED`** — ожидает владельца |
| Очистка Git-истории (2 коммита) | `HISTORY_CLEANUP_PENDING_OWNER_APPROVAL` |
| Секреты остаются в истории Git | До переписывания истории считаются скомпрометированными |
| DSS API на 8787 не запущен | `API_NOT_RUNNING`; версия/БД процесса не подтверждены |
| Superset недоступен из среды агента | live-пилот невозможен; вне объёма Stage 0 |
| Незакоммиченные изменения | 6 удалений + `.gitignore` + 2 файла кода; commit не выполнялся |
| Внутренний IP в отчётах | `10.210.254.19` встречается в pre-existing отчётах (не секрет) |

---

## 13. Критерии приёмки

| ID | Проверка | Результат |
|---|---|---|
| SEC-01 | Чувствительные файлы в дереве | **удалены** |
| SEC-02 | `.env` не отслеживается | **PASS** (`git check-ignore .env` → `.gitignore:12`) |
| SEC-03 | Секреты в текущих файлах | **не обнаружены** (литералов нет) |
| SEC-04 | Секреты в Git history | **инвентаризация выполнена** (2 коммита), значения не выводились |
| SEC-05 | Ротация учётных данных | **BLOCKED** — не подтверждена |
| WS-01 | Основная рабочая копия | **`C:\soft\bun\dds`** |
| WS-02 | Ветка и HEAD | `feature/multi-shop-2-extraction`, `cdf0a2e` — совпадают |
| API-01 | Процесс на 8787 | **не запущен** (`API_NOT_RUNNING`) |
| DB-01…DB-04 | SQLite: создание, сохранность, in-memory | **PASS** |
| DB-04 | Единый путь Runner/API | **PASS** (DB-10) |
| TLS-01 | Обход TLS в production | **отсутствует** (в `src/**`, `tools/**` нет `rejectUnauthorized: false`, hardcoded IP, `Host:` Superset) |
| TEST-01 | TypeScript | **exit 0** |
| TEST-02 | Целевые тесты | **16 pass / 0 fail** |

---

## 14. Стоп

Stage 0 завершён. STAGE 1 не начат; Read Model не подключался; live-пилот не выполнялся; commit/push не выполнялись; Git-история не переписывалась.

**Блокеры для владельца:**
1. Подтвердить ротацию пароля Superset и аннулирование сессий (`SECURITY_CONTAINMENT_BLOCKED`).
2. Дать письменное разрешение на очистку Git-истории (2 коммита: `fe0a067`, `cdf0a2e`).
