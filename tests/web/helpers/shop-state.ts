/** FE-4.4.3.2: тестовые helpers ShopState. Подтверждение — только через существующий Lookup-контракт. */
import { createAppShopState, type AppShopState } from "../../../src/web/app-shop-state";
import type { ShopLookupResult } from "../../../src/web/api/shop-lookup";

const reply = (shopNo: string): ShopLookupResult => ({ outcome: "FOUND", shopNo });

/**
 * AppShopState, подтверждённый через `check()`: предварительный номер из URL/storage
 * не считается подтверждённым, сеть и DOM не используются.
 */
export async function confirmedShopState(shopNo = "7745", hash = ""): Promise<AppShopState> {
  const state = createAppShopState({ hash, lookup: async (requested) => reply(requested) });
  state.setInput(shopNo);
  await state.check();
  const snapshot = state.getState();
  if (snapshot.selectedShopNo !== shopNo) throw new Error(`ShopState не подтверждён: ${shopNo} (${snapshot.lookupStatus})`);
  return state;
}
