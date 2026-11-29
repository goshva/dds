import { describe, expect, test } from "bun:test";
import { getActiveSourceProfile, getProfileByDatasetId, listSourceProfiles } from "../../src/server/shops/source-profile";

describe("STAGE 2.3 / PATCH B — source profile registry", () => {
  test("профиль dataset 3035 получен и точно соответствует принятой схеме", () => {
    const profile = getProfileByDatasetId(3035);
    expect(profile).not.toBeNull();
    expect(profile!.id).toBe("darkstore-3035");
    expect(profile!.datasetId).toBe(3035);
    expect(profile!.shopField).toBe("shopno");
    expect(profile!.timeField).toBe("date_order");
    expect(profile!.shopFieldType).toBe("integer"); // решение владельца D1
  });

  test("неизвестный dataset не получает профиль 3035", () => {
    expect(getProfileByDatasetId(9108)).toBeNull();
    expect(getProfileByDatasetId(1)).toBeNull();
    expect(getProfileByDatasetId(999999)).toBeNull();
  });

  test("некорректный datasetId не выбирает профиль", () => {
    for (const value of [0, -3035, 3035.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
      expect(getProfileByDatasetId(value)).toBeNull();
    }
  });

  test("registry не содержит дубликатов datasetId и id", () => {
    const profiles = listSourceProfiles();
    const datasetIds = profiles.map((profile) => profile.datasetId);
    const ids = profiles.map((profile) => profile.id);
    expect(new Set(datasetIds).size).toBe(datasetIds.length);
    expect(new Set(ids).size).toBe(ids.length);
    expect(datasetIds).toContain(3035);
  });

  test("профиль неизменяем извне: попытка мутации отклоняется, значения сохраняются", () => {
    const profile = getProfileByDatasetId(3035)!;
    expect(Object.isFrozen(profile)).toBe(true);
    expect(() => { (profile as { shopField: string }).shopField = "hacked"; }).toThrow();
    expect(getProfileByDatasetId(3035)!.shopField).toBe("shopno");
    expect(Object.isFrozen(listSourceProfiles())).toBe(true);
  });

  test("активный профиль — подтверждённый darkstore-3035", () => {
    const active = getActiveSourceProfile();
    expect(active.id).toBe("darkstore-3035");
    expect(active.datasetId).toBe(3035);
    expect(active.shopFieldType).toBe("integer");
  });
});
