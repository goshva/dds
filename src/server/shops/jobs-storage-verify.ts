import type { Database } from "bun:sqlite";

import { observationHash } from "./jobs-schema";
import type { VerifyExpectation, VerifyResult } from "./jobs-verify-types";

const dayStartMs = (date: string): number => Date.parse(`${date}T00:00:00.000Z`);
const dayEndMs = (date: string): number => Date.parse(`${date}T23:59:59.999Z`);

/** Независимое чтение + баланс строк + диапазон: PASS возможен только при полном наборе доказательств. */
export function verifyStorageInDb(db: Database, runId: string, shopNo: string, expected: VerifyExpectation | null): VerifyResult {
  const base: VerifyResult = {
    runId, shopNo, table: "shop_observations",
    rowsReceived: expected?.rowsReceived ?? 0, foreignRecords: expected?.foreignRecords ?? 0, invalidOrRejectedRows: expected?.invalidOrRejectedRows ?? 0,
    normalized: expected?.normalized ?? 0, uniqueObservations: expected?.uniqueObservations ?? 0, droppedDuplicates: expected?.droppedDuplicates ?? 0,
    written: expected?.written ?? 0, stored: 0, readBack: 0, sqliteForeign: 0, sqliteDuplicates: 0, sqliteUniqueHashes: 0,
    missingHashes: 0, extraHashes: 0, expectedHashesCount: expected?.expectedHashes.length ?? 0, recomputedMismatches: 0,
    firstTs: null, lastTs: null, boundsWithinRange: false, hashSetMatches: false, balanceOk: false, countsMatch: false,
    result: "VERIFICATION_INCOMPLETE",
  };
  if (!expected || expected.expectedHashes.length === 0) return base; // нет ожидаемого набора — доказать нечего
  const stored = Number((db.query(`SELECT COUNT(*) AS count FROM shop_observations WHERE run_id = ? AND shop_no = ?`).get(runId, shopNo) as { count: number }).count);
  const readBack = Number((db.query(`SELECT COUNT(1) AS count FROM shop_observations WHERE shop_no = ? AND run_id = ?`).get(shopNo, runId) as { count: number }).count);
  const sqliteForeign = Number((db.query(`SELECT COUNT(*) AS count FROM shop_observations WHERE run_id = ? AND shop_no <> ?`).get(runId, shopNo) as { count: number }).count);
  const sqliteDuplicates = Number((db.query(`SELECT COUNT(*) AS count FROM (SELECT observation_hash FROM shop_observations WHERE run_id = ? GROUP BY observation_hash HAVING COUNT(*) > 1)`).get(runId) as { count: number }).count);
  const sqliteUniqueHashes = Number((db.query(`SELECT COUNT(DISTINCT observation_hash) AS count FROM shop_observations WHERE run_id = ?`).get(runId) as { count: number }).count);
  const bounds = db.query(`SELECT MIN(ts_ms) AS firstTs, MAX(ts_ms) AS lastTs FROM shop_observations WHERE run_id = ?`).get(runId) as { firstTs: number | null; lastTs: number | null };
  const firstTs = bounds.firstTs === null ? null : new Date(Number(bounds.firstTs)).toISOString();
  const lastTs = bounds.lastTs === null ? null : new Date(Number(bounds.lastTs)).toISOString();
  // Независимый пересчёт хеша из фактически сохранённых полей: изменение метрики при неизменной колонке observation_hash обязательно обнаруживается.
  const storedRows = db.query(`SELECT ts_ms, rows_total, qty_collected, restr_orders, was_collected, darkkitchen_ordered, observation_hash FROM shop_observations WHERE run_id = ? AND shop_no = ?`)
    .all(runId, shopNo) as Array<{ ts_ms: number | null; rows_total: number | null; qty_collected: number | null; restr_orders: number | null; was_collected: number | null; darkkitchen_ordered: number | null; observation_hash: string }>;
  const recomputedHashes = storedRows.map((row) => observationHash(runId, shopNo, {
    tsMs: row.ts_ms === null ? null : Number(row.ts_ms),
    rowsTotal: row.rows_total === null ? null : Number(row.rows_total),
    metrics: { qty_collected: row.qty_collected === null ? null : Number(row.qty_collected), restr_orders: row.restr_orders === null ? null : Number(row.restr_orders), was_collected: row.was_collected === null ? null : Number(row.was_collected), darkkitchen_ordered: row.darkkitchen_ordered === null ? null : Number(row.darkkitchen_ordered) },
  }));
  const recomputedMismatches = storedRows.filter((row, index) => recomputedHashes[index] !== row.observation_hash).length;
  // Сравнение выполняется по ПЕРЕСЧИТАННЫМ хешам, а не по колонке: иначе повреждение данных осталось бы незамеченным.
  const actualSet = new Set(recomputedHashes);
  const expectedSet = new Set(expected.expectedHashes);
  const missingHashes = expected.expectedHashes.filter((hash) => !actualSet.has(hash)).length;
  const extraHashes = recomputedHashes.filter((hash) => !expectedSet.has(hash)).length;
  const balanceOk = expected.rowsReceived === expected.foreignRecords + expected.invalidOrRejectedRows + expected.normalized + expected.droppedDuplicates;
  const lower = expected.requestedFrom === null ? null : dayStartMs(expected.requestedFrom);
  const upper = expected.requestedTo === null ? null : dayEndMs(expected.requestedTo);
  const boundsWithinRange = expected.normalized === 0
    ? true
    : bounds.firstTs !== null && bounds.lastTs !== null && (lower === null || Number(bounds.firstTs) >= lower) && (upper === null || Number(bounds.lastTs) <= upper);
  const hashSetMatches = missingHashes === 0 && extraHashes === 0 && recomputedHashes.length === expected.expectedHashes.length && sqliteDuplicates === 0 && recomputedMismatches === 0;
  const countsMatch = balanceOk && stored === expected.normalized && readBack === stored && expected.written === expected.normalized
    && expected.uniqueObservations === expected.normalized && sqliteForeign === 0 && sqliteDuplicates === 0 && boundsWithinRange && hashSetMatches;
  return { ...base, stored, readBack, sqliteForeign, sqliteDuplicates, sqliteUniqueHashes, missingHashes, extraHashes, recomputedMismatches, firstTs, lastTs, boundsWithinRange, hashSetMatches, balanceOk, countsMatch, result: countsMatch ? "SQLITE_VERIFY_PASS" : "SQLITE_VERIFY_FAIL" };
}
