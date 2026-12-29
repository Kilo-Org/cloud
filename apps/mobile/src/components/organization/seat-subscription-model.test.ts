import { describe, expect, it } from 'vitest';

import {
  formatSeatPrice,
  getNextBillingDate,
  getScheduledBillingCycleChange,
  getScheduledSeatDecrease,
  getSeatPriceCycleLabel,
  getSeatPriceInterval,
  getSeatPriceLineItems,
  getSeatPriceTotalCents,
  getSeatUtilizationPercent,
  type OrgSeatSubscriptionDetail,
} from '@/components/organization/seat-subscription-model';
import { i18n } from '@/i18n';
import { formatDate } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

type LineItem = NonNullable<
  NonNullable<OrgSeatSubscriptionDetail['subscription']>['items']['data'][number]
>;

const PERIOD_END = 1_767_225_600;

function item(overrides: {
  id: string;
  quantity?: number | null;
  unitAmount?: number | null;
  product?: unknown;
  interval?: string | null;
  periodEnd?: number | null;
}): LineItem {
  return {
    id: overrides.id,
    quantity: overrides.quantity,
    current_period_end: overrides.periodEnd,
    price: {
      product: overrides.product ?? 'prod_teams',
      unit_amount: overrides.unitAmount,
      recurring: { interval: overrides.interval ?? 'month' },
    },
  };
}

function subscription(
  overrides: Partial<OrgSeatSubscriptionDetail> = {}
): OrgSeatSubscriptionDetail {
  return {
    subscription: {
      status: 'active',
      cancel_at_period_end: false,
      current_period_end: PERIOD_END,
      schedule: null,
      items: {
        data: [
          item({
            id: 'si_seats',
            quantity: 3,
            unitAmount: 1800,
            interval: 'month',
            periodEnd: PERIOD_END,
          }),
        ],
      },
    },
    seatsUsed: 3,
    totalSeats: 5,
    nextSeatCount: null,
    nextSeatCountEffectiveAt: null,
    paidSeatItemId: 'si_seats',
    ...overrides,
  };
}

describe('getSeatPriceLineItems', () => {
  it('includes the paid seat item and same-product line items, excluding add-ons', () => {
    const items = [
      item({ id: 'si_paid', quantity: 3, unitAmount: 1800, product: 'prod_teams' }),
      item({ id: 'si_free', quantity: 2, unitAmount: 0, product: 'prod_teams' }),
      item({ id: 'si_pass', quantity: 3, unitAmount: 4900, product: 'prod_kilo_pass' }),
    ];

    expect(getSeatPriceLineItems(items, 'si_paid').map(entry => entry.id)).toEqual([
      'si_paid',
      'si_free',
    ]);
  });

  it('falls back to only the paid item when its product id is not a string', () => {
    const items = [
      item({ id: 'si_paid', quantity: 3, unitAmount: 1800, product: { id: 'prod_teams' } }),
      item({ id: 'si_other', quantity: 1, unitAmount: 1800, product: 'prod_teams' }),
    ];

    expect(getSeatPriceLineItems(items, 'si_paid').map(entry => entry.id)).toEqual(['si_paid']);
  });

  it('treats a blank product id as missing and keeps only the paid item', () => {
    const items = [
      item({ id: 'si_paid', quantity: 3, unitAmount: 1800, product: '   ' }),
      item({ id: 'si_other', quantity: 1, unitAmount: 1800, product: '   ' }),
    ];

    expect(getSeatPriceLineItems(items, 'si_paid').map(entry => entry.id)).toEqual(['si_paid']);
  });

  it('returns no items when the paid seat item is absent', () => {
    const items = [item({ id: 'si_pass', quantity: 3, unitAmount: 4900, product: 'prod_pass' })];

    expect(getSeatPriceLineItems(items, null)).toEqual([]);
    expect(getSeatPriceLineItems(items, 'si_missing')).toEqual([]);
  });
});

describe('getSeatPriceInterval', () => {
  it('treats a yearly interval as annual and everything else as monthly', () => {
    expect(getSeatPriceInterval(item({ id: 'si_year', interval: 'year' }))).toBe('year');
    expect(getSeatPriceInterval(item({ id: 'si_month', interval: 'month' }))).toBe('month');
    expect(getSeatPriceInterval(item({ id: 'si_null', interval: null }))).toBe('month');
    expect(getSeatPriceInterval(null)).toBe('month');
  });
});

