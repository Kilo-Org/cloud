import { COMPUTE_CHARGES_MAX_RANGE_MS } from '@kilocode/app-shared/cloud-agent';
import type { PeriodOption } from './types';

export type DateRange = {
  startDate: string; // ISO
  endDate: string; // ISO
};

const HOUR_MS = 60 * 60 * 1000;

/**
 * Day buckets are aligned to UTC calendar days, and the server widens day and
 * month windows to whole UTC days and months, so snapping boundaries to UTC
 * midnight keeps the filter window consistent with the buckets the UI will
 * display. Using local midnight would let a negative-offset viewer's "today"
 * span two UTC days.
 *
 * Rolling windows end at the next whole UTC hour (the server rounds live-read
 * bounds up to the hour the same way), so every mount within an hour sends the
 * same query keys and React Query can reuse its cache. The end may therefore be
 * up to an hour in the future; it is a query bound, not a display value. They
 * start an hour before the period would from that end, so they always cover the
 * period back from `now`, as an unrounded window would.
 */
export function periodToDateRange(period: PeriodOption, now: Date = new Date()): DateRange {
  if (period === 'yesterday') {
    const start = new Date(now);
    start.setUTCDate(start.getUTCDate() - 1);
    start.setUTCHours(0, 0, 0, 0);
    const endOfYesterday = new Date(now);
    endOfYesterday.setUTCHours(0, 0, 0, 0);
    return { startDate: start.toISOString(), endDate: endOfYesterday.toISOString() };
  }

  const end = new Date(Math.ceil(now.getTime() / HOUR_MS) * HOUR_MS);
  const start = new Date(end.getTime() - HOUR_MS);
  switch (period) {
    case 'today':
      // Anchored on `now`: the rounded end is tomorrow's midnight in the last hour of the day.
      start.setTime(now.getTime());
      start.setUTCHours(0, 0, 0, 0);
      // Exactly at UTC midnight the end stays put, which would leave today empty.
      if (end.getTime() <= start.getTime()) end.setTime(start.getTime() + HOUR_MS);
      break;
    case '7d':
      start.setUTCDate(start.getUTCDate() - 7);
      break;
    case '30d':
      start.setUTCDate(start.getUTCDate() - 30);
      break;
    case '1y':
      start.setUTCFullYear(start.getUTCFullYear() - 1);
      // Compute charges accept at most 366 days, which the extra hour exceeds across a leap day.
      start.setTime(Math.max(start.getTime(), end.getTime() - COMPUTE_CHARGES_MAX_RANGE_MS));
      break;
  }
  return { startDate: start.toISOString(), endDate: end.toISOString() };
}
