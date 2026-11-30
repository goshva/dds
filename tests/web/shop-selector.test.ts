import { describe, expect, test } from "bun:test";
import { SHOP_INPUT_ID, SHOP_STATUS_TEXT, shopSelector, type ShopSelectorStatus } from "../../src/web/components/shop-selector";

const base = { inputShopNo: "8145", selectedShopNo: "7745" as string | null, lookupStatus: "NOT_CHECKED" as ShopSelectorStatus };
const html = (props: Partial<Parameters<typeof shopSelector>[0]> = {}) => String(shopSelector({ ...base, ...props }));

describe("FE-3 A — семь состояний", () => {
  const states: Array<[ShopSelectorStatus, string]> = [
    ["NOT_CHECKED", "Магазин ещё не проверен"],
    ["CHECKING", "Проверяем магазин…"],
    ["FOUND", "Магазин найден"],
    ["INVALID", "Некорректный номер магазина"],
    ["NOT_FOUND", "Магазин не найден в источнике"],
    ["UNAVAILABLE", "Источник временно недоступен"],
    ["ERROR", "Не удалось проверить магазин"],
  ];
  for (const [status, text] of states) {
    test(`${status}: текст и data-status`, () => {
      const markup = html({ lookupStatus: status });
      expect(markup).toContain(`data-status="${status}"`);
      expect(markup).toContain(text);
      expect(SHOP_STATUS_TEXT[status]).toBe(text);
    });
  }

  test("FOUND не объявляет готовность аналитики/прогноза", () => {
    const markup = html({ lookupStatus: "FOUND" });
    for (const forbidden of ["готова", "готов", "прогноз", "история доступна", "analytics ready"]) {
      expect(markup.toLowerCase()).not.toContain(forbidden);
    }
  });
});

describe("FE-3 B — поле ввода", () => {
  test("корректный ShopNo и ведущие нули сохраняются как строка", () => {
    expect(html({ inputShopNo: "08145" })).toContain('value="08145"');
    expect(html({ inputShopNo: "8145" })).toContain('value="8145"');
  });

  test("пустой ввод допустим", () => {
    expect(html({ inputShopNo: "" })).toContain('value=""');
  });

  test("длинный ввод не обрезается компонентом (ограничение задаёт maxlength)", () => {
    const markup = html({ inputShopNo: "1234567890" });
    expect(markup).toContain('value="1234567890"');
    expect(markup).toContain('maxlength="6"');
    expect(markup).toContain('pattern="[0-9]{3,6}"');
    expect(markup).toContain('type="text"');
    expect(markup).toContain('inputmode="numeric"');
    expect(markup).not.toContain('type="number"');
  });

  test("введённое значение сохраняется при CHECKING", () => {
    const markup = html({ inputShopNo: "08145", lookupStatus: "CHECKING" });
    expect(markup).toContain('value="08145"');
    expect(markup).toContain("Проверяем магазин…");
  });

  test("подтверждённый магазин показывается отдельно, черновик не выдаётся за активный", () => {
    const markup = html({ inputShopNo: "8889", selectedShopNo: "7745" });
    expect(markup).toContain("Подтверждённый магазин: <strong>7745</strong>");
    expect(markup).not.toContain("Подтверждённый магазин: <strong>8889</strong>");
  });

  test("без подтверждённого магазина блок не выводится", () => {
    expect(html({ selectedShopNo: null })).not.toContain("Подтверждённый магазин");
  });
});

describe("FE-3 C — экранирование", () => {
  const payload = '<img src=x onerror=alert(1)>';
  test("HTML/XSS-payload в inputShopNo экранируется", () => {
    const markup = html({ inputShopNo: payload });
    expect(markup).toContain("&lt;img");
    expect(markup).not.toContain("<img src=x");
    expect(markup).not.toContain("onerror=alert(1)>");
  });

  test("HTML/XSS-payload в selectedShopNo экранируется", () => {
    const markup = html({ selectedShopNo: payload });
    expect(markup).toContain("&lt;img");
    expect(markup).not.toContain("<img src=x");
  });

  test("reason выводится как безопасный текст", () => {
    const markup = html({ lookupStatus: "UNAVAILABLE", reason: '<script>alert("x")</script>' });
    expect(markup).toContain("&lt;script&gt;");
    expect(markup).not.toContain("<script>");
  });

  test("кавычки в value не разрывают атрибут", () => {
    const markup = html({ inputShopNo: '" onfocus="alert(1)' });
    expect(markup).toContain("&quot;");
    expect(markup).not.toContain('onfocus="alert(1)"');
  });
});

describe("FE-3 D — доступность", () => {
  test("label связан с input через for/id", () => {
    const markup = html();
    expect(markup).toContain(`<label class="ds-shop-label" for="${SHOP_INPUT_ID}">Магазин</label>`);
    expect(markup).toContain(`id="${SHOP_INPUT_ID}"`);
  });

  test("кнопка имеет доступное имя и data-action", () => {
    const markup = html();
    expect(markup).toContain('data-action="shop-check"');
    expect(markup).toContain('aria-label="Проверить и выбрать магазин"');
  });

  test("статус: aria-live=polite и role=status", () => {
    const markup = html();
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-live="polite"');
  });

  test("aria-invalid только для INVALID и ERROR", () => {
    for (const status of ["NOT_CHECKED", "CHECKING", "FOUND", "NOT_FOUND", "UNAVAILABLE"] as ShopSelectorStatus[]) {
      expect(html({ lookupStatus: status })).toContain('aria-invalid="false"');
    }
    expect(html({ lookupStatus: "INVALID" })).toContain('aria-invalid="true"');
    expect(html({ lookupStatus: "ERROR" })).toContain('aria-invalid="true"');
  });

  test("CHECKING: кнопка disabled, aria-busy=true, ввод сохранён", () => {
    const markup = html({ lookupStatus: "CHECKING" });
    expect(markup).toContain("disabled");
    expect(markup).toContain('aria-busy="true"');
    expect(markup).toContain('value="8145"');
  });

  test("в остальных состояниях кнопка активна и aria-busy=false", () => {
    for (const status of ["NOT_CHECKED", "FOUND", "INVALID", "NOT_FOUND", "UNAVAILABLE", "ERROR"] as ShopSelectorStatus[]) {
      const markup = html({ lookupStatus: status });
      expect(markup).not.toContain("disabled");
      expect(markup).toContain('aria-busy="false"');
    }
  });
});

describe("FE-3 E — независимость от Topbar", () => {
  test("нет зависимости от .ds-topbar-meta и внешней разметки", () => {
    const markup = html();
    expect(markup).not.toContain("ds-topbar-meta");
    expect(markup.startsWith("<section class=\"ds-shop-selector\"")).toBe(true);
    expect(markup.trimEnd().endsWith("</section>")).toBe(true);
  });
});
