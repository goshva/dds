/** Календарная проверка даты: формат YYYY-MM-DD и реальность даты (2026-02-30 отклоняется). */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Годы 0000–0099 обрабатываются явно: `Date.UTC(99, …)` даёт 1999, поэтому год выставляется отдельно,
 * чтобы календарная проверка была согласована с разбором дат в остальном read-слое.
 */
export function isCalendarDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const [, year, month, day] = match;
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  return date.getUTCFullYear() === Number(year) && date.getUTCMonth() === Number(month) - 1 && date.getUTCDate() === Number(day);
}
