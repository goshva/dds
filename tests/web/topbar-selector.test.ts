import { describe, expect, test } from "bun:test";
import { topbar } from "../../src/web/components/shell";
import { shopSelector } from "../../src/web/components/shop-selector";

const selector = shopSelector({ inputShopNo: "8145", selectedShopNo: "7745", lookupStatus: "NOT_CHECKED" });

describe("FE-4.2 — Topbar slot для Shop Selector", () => {
  test("обратная совместимость: topbar() без selector работает как прежде", () => {
    const markup = String(topbar({ title: "DSS · история и аналитика", shopNo: "7745", lastUpdated: "2026-11-30", sourceStatus: "OK" }));
    expect(markup).toContain("DSS · история и аналитика");
    expect(markup).toContain("7745");
    expect(markup).toContain("ds-topbar-meta");
    expect(markup).not.toContain("ds-shop-selector");   // слот не появляется без selector
    expect(markup).not.toContain("ds-topbar-slot");
  });

  test("selector рендерится отдельным слотом вне .ds-topbar-meta", () => {
    const markup = String(topbar({ title: "DSS", shopNo: "7745", lastUpdated: "2026-11-30", sourceStatus: "OK", selector }));
    expect(markup).toContain("ds-topbar-slot");
    expect(markup).toContain("ds-shop-selector");
    expect(markup).toContain('data-action="shop-check"');
    // слот идёт ДО meta-блока, то есть не вложен в него
    const slotIndex = markup.indexOf("ds-topbar-slot");
    const metaIndex = markup.indexOf("ds-topbar-meta");
    expect(slotIndex).toBeGreaterThanOrEqual(0);
    expect(metaIndex).toBeGreaterThan(slotIndex);
  });

  test("селектор не спрятан внутри meta: между началом slot и meta нет закрытия slot", () => {
    const markup = String(topbar({ title: "DSS", shopNo: "7745", lastUpdated: "x", sourceStatus: "OK", selector }));
    const slotIndex = markup.indexOf('<div class="ds-row ds-topbar-slot">');
    const metaIndex = markup.indexOf('<div class="ds-row ds-topbar-meta">');
    const between = markup.slice(slotIndex, metaIndex);
    expect(between).toContain("ds-shop-selector");
    expect(between).toContain("</div>");                  // slot закрыт до начала meta-блока
  });

  test("существующие индикаторы Topbar сохранены вместе с селектором", () => {
    const markup = String(topbar({ title: "DSS", shopNo: "9108", lastUpdated: "2026-11-30T10:00:00.000Z", sourceStatus: "OK", selector }));
    expect(markup).toContain("9108");
    expect(markup).toContain("2026-11-30");
    expect(markup).toContain("ds-topbar-meta");
    expect(markup).toContain("ds-shop-selector");
  });

  test("ShopNo из props не участвует в логике селектора (интеграция состояния — FE-4.3/FE-4.4)", () => {
    const markup = String(topbar({ title: "DSS", shopNo: "7745", lastUpdated: "x", sourceStatus: "OK", selector }));
    expect(markup).toContain('value="8145"');            // значение берётся из props селектора, а не из topbar.shopNo
    expect(markup).not.toContain('value="7745"');
  });
});
