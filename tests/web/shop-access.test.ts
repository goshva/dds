import { describe, expect, test } from "bun:test";
import { readModelNotReadyPage, shopSelectionRequiredPage, type ShopAccessPageInput } from "../../src/web/pages/shop-access";
import { SHOP_CHECK_ACTION, SHOP_INPUT_ID } from "../../src/web/components/shop-selector";

const base: ShopAccessPageInput = { inputShopNo: "", selectedShopNo: null, lookupStatus: "NOT_CHECKED", urlShopInvalid: false };
const required = (props: Partial<ShopAccessPageInput> = {}) => String(shopSelectionRequiredPage({ ...base, ...props }));
const notReady = (props: Partial<ShopAccessPageInput> = {}) => String(readModelNotReadyPage({ ...base, selectedShopNo: "9108", lookupStatus: "FOUND", ...props }));

describe("FE-4.4.3.1 P-01…P-10 — SHOP_SELECTION_REQUIRED", () => {
  test("P-01: базовое состояние — заголовок и сообщение", () => {
    const markup = required();
    expect(markup).toContain("Магазин не подтверждён");
    expect(markup).toContain("Для просмотра аналитики необходимо проверить и подтвердить номер магазина");
    expect(markup).toContain('data-state="SHOP_SELECTION_REQUIRED"');
  });

  test("P-02/P-03: ввод не выдаётся за подтверждённый магазин", () => {
    for (const input of ["7745", "9108"]) {
      const markup = required({ inputShopNo: input });
      expect(markup).toContain(`value="${input}"`);
      expect(markup).not.toContain("Подтверждённый магазин");
    }
  });

  test("P-04: рендерится существующий Shop Selector (action + input id)", () => {
    const markup = required();
    expect(markup).toContain(`data-action="${SHOP_CHECK_ACTION}"`);
    expect(markup).toContain(`id="${SHOP_INPUT_ID}"`);
    expect(markup).toContain("ds-shop-selector");
  });

  test("P-05/P-06: состояния CHECKING и INVALID отражаются селектором", () => {
    expect(required({ lookupStatus: "CHECKING" })).toContain("Проверяем магазин…");
    expect(required({ lookupStatus: "INVALID" })).toContain("Некорректный номер магазина");
  });

  test("P-07/P-08: предупреждение URL только при urlShopInvalid", () => {
    const withWarning = required({ urlShopInvalid: true });
    expect(withWarning).toContain("Параметр магазина в адресе некорректен");
    expect(withWarning).toContain('role="alert"');
    expect(required({ urlShopInvalid: false })).not.toContain("Параметр магазина в адресе");
  });

  test("P-09/P-10: reason выводится безопасно; при отсутствии — блока нет", () => {
    const withReason = required({ lookupStatus: "UNAVAILABLE", reason: "<script>alert(1)</script>" });
    expect(withReason).toContain("&lt;script&gt;");
    expect(withReason).not.toContain("<script>");
    expect(required({ lookupStatus: "UNAVAILABLE" })).not.toContain("ds-shop-reason");
  });
});

describe("FE-4.4.3.1 P-11…P-18 — READ_MODEL_NOT_READY", () => {
  test("P-11/P-15: заголовок и объяснение причины", () => {
    const markup = notReady();
    expect(markup).toContain("READ_MODEL_NOT_READY");
    expect(markup).toContain('data-state="READ_MODEL_NOT_READY"');
    expect(markup).toContain("аналитическая модель пока не подключена");
  });

  test("P-12: ведущие нули сохраняются", () => {
    const markup = notReady({ selectedShopNo: "08145" });
    expect(markup).toContain("<strong>08145</strong>");
    expect(markup).not.toContain("<strong>8145</strong>");
  });

  test("P-13: показывается подтверждённый номер, а не черновик", () => {
    const markup = notReady({ inputShopNo: "8889", selectedShopNo: "9108" });
    expect(markup).toContain("<strong>9108</strong>");
    expect(markup).not.toContain("<strong>8889</strong>");
    expect(markup).toContain('value="8889"');            // черновик остаётся в поле ввода
  });

  test("P-14: селектор доступен для выбора другого магазина", () => {
    const markup = notReady();
    expect(markup).toContain("ds-shop-selector");
    expect(markup).toContain(`data-action="${SHOP_CHECK_ACTION}"`);
  });

  test("P-16: reason отображается безопасно", () => {
    const markup = notReady({ reason: '<img src=x onerror=alert(1)>' });
    expect(markup).toContain("&lt;img");
    expect(markup).not.toContain("<img src=x");
  });

  test("P-17/P-18: предупреждение URL по тем же правилам", () => {
    expect(notReady({ urlShopInvalid: true })).toContain("Параметр магазина в адресе некорректен");
    expect(notReady({ urlShopInvalid: false })).not.toContain("Параметр магазина в адресе");
  });
});

describe("FE-4.4.3.1 P-19…P-25 — чистота и безопасность renderer", () => {
  test("P-19/P-20/P-21: HTML экранируется во всех динамических полях", () => {
    const payload = '<script>alert("x")</script>';
    const inInput = required({ inputShopNo: payload });
    expect(inInput).toContain("&lt;script&gt;");
    expect(inInput).not.toContain("<script>");
    const inSelected = notReady({ selectedShopNo: payload });
    expect(inSelected).toContain("&lt;script&gt;");
    expect(inSelected).not.toContain("<script>");
    const inReason = notReady({ reason: payload });
    expect(inReason).toContain("&lt;script&gt;");
    expect(inReason).not.toContain("<script>");
  });

  test("P-22/P-23: используются существующие SHOP_CHECK_ACTION и SHOP_INPUT_ID", () => {
    for (const markup of [required(), notReady()]) {
      expect(markup).toContain(`data-action="${SHOP_CHECK_ACTION}"`);
      expect(markup).toContain(`id="${SHOP_INPUT_ID}"`);
    }
  });

  test("P-24: детерминированность при одинаковом snapshot", () => {
    const snapshot: ShopAccessPageInput = { inputShopNo: "9108", selectedShopNo: "9108", lookupStatus: "FOUND", reason: "R", urlShopInvalid: true };
    expect(String(readModelNotReadyPage(snapshot))).toBe(String(readModelNotReadyPage(snapshot)));
    expect(String(shopSelectionRequiredPage(snapshot))).toBe(String(shopSelectionRequiredPage(snapshot)));
  });

  test("P-25: renderer не содержит аналитических данных и не вызывает сеть/storage", () => {
    for (const markup of [required(), notReady()]) {
      expect(markup).not.toContain("api/v1/");
      expect(markup).not.toContain("ds-kpi");
      expect(markup).not.toContain("chart");
      expect(markup).not.toContain("Загрузка");
      expect(markup).not.toContain("0 ₽");
    }
    const source = require("node:fs").readFileSync("src/web/pages/shop-access.ts", "utf8") as string;
    for (const forbidden of ["fetch(", "localStorage", "document", "window", "api.get", "lookupShop", "historyCache"]) {
      expect(source).not.toContain(forbidden);
    }
  });
});
