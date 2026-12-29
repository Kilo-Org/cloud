import {
  REQUEST_LOGS_START_TIME_MAX_AGE_DAYS,
  REQUEST_LOGS_WINDOW_HOURS,
} from '@kilocode/app-shared/organizations';

import { numberFormat } from '@/lib/intl-cache';

/**
 * The window arithmetic behind the request-log pager: the window the procedure
 * lists, and the age bound its start time must stay inside.
 */

/** One hour in milliseconds; the safety margin below is one hour. */
export const HOUR_MS = 60 * 60 * 1000;

/**
 * The window the procedure lists: `organizations.requestLogs.list` answers the
 * rows created in the window before `startTime`, so a window end is the
 * screen's paging control and one step is one shared window.
 */
export const WINDOW_MS = REQUEST_LOGS_WINDOW_HOURS * HOUR_MS;

/**
 * The oldest window end a jump or a step may reach. The procedure refuses a
 * start time more than `REQUEST_LOGS_START_TIME_MAX_AGE_DAYS` before its own
 * clock, which runs later than this screen's mount-time anchor. Keeping an
 * hour of margin inside the bound means that start time (one window before the
 * end) stays inside the server's accepted age even after the window opens.
 */
export function oldestReachableWindowEndMs(anchorMs: number): number {
  return anchorMs - (REQUEST_LOGS_START_TIME_MAX_AGE_DAYS * 24 - 1) * HOUR_MS;
}

export function canStepOlderTo(windowEndMs: number, anchorMs: number): boolean {
  return windowEndMs >= oldestReachableWindowEndMs(anchorMs);
}

/** Every jumped or stepped window end stays between the history bound and now. */
export function clampWindowEndMs(windowEndMs: number, anchorMs: number): number {
  if (!Number.isFinite(windowEndMs)) {
    return anchorMs;
  }
  return Math.min(anchorMs, Math.max(oldestReachableWindowEndMs(anchorMs), windowEndMs));
}

/** Whether the window already ends at the mount-time anchor ("now"). */
export function isWindowAtAnchor(windowEndMs: number, anchorMs: number): boolean {
  return windowEndMs >= anchorMs;
}

/**
 * The locale a request-log date or clock formats with. The numbering system
 * is read from the number formatter the same screen uses for token counts and
 * costs, so a clock, a date and a count in one row never mix digit scripts on
 * a runtime whose date formatter resolves `ar` differently from its number
 * formatter.
 */
export function requestLogDateLocale(locale: string): string {
  const numberingSystem = numberFormat(locale, {}).resolvedOptions().numberingSystem;
  return numberingSystem ? `${locale}-u-nu-${numberingSystem}` : locale;
}

/**
 * Applies the date Android's first picker reported while keeping the local
 * time component of the window the picker opened on.
 */
export function mergePickedDate(currentMs: number, picked: Date): number {
  const current = new Date(currentMs);
  return new Date(
    picked.getFullYear(),
    picked.getMonth(),
    picked.getDate(),
    current.getHours(),
    current.getMinutes(),
    current.getSeconds(),
    current.getMilliseconds()
  ).getTime();
}

/**
 * Applies the time Android's second picker reported while keeping the local
 * date component of the date its first picker already merged.
 */
export function mergePickedTime(currentMs: number, picked: Date): number {
  const current = new Date(currentMs);
  return new Date(
    current.getFullYear(),
    current.getMonth(),
    current.getDate(),
    picked.getHours(),
    picked.getMinutes(),
    picked.getSeconds(),
    picked.getMilliseconds()
  ).getTime();
}
