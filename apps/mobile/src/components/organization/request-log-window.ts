import {
  REQUEST_LOGS_START_TIME_MAX_AGE_DAYS,
  REQUEST_LOGS_WINDOW_HOURS,
} from '@kilocode/app-shared/organizations';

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
 * The window the guardrail usage procedure lists: the 24 hours before
 * `startTime`, matching the server's `withinEnkryptUsageWindow` interval.
 */
export const ENKRYPT_USAGE_WINDOW_HOURS = 24;

/** One guardrail usage window in milliseconds: 24 hours, matching the server. */
export const ENKRYPT_WINDOW_MS = ENKRYPT_USAGE_WINDOW_HOURS * HOUR_MS;

/**
 * The procedure refuses a start time more than
 * `REQUEST_LOGS_START_TIME_MAX_AGE_DAYS` before its own clock, which runs
 * later than this screen's mount-time anchor. The stepper keeps an hour of
 * margin, so the oldest window it opens still names a start time the server
 * accepts.
 */
export function canStepOlderTo(windowEndMs: number, anchorMs: number): boolean {
  return windowEndMs >= anchorMs - (REQUEST_LOGS_START_TIME_MAX_AGE_DAYS * 24 - 1) * HOUR_MS;
}
