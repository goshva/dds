/** Календарные границы дневного ряда и вычисление пропусков при постраничном чтении. */

const DAY_MS = 86_400_000;
/** Защитный предел обхода (~100 лет): не ограничение данных, окно задаётся валидными датами. */
const MAX_GAP_DAYS = 36_525;

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function collect(startDate: string, endExclusive: string, present: ReadonlySet<string>, out: string[]): void {
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endExclusive}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return;
  for (let ms = startMs, day = 0; ms < endMs && day < MAX_GAP_DAYS; ms += DAY_MS, day++) {
    const date = new Date(ms).toISOString().slice(0, 10);
    if (!present.has(date)) out.push(date);
  }
}

export interface GapInput {
  dates: readonly string[];
  /** Последняя дата предыдущей страницы (из курсора): реальный разрыв между страницами не теряется. */
  previousLastDate: string | null;
  to: string | null;
  truncated: boolean;
}

/**
 * Пропуски страницы:
 * 1) разрыв между последней датой предыдущей страницы и первой датой текущей;
 * 2) пропуски внутри текущей страницы;
 * 3) замыкающие пропуски — только при полном чтении и заданной правой границе.
 * Непрочитанные из-за лимита дни пропусками не объявляются; на первой странице даты до первой
 * наблюдаемой записи отсутствующими не объявляются (граница покрытия источника не подтверждена).
 */
export function pageGaps(input: GapInput): string[] {
  const { dates, previousLastDate, to, truncated } = input;
  if (dates.length === 0) return [];
  const present = new Set(dates);
  const sorted = [...dates].sort();
  const firstDate = sorted[0]!;
  const lastDate = sorted[sorted.length - 1]!;
  const lastDateExclusive = addDays(lastDate, 1);
  const gaps: string[] = [];
  if (previousLastDate !== null && previousLastDate < firstDate) collect(addDays(previousLastDate, 1), firstDate, present, gaps);
  collect(firstDate, lastDateExclusive, present, gaps);
  if (!truncated && to !== null && to > lastDateExclusive) collect(lastDateExclusive, to, present, gaps);
  return gaps;
}
