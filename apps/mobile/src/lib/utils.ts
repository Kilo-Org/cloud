import { relativeTimeFormat } from '@/lib/intl-cache';
import { firstNonEmpty, parseTimestamp } from '@kilocode/app-shared/utils';
import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

import { i18n } from '@/i18n';
import { firstGrapheme } from '@/lib/format';
import { RELATIVE_TIME_UNITS } from '@/lib/relative-time-units';

function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Build a Date from a backend epoch-millisecond value. */
function epochMsToDate(epochMs: number): Date {
  return new Date(epochMs);
}

/**
 * Returns a human-readable relative time string like "3 days ago" or "in 2
 * hours". Uses `Intl.RelativeTimeFormat` with the active i18n language (or the
 * passed locale) so the unit words and direction are localized. The shared
 * formatter loads the Hermes polyfill and active locale on demand. Sub-minute
 * gaps use the catalog's `common.justNow` because RelativeTimeFormat has no
 * sub-minute bucket.
 *
 * The sign decides the direction: an instant ahead of the clock is a wait the
 * user is looking forward to (a scheduled wake reads "in 2 hours"), so the
 * magnitude picks the unit and a future value is formatted positive. An event
 * that already happened goes through `timeAgo`, which never reads forward.
 */
function relativeTime(date: Date, locale?: string, nowMs: number = Date.now()): string {
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const seconds = Math.floor((nowMs - date.getTime()) / 1000);
  const magnitude = Math.abs(seconds);
  if (magnitude < 60) {
    return i18n.t('common.justNow');
  }
  const resolvedLocale = locale ?? i18n.language;
  const formatter = relativeTimeFormat(resolvedLocale, { numeric: 'auto' });
  for (const { unit, seconds: unitSeconds } of RELATIVE_TIME_UNITS) {
    const value = Math.floor(magnitude / unitSeconds);
    if (value >= 1) {
      return formatter.format(seconds < 0 ? value : -value, unit);
    }
  }
  return i18n.t('common.justNow');
}

/**
 * The relative time of an event that already happened, like "3 days ago".
 *
 * `nowMs` is the caller's clock. A relative label must be derived from a value
 * the render traces (the ticker's `now`), never from a live `Date.now()` read:
 * React Compiler is enabled for this app and memoizes render expressions
 * against their traced inputs, so a label computed from an untracked clock is
 * cached with the row's unchanged props and the on-screen text freezes
 * (conversation list, 2026-09-16). Callers that pass `nowMs` own the tick.
 *
 * That clock is sampled once a tick, so it trails the wall clock by up to a
 * tick, and by more when the OS holds the timer back. An event stamped after
 * the sample — a chat that answered a moment ago — is therefore read as now,
 * never as "in 1 minute".
 */
function timeAgo(date: Date, locale?: string, nowMs: number = Date.now()): string {
  return relativeTime(date, locale, Math.max(nowMs, date.getTime()));
}

// eslint-disable-next-line no-empty-function -- intentional no-op
async function asyncNoop() {}

/**
 * Looks up a possibly-unknown key in a literal dictionary without widening its
 * type. Only an own property resolves, so untrusted keys such as `constructor`
 * or `toString` read as unknown rather than as inherited `Object.prototype`
 * members.
 */
function lookup<V>(dictionary: Readonly<Record<string, V>>, key: string): V | undefined {
  return Object.hasOwn(dictionary, key)
    ? (dictionary as Readonly<Record<string, V | undefined>>)[key]
    : undefined;
}

/** Builds a new object containing only the given keys of `obj`. */
function pick<T extends object, K extends keyof T>(obj: T, keys: readonly K[]): Pick<T, K> {
  const result: Partial<T> = {};
  for (const key of keys) {
    result[key] = obj[key];
  }
  return result as Pick<T, K>;
}

/** Uppercases the first letter, e.g. for enum-like values used as labels. */
function capitalize(value: string): string {
  const first = firstGrapheme(value, i18n.language);
  return first.toLocaleUpperCase(i18n.language) + value.slice(first.length);
}

export {
  asyncNoop,
  capitalize,
  cn,
  epochMsToDate,
  firstNonEmpty,
  lookup,
  parseTimestamp,
  pick,
  relativeTime,
  timeAgo,
};
