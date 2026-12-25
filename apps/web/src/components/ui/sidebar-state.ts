import { secondsInWeek } from 'date-fns/constants';

export const SIDEBAR_COOKIE_NAME = 'sidebar_state';
export const SIDEBAR_COOKIE_MAX_AGE = secondsInWeek;

export function parseSidebarOpenCookie(value: string | undefined): boolean {
  return value !== 'false';
}

export function serializeSidebarOpenCookie(open: boolean): string {
  return `${SIDEBAR_COOKIE_NAME}=${open}; path=/; max-age=${SIDEBAR_COOKIE_MAX_AGE}`;
}
