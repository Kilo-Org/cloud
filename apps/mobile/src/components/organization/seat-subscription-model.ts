import { type Href } from 'expo-router';

import { i18n } from '@/i18n';
import { formatDate, formatNumber, formatPrefixedMoney } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

/**
 * A Stripe subscription line item, narrowed to the fields this screen reads:
 * the seat price and its recurring interval. The shape mirrors web
 * `seat-price.ts` so both surfaces select and sum the same line items.
 */
type SeatPriceLineItem = Readonly<{
  id: string;
  quantity?: number | null;
  current_period_end?: number | null;
  price?: Readonly<{
    product?: unknown;
    unit_amount?: number | null;
    recurring?: Readonly<{ interval?: string | null }> | null;
  }> | null;
}>;

type SeatSubscriptionRecord = Readonly<{
  status: string;
  cancel_at_period_end?: boolean | null;
  current_period_end?: number | null;
  schedule?: unknown;
  items: Readonly<{ data: readonly SeatPriceLineItem[] }>;
}>;

/** The `organizations.subscription.get` payload, as far as this screen reads it. */
export type OrgSeatSubscriptionDetail = Readonly<{
  subscription: SeatSubscriptionRecord | null;
  seatsUsed: number;
  totalSeats: number;
  nextSeatCount: number | null;
  nextSeatCountEffectiveAt: string | null;
  paidSeatItemId: string | null;
}>;

type SeatPriceInterval = 'month' | 'year';

export const SEAT_SUBSCRIPTION_PATH =
  '/(app)/(tabs)/(3_profile)/organization/seat-subscription' as const;

/** The in-app seat subscription details destination, scoped to one organization. */
export function seatSubscriptionHref(organizationId: string): Href {
  return `${SEAT_SUBSCRIPTION_PATH}?org=${encodeURIComponent(organizationId)}` as Href;
}

/**
 * A locale tag whose digits stay Latin, matching the Western digits the seat
 * count and price already render beside localized dates and copy.
 */
function latinDigitLocale(locale: string): string {
  let base = locale || 'en';
  if (locale === 'pt') {
    base = 'pt-PT';
  } else if (locale === 'sr') {
    base = 'sr-Latn';
  }
  return `${base}-u-nu-latn`;
}

function getProductId(item: SeatPriceLineItem | null): string | null {
  const product = item?.price?.product;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Stripe's price.product is either a string id or an expanded product object, and no discriminant separates them
  return typeof product === 'string' && product.trim() !== '' ? product : null;
}

function getItemAmountCents(item: SeatPriceLineItem): number {
  return (item.price?.unit_amount ?? 0) * (item.quantity ?? 0);
}

/**
 * The seat line items that make up the subscription price: the paid seat item
 * and any other item sharing its product. Add-on products are excluded.
 */
export function getSeatPriceLineItems(
  items: readonly SeatPriceLineItem[],
  paidSeatItemId: string | null
): SeatPriceLineItem[] {
  const paidSeatItem = paidSeatItemId
    ? (items.find(item => item.id === paidSeatItemId) ?? null)
    : null;
  if (!paidSeatItem) {
    return [];
  }

  const paidProductId = getProductId(paidSeatItem);
  if (!paidProductId) {
    return [paidSeatItem];
  }

  return items.filter(item => item.id === paidSeatItem.id || getProductId(item) === paidProductId);
}

export function getSeatPriceInterval(
  paidSeatItem: Pick<SeatPriceLineItem, 'price'> | null
): SeatPriceInterval {
  return paidSeatItem?.price?.recurring?.interval === 'year' ? 'year' : 'month';
}

/** The subscription price in cents, summed across the seat line items. */
export function getSeatPriceTotalCents(
  items: readonly SeatPriceLineItem[],
  paidSeatItemId: string | null
): number {
  return getSeatPriceLineItems(items, paidSeatItemId).reduce(
    (sum, item) => sum + getItemAmountCents(item),
    0
  );
}

/** The seat price formatted for the active language, e.g. `$54.00`. */
export function formatSeatPrice(
  items: readonly SeatPriceLineItem[],
  paidSeatItemId: string | null
): string {
  return formatPrefixedMoney(
    getSeatPriceTotalCents(items, paidSeatItemId) / 100,
    latinDigitLocale(i18n.language)
  );
}

/** The localized billing-cycle label for an interval. */
export function getSeatPriceCycleLabel(interval: SeatPriceInterval): string {
  return interval === 'year'
    ? i18n.t('organization.billing.seatSubscription.cycleAnnual')
    : i18n.t('kiloPass.cadenceMonthly');
}

/** Seat utilization as a whole percentage, clamped to 0..100. */
export function getSeatUtilizationPercent(used: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round((used / total) * 100)));
}

function paidSeatLineItem(input: OrgSeatSubscriptionDetail): SeatPriceLineItem | null {
  const subscription = input.subscription;
  if (subscription == null) {
    return null;
  }
  return (
    subscription.items.data.find(entry => entry.id === input.paidSeatItemId) ??
    subscription.items.data[0] ??
    null
  );
}

function periodEndSeconds(input: OrgSeatSubscriptionDetail): number | null {
  const subscription = input.subscription;
  if (subscription == null) {
    return null;
  }
  const seatItem = paidSeatLineItem(input);
  const seconds = seatItem?.current_period_end ?? subscription.current_period_end ?? null;
  return seconds != null && Number.isFinite(seconds) ? seconds : null;
}

/** The next billing date from the paid seat line item, or null when unreadable. */
export function getNextBillingDate(input: OrgSeatSubscriptionDetail): string | null {
  const seconds = periodEndSeconds(input);
  if (seconds == null) {
    return null;
  }
  // `parseTimestamp` accepts epoch milliseconds, so Hermes never sees a raw
  // PostgreSQL timestamp string through `new Date()`.
  const date = parseTimestamp(seconds * 1000);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return formatDate(date, latinDigitLocale(i18n.language), {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

/**
 * The scheduled seat decrease sentence, or null when Stripe carries no pending
 * seat count change. Dates and counts keep Latin digits so they match the
 * rest of the readout in every language.
 */
export function getScheduledSeatDecrease(input: OrgSeatSubscriptionDetail): string | null {
  if (input.nextSeatCount == null || input.nextSeatCountEffectiveAt == null) {
    return null;
  }
  const date = parseTimestamp(input.nextSeatCountEffectiveAt);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const locale = latinDigitLocale(i18n.language);
  return i18n.t('organization.billing.seatsDropTo', {
    seats: formatNumber(input.nextSeatCount, locale),
    date: formatDate(date, locale, { year: 'numeric', month: 'short', day: 'numeric' }),
  });
}

/**
 * The scheduled billing-cycle change sentence, or null when Stripe carries no
 * active schedule. The target is the opposite of the current seat interval.
 */
export function getScheduledBillingCycleChange(input: OrgSeatSubscriptionDetail): string | null {
  const subscription = input.subscription;
  if (subscription?.schedule == null) {
    return null;
  }
  const currentInterval = getSeatPriceInterval(paidSeatLineItem(input));
  return i18n.t(
    currentInterval === 'year'
      ? 'organization.billing.seatSubscription.switchingToMonthly'
      : 'organization.billing.seatSubscription.switchingToAnnual'
  );
}
