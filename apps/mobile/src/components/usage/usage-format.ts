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

/**
 * The hourly rate a compute charge row was billed at, from the per-second rate
 * the billing rows carry. 3600 seconds times cents per second divided by 100
 * cents per dollar is times 36, the same conversion the session compute sheet
 * uses for its current rates.
 */
export function formatComputeHourlyRate(rateCentsPerSecond: number, locale: string): string {
  return formatPrefixedMoney(rateCentsPerSecond * 36, locale);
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
  return value
    .replaceAll(/[-_]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map(word => word.charAt(0).toLocaleUpperCase(locale) + word.slice(1).toLocaleLowerCase(locale))
    .join(' ');
}
