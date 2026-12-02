/** Курсор продолжения истории: фиксирует запуск, магазин, метрику, окно и позицию страницы. */

import { isCalendarDate } from "./calendar-date";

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

/**
 * Повреждённый, неполный или календарно невозможный курсор — стабильная ошибка `INVALID_CURSOR`.
 * Даты проверяются календарно: подделанный `lastDate` не должен приводить к исключению при чтении.
 */
export function decodeCursor(raw: string): CursorDecodeResult {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<CursorPayload> | null;
    if (parsed === null || typeof parsed !== "object") return { ok: false, code: "INVALID_CURSOR" };
    const { v, runId, shopNo, metricProfileId, from, to, lastDate, lastId } = parsed;
    const calendar = (value: unknown): boolean => typeof value === "string" && DATE_RE.test(value) && isCalendarDate(value);
    const valid = v === CURSOR_VERSION
      && typeof runId === "string" && runId !== ""
      && typeof shopNo === "string" && shopNo !== ""
      && typeof metricProfileId === "string" && metricProfileId !== ""
      && (from === null || calendar(from))
      && (to === null || calendar(to))
      && calendar(lastDate)
      && Number.isInteger(lastId) && (lastId as number) > 0;
    return valid ? { ok: true, value: parsed as CursorPayload } : { ok: false, code: "INVALID_CURSOR" };
  } catch {
    return { ok: false, code: "INVALID_CURSOR" };
  }
}
