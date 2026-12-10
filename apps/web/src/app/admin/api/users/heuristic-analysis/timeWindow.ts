import { DEFAULT_TIME_WINDOW, TIME_WINDOW_OPTIONS, type TimeWindow } from './types';

export function parseTimeWindow(value: string | null): TimeWindow {
  if (value && (TIME_WINDOW_OPTIONS as readonly string[]).includes(value)) {
    return value as TimeWindow;
  }
  return DEFAULT_TIME_WINDOW;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const TIME_WINDOW_DAYS = { '7d': 7, '30d': 30, '90d': 90, all: null } as const;

/** The start of the window as an ISO timestamp, or null for all time. */
export function timeWindowSince(window: TimeWindow, nowMs: number): string | null {
  const days = TIME_WINDOW_DAYS[window];
  return days === null ? null : new Date(nowMs - days * DAY_MS).toISOString();
}

export function timeWindowToInterval(window: TimeWindow): string | null {
  switch (window) {
    case '7d':
      return '7 days';
    case '30d':
      return '30 days';
    case '90d':
      return '90 days';
    case 'all':
      return null;
  }
}
