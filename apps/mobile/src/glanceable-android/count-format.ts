import { i18n } from '@/i18n';
import { RTL_LANGUAGES, type SupportedLanguage } from '@/i18n/languages';
import { dateTimeFormat, deviceUses24hourClock } from '@/lib/intl-cache';
import { parseTimestamp } from '@/lib/utils';

/**
 * Whether the active language reads right to left.
 *
 * `syncRtl` flips the native direction for the app's own views, but a widget
 * draws through the library's own flex engine, which has no direction. The
 * layout mirrors itself from this instead.
 */
export function isWidgetRtl(): boolean {
  return RTL_LANGUAGES.has(i18n.language as SupportedLanguage);
}

/** Clock time for today, date and time otherwise: a widget bitmap cannot advance a relative age offline. */
export function formatGlanceableClock(at: string): string {
  const date = parseTimestamp(at);
  const now = new Date();
  const today =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const uses24hourClock = deviceUses24hourClock();
  return dateTimeFormat(i18n.language, {
    ...(today
      ? { timeStyle: 'short' as const }
      : { dateStyle: 'short' as const, timeStyle: 'short' as const }),
    ...(uses24hourClock === null
      ? {}
      : { hourCycle: uses24hourClock ? ('h23' as const) : ('h12' as const) }),
  }).format(date);
}
