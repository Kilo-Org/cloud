import { secondsInWeek } from 'date-fns/constants';

export const SIDEBAR_COOKIE_NAME = 'sidebar_state';
export const SIDEBAR_COOKIE_MAX_AGE = secondsInWeek;

export function parseSidebarStateCookie(value: string | undefined): boolean {
  return value !== 'false';
}
