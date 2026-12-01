/** Курсор продолжения истории: фиксирует запуск, магазин, метрику, окно и позицию страницы. */

export const CURSOR_VERSION = 1;

export interface CursorPayload {
  v: number;
  runId: string;
  shopNo: string;
  metricProfileId: string;
  from: string | null;
  to: string | null;
  lastDate: string;
  lastId: number;
}

export type CursorDecodeResult = { ok: true; value: CursorPayload } | { ok: false; code: "INVALID_CURSOR" };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/** Повреждённый или неполный курсор — стабильная ошибка, без доверия к данным клиента. */
export function decodeCursor(raw: string): CursorDecodeResult {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<CursorPayload> | null;
    const valid = parsed !== null && typeof parsed === "object"
      && parsed.v === CURSOR_VERSION
      && typeof parsed.runId === "string" && parsed.runId !== ""
      && typeof parsed.shopNo === "string" && parsed.shopNo !== ""
      && typeof parsed.metricProfileId === "string" && parsed.metricProfileId !== ""
      && (parsed.from === null || typeof parsed.from === "string")
      && (parsed.to === null || typeof parsed.to === "string")
      && typeof parsed.lastDate === "string" && DATE_RE.test(parsed.lastDate)
      && Number.isInteger(parsed.lastId) && (parsed.lastId as number) > 0;
    return valid ? { ok: true, value: parsed as CursorPayload } : { ok: false, code: "INVALID_CURSOR" };
  } catch {
    return { ok: false, code: "INVALID_CURSOR" };
  }
}
