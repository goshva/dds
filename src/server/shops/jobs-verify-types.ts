/** Типы верификации хранилища: вынесены из jobs-store.ts для соблюдения лимита 200 строк. */
export interface VerifyExpectation {
  rowsReceived: number;
  foreignRecords: number;
  invalidOrRejectedRows: number;
  normalized: number;
  uniqueObservations: number;
  droppedDuplicates: number;
  written: number;
  requestedFrom: string | null;
  requestedTo: string | null;
  expectedHashes: string[];
}

export interface VerifyResult {
  runId: string; shopNo: string; table: string;
  rowsReceived: number; foreignRecords: number; invalidOrRejectedRows: number; normalized: number;
  uniqueObservations: number; droppedDuplicates: number; written: number; stored: number; readBack: number;
  sqliteForeign: number; sqliteDuplicates: number; sqliteUniqueHashes: number;
  missingHashes: number; extraHashes: number; expectedHashesCount: number; recomputedMismatches: number;
  firstTs: string | null; lastTs: string | null; boundsWithinRange: boolean; hashSetMatches: boolean;
  balanceOk: boolean; countsMatch: boolean;
  result: "SQLITE_VERIFY_PASS" | "SQLITE_VERIFY_FAIL" | "VERIFICATION_INCOMPLETE";
}
