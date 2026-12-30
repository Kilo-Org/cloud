import { computeHourlyUsdFromCentsPerSecond } from '@kilocode/app-shared/cloud-agent';
import { fromMicrodollars } from '@kilocode/app-shared/utils';

import { formatPrefixedMoney, formatPrefixedUsd } from '@/lib/format';

/**
 * A compute charge in web's six-digit precision. Sub-cent segments are real
 * charges, so the row keeps all six fraction digits instead of rounding a real
 * charge to a zero balance.
 */
export function formatComputeAmount(microdollars: number, locale: string): string {
  return formatPrefixedUsd(fromMicrodollars(microdollars), locale, {
    minimumFractionDigits: 6,
    maximumFractionDigits: 6,
  });
}

/** The hourly rate a compute charge row was billed at, matching the session compute sheet. */
export function formatComputeHourlyRate(rateCentsPerSecond: number, locale: string): string {
  return formatPrefixedMoney(computeHourlyUsdFromCentsPerSecond(rateCentsPerSecond), locale);
}

/**
 * A cost in the shape its own scale reads: the warehouse stores microdollars
 * and web's usage dashboard shows dollars, so the same conversion keeps the two
 * surfaces telling the same number.
 */
export function formatUsageCost(value: number, locale: string): string {
  return formatPrefixedMoney(fromMicrodollars(value), locale);
}

/**
 * A per-request average, which is usually a fraction of a cent: web formats
 * this one field with four fraction digits (`formatMicrodollars(value, 4)`), so
 * four digits keep a real $0.0043 from reading as no cost. The symbol leads like
 * every other amount on the screen.
 */
export function formatUsageCostPrecise(value: number, locale: string): string {
  return formatPrefixedUsd(fromMicrodollars(value), locale, {
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  });
}

const DIMENSION_SEPARATOR_PATTERN = /[-_]+/g;

export const HUMANIZED_DIMENSION_CACHE_MAX_LOCALES = 8;
export const HUMANIZED_DIMENSION_CACHE_MAX_ENTRIES_PER_LOCALE = 256;
export const HUMANIZED_DIMENSION_CACHE_MAX_KEY_LENGTH = 256;
export const HUMANIZED_DIMENSION_CACHE_TTL_MS = 5 * 60 * 1000;

type CachedDimensionLabel = {
  label: string;
  createdAt: number;
};

const humanizedDimensionCache = new Map<string, Map<string, CachedDimensionLabel>>();

/** Clears every cached humanized dimension label. */
export function clearHumanizedDimensionCache(): void {
  humanizedDimensionCache.clear();
}

function computeHumanizedDimension(value: string, locale: string): string {
  return value
    .replaceAll(DIMENSION_SEPARATOR_PATTERN, ' ')
    .split(' ')
    .filter(Boolean)
    .map(word => word.charAt(0).toLocaleUpperCase(locale) + word.slice(1).toLocaleLowerCase(locale))
    .join(' ');
}

function touchLocale(locale: string, entries: Map<string, CachedDimensionLabel>): void {
  if (humanizedDimensionCache.has(locale)) {
    humanizedDimensionCache.delete(locale);
  }
  humanizedDimensionCache.set(locale, entries);
}

function evictLocaleIfNeeded(): void {
  while (humanizedDimensionCache.size >= HUMANIZED_DIMENSION_CACHE_MAX_LOCALES) {
    const oldestLocale = humanizedDimensionCache.keys().next().value;
    if (oldestLocale === undefined) {
      return;
    }
    humanizedDimensionCache.delete(oldestLocale);
  }
}

/**
 * Turns a dimension key into a label. The warehouse stores slug-ish feature and
 * mode names (`code-review`, `smoke_mode`), and web's dashboard title-cases them
 * for display. Casing follows the reader's language: a Turkish `i` upper-cases
 * to `İ`, which a bare `toUpperCase()` would get wrong.
 */
export function humanizeDimension(value: string, locale: string): string {
  if (!value) {
    return value;
  }

  const cacheable = value.length <= HUMANIZED_DIMENSION_CACHE_MAX_KEY_LENGTH;
  if (cacheable) {
    const entries = humanizedDimensionCache.get(locale);
    if (entries) {
      const entry = entries.get(value);
      if (entry) {
        const now = Date.now();
        if (now >= entry.createdAt && now - entry.createdAt < HUMANIZED_DIMENSION_CACHE_TTL_MS) {
          entries.delete(value);
          entries.set(value, entry);
          touchLocale(locale, entries);
          return entry.label;
        }
        entries.delete(value);
      }
    }
  }

  const label = computeHumanizedDimension(value, locale);
  if (!cacheable) {
    return label;
  }

  let entries = humanizedDimensionCache.get(locale);
  if (!entries) {
    evictLocaleIfNeeded();
    entries = new Map();
    humanizedDimensionCache.set(locale, entries);
  } else if (humanizedDimensionCache.size > 1) {
    touchLocale(locale, entries);
  }

  while (entries.size >= HUMANIZED_DIMENSION_CACHE_MAX_ENTRIES_PER_LOCALE) {
    const oldestValue = entries.keys().next().value;
    if (oldestValue === undefined) {
      break;
    }
    entries.delete(oldestValue);
  }
  entries.set(value, { label, createdAt: Date.now() });
  return label;
}
