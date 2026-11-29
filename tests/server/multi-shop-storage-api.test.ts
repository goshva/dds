import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsStore, type VerifyResult } from "../../src/server/shops/jobs-store";
import { createRunner, type SourceAdapter } from "../../src/server/shops/jobs-runner";
import { multiShopRoutes } from "../../src/server/shops/extraction-api";

const dirs: string[] = [];
function tempDb(): string { const dir = mkdtempSync(join(tmpdir(), "ms3s-")); dirs.push(dir); return join(dir, "t.sqlite"); }
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* БД удерживается */ } } });

const noopAdapter: SourceAdapter = {
  async preflight(input) { return { shopNo: input.shopNo, datasetId: input.datasetId, sourceAvailable: true, totalRawRows: 0, uniqueTimestamps: 0, firstTs: null, lastTs: null, fieldsAvailable: [], warnings: [] }; },
  async fetch() { return { pages: [], rowsReceived: 0, observations: [], foreignRecords: 0, retries: 0, paginationComplete: true, countsConsistent: true, uniqueTimestamps: 0, droppedDuplicates: 0, invalidTimestamps: 0, missingTimestamps: 0, invalidOrRejectedRows: 0 }; },
};

function savedVerification(patch: Partial<VerifyResult> = {}): Record<string, unknown> {
  return {
    runId: "run-1", shopNo: "8145", table: "shop_observations",
    rowsReceived: 100, foreignRecords: 0, invalidOrRejectedRows: 0, normalized: 95, uniqueObservations: 95, droppedDuplicates: 5,
    written: 95, stored: 95, readBack: 95, sqliteForeign: 0, sqliteDuplicates: 0, sqliteUniqueHashes: 95,
    missingHashes: 0, extraHashes: 0, expectedHashesCount: 95, recomputedMismatches: 0,
    firstTs: "2026-11-27T00:00:00.000Z", lastTs: "2026-11-28T00:00:00.000Z",
    boundsWithinRange: true, hashSetMatches: true, balanceOk: true, countsMatch: true, result: "SQLITE_VERIFY_PASS", ...patch,
  };
}

function setup(options: { withVerification?: boolean; verification?: Record<string, unknown>; status?: string } = {}) {
  const store = new JobsStore(tempDb());
  const runner = createRunner(store, noopAdapter, { pageSize: 10, maxPages: 1 });
  const app = multiShopRoutes({ store, runner, adapter: noopAdapter });
  store.createJob({ id: "run-1", shopNo: "8145", datasetId: 3035, requestedFrom: null, requestedTo: null, pageSize: 10 });
  store.updateJob("run-1", { status: (options.status ?? "SUCCESS") as never, observationsCount: 95, rowsReceived: 100 });
  if (options.withVerification !== false) store.saveQuality("run-1", [{ name: "verification", status: "SQLITE_VERIFY_PASS", details: options.verification ?? savedVerification() }]);
  return { store, app };
}

describe("ITERATION C — Storage API: сохранённая verification", () => {
  test("C1: возвращается сохранённый результат с точными полями", async () => {
    const { store, app } = setup();
    const response = await app.request("/api/multi-shop/jobs/run-1/storage");
    expect(response.status).toBe(200);
    const data = ((await response.json()) as { data: Record<string, unknown> }).data;
    expect(data.result).toBe("SQLITE_VERIFY_PASS");
    expect(data.rowsReceived).toBe(100);
    expect(data.normalized).toBe(95);
    expect(data.droppedDuplicates).toBe(5);
    expect(data.written).toBe(95);
    expect(data.countsMatch).toBe(true);
    store.close();
  });

  test("C2: verification отсутствует → VERIFICATION_NOT_SAVED, без фиктивных значений", async () => {
    const { store, app } = setup({ withVerification: false });
    const body = (await (await app.request("/api/multi-shop/jobs/run-1/storage")).json()) as { status: string; reason?: string };
    expect(body.status).toBe("not_available");
    expect(JSON.stringify(body)).toContain("VERIFICATION_NOT_SAVED");
    store.close();
  });

  test("C3/C4: неизвестный и некорректный runId → 404 UNKNOWN_JOB, не пустая verification", async () => {
    const { store, app } = setup();
    for (const runId of ["run-absent", "%20", "x".repeat(300)]) {
      const response = await app.request(`/api/multi-shop/jobs/${runId}/storage`);
      expect(response.status).toBe(404);
      expect(JSON.stringify(await response.json())).toContain("UNKNOWN_JOB");
    }
    store.close();
  });

  test("C5: сохранённый mismatch возвращается как FAIL и не пересчитывается в PASS", async () => {
    const { store, app } = setup({ verification: savedVerification({ result: "SQLITE_VERIFY_FAIL", hashSetMatches: false, missingHashes: 2, countsMatch: false }) });
    const data = ((await (await app.request("/api/multi-shop/jobs/run-1/storage")).json()) as { data: Record<string, unknown> }).data;
    expect(data.result).toBe("SQLITE_VERIFY_FAIL");
    expect(data.hashSetMatches).toBe(false);
    expect(data.missingHashes).toBe(2);
    expect(data.countsMatch).toBe(false);
    store.close();
  });

  test("C6: observationsCount без записи verification не даёт PASS", async () => {
    const { store, app } = setup({ withVerification: false });
    expect(store.getJob("run-1")!.observationsCount).toBe(95);
    const body = (await (await app.request("/api/multi-shop/jobs/run-1/storage")).json()) as { status: string };
    expect(body.status).toBe("not_available");
    store.close();
  });

  test("C7: повторное чтение идемпотентно и не изменяет SQLite", async () => {
    const { store, app } = setup();
    const first = ((await (await app.request("/api/multi-shop/jobs/run-1/storage")).json()) as { data: unknown }).data;
    const eventsBefore = store.listEvents("run-1").length;
    const qualityBefore = store.listQuality("run-1").length;
    for (let attempt = 0; attempt < 3; attempt++) {
      const again = ((await (await app.request("/api/multi-shop/jobs/run-1/storage")).json()) as { data: unknown }).data;
      expect(JSON.stringify(again)).toBe(JSON.stringify(first));
    }
    expect(store.listEvents("run-1").length).toBe(eventsBefore);
    expect(store.listQuality("run-1").length).toBe(qualityBefore);
    store.close();
  });

  test("C8: операция записи verification через API отсутствует (N/A), контракт read-only", async () => {
    const { store, app } = setup();
    const post = await app.request("/api/multi-shop/jobs/run-1/storage", { method: "POST" });
    expect([404, 405]).toContain(post.status);
    store.close();
  });
});
