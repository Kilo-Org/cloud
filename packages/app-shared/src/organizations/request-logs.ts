/**
 * Request-log contract shared by the web procedures and the mobile client.
 * These values bound every listed window: at most this many rows per window,
 * each covering this many hours, over a start time no older than this many days.
 */
export const REQUEST_LOGS_LIMIT = 100;
export const REQUEST_LOGS_WINDOW_HOURS = 1;
export const REQUEST_LOGS_START_TIME_MAX_AGE_DAYS = 365;