describe('seat price total and formatting', () => {
  it('sums matching-product seat items and skips add-ons', () => {
    const items = [
      item({ id: 'si_paid', quantity: 2, unitAmount: 1800, product: 'prod_teams' }),
      item({ id: 'si_extra', quantity: 1, unitAmount: 1800, product: 'prod_teams' }),
      item({ id: 'si_pass', quantity: 3, unitAmount: 4900, product: 'prod_kilo_pass' }),
    ];

    expect(getSeatPriceTotalCents(items, 'si_paid')).toBe(5400);
    expect(formatSeatPrice(items, 'si_paid')).toBe('$54.00');
  });

  it('treats missing quantity and unit amount as zero', () => {
    const items = [
      item({ id: 'si_missing_qty', quantity: null, unitAmount: 1800 }),
      item({ id: 'si_missing_amount', quantity: 3, unitAmount: null, product: 'prod_teams' }),
    ];

    expect(getSeatPriceTotalCents(items, 'si_missing_qty')).toBe(0);
    expect(formatSeatPrice(items, 'si_missing_qty')).toBe('$0.00');
  });

  it('formats a yearly seat price total', () => {
    const items = [
      item({
        id: 'si_year',
        quantity: 3,
        unitAmount: 18000,
        interval: 'year',
        product: 'prod_teams',
      }),
    ];

    expect(formatSeatPrice(items, 'si_year')).toBe('$540.00');
    expect(getSeatPriceCycleLabel(getSeatPriceInterval(items[0] ?? null))).toBe(
      i18n.t('organization.billing.seatSubscription.cycleAnnual')
    );
    expect(getSeatPriceCycleLabel('month')).toBe(i18n.t('kiloPass.cadenceMonthly'));
  });
});

describe('getSeatUtilizationPercent', () => {
  it('computes the rounded percentage and clamps to 0..100', () => {
    expect(getSeatUtilizationPercent(3, 5)).toBe(60);
    expect(getSeatUtilizationPercent(0, 5)).toBe(0);
    expect(getSeatUtilizationPercent(7, 5)).toBe(100);
    expect(getSeatUtilizationPercent(-1, 5)).toBe(0);
  });

  it('returns 0 when there are no seats', () => {
    expect(getSeatUtilizationPercent(3, 0)).toBe(0);
    expect(getSeatUtilizationPercent(3, -1)).toBe(0);
  });
});

describe('getNextBillingDate', () => {
  it('formats the paid seat item period end', () => {
    const expected = formatDate(parseTimestamp(PERIOD_END * 1000), i18n.language, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });

    expect(getNextBillingDate(subscription())).toBe(expected);
  });

  it('falls back to the subscription period end and returns null without one', () => {
    const expected = formatDate(parseTimestamp(PERIOD_END * 1000), i18n.language, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
    const fallback = subscription({
      subscription: {
        status: 'active',
        current_period_end: PERIOD_END,
        items: { data: [item({ id: 'si_other', periodEnd: null })] },
      },
      paidSeatItemId: 'si_missing',
    });

    expect(getNextBillingDate(fallback)).toBe(expected);
    expect(getNextBillingDate(subscription({ subscription: null }))).toBeNull();
    expect(
      getNextBillingDate(
        subscription({
          subscription: {
            status: 'active',
            current_period_end: null,
            items: { data: [] },
          },
        })
      )
    ).toBeNull();
  });
});

describe('getScheduledSeatDecrease', () => {
  it('formats the pending seat count and effective date', () => {
    const scheduled = subscription({
      nextSeatCount: 3,
      nextSeatCountEffectiveAt: '2026-11-01T00:00:00.000Z',
    });

    expect(getScheduledSeatDecrease(scheduled)).toBe(
      i18n.t('organization.billing.seatsDropTo', {
        seats: '3',
        date: formatDate(parseTimestamp('2026-11-01T00:00:00.000Z'), 'en-u-nu-latn', {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
        }),
      })
    );
  });

  it('returns null without a pending seat count or readable date', () => {
    expect(getScheduledSeatDecrease(subscription())).toBeNull();
    expect(
      getScheduledSeatDecrease(
        subscription({
          nextSeatCount: 3,
          nextSeatCountEffectiveAt: 'not-a-date',
        })
      )
    ).toBeNull();
  });
});

describe('getScheduledBillingCycleChange', () => {
  it('names the opposite cycle while a schedule is pending', () => {
    const scheduled = subscription({
      subscription: {
        status: 'active',
        current_period_end: PERIOD_END,
        schedule: 'sub_sched_1',
        items: {
          data: [item({ id: 'si_seats', quantity: 3, unitAmount: 1800, interval: 'month' })],
        },
      },
    });
    const yearly = subscription({
      subscription: {
        status: 'active',
        current_period_end: PERIOD_END,
        schedule: 'sub_sched_1',
        items: {
          data: [item({ id: 'si_seats', quantity: 3, unitAmount: 18000, interval: 'year' })],
        },
      },
    });

    expect(getScheduledBillingCycleChange(scheduled)).toBe(
      i18n.t('organization.billing.seatSubscription.switchingToAnnual')
    );
    expect(getScheduledBillingCycleChange(yearly)).toBe(
      i18n.t('organization.billing.seatSubscription.switchingToMonthly')
    );
  });

  it('returns null without a schedule or subscription', () => {
    expect(getScheduledBillingCycleChange(subscription())).toBeNull();
    expect(getScheduledBillingCycleChange(subscription({ subscription: null }))).toBeNull();
  });
});
