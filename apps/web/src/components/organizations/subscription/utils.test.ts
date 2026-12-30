import { describe, expect, it } from '@jest/globals';
import type Stripe from 'stripe';
import type { SubscriptionWithPeriod } from './types';
import {
  deriveSubscriptionBillingState,
  detectPendingCycleChange,
  formatDate,
  hasActiveSubscriptionSchedule,
} from './utils';

const ITEM_PERIOD_END = 1735689600;
const SUBSCRIPTION_PERIOD_END = 1735776000;

function makeItem(overrides: Record<string, unknown> = {}): Stripe.SubscriptionItem {
  return {
    price: {
      id: 'price_month',
      unit_amount: 1000,
      recurring: { interval: 'month' },
    },
    quantity: 5,
    ...overrides,
  } as unknown as Stripe.SubscriptionItem;
}

function makeSubscription(overrides: Partial<SubscriptionWithPeriod> = {}): SubscriptionWithPeriod {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    status: 'active',
    cancel_at: null,
    cancel_at_period_end: false,
    collection_method: 'charge_automatically',
    created: 0,
    ended_at: null,
    items: {
      data: [makeItem({ current_period_end: ITEM_PERIOD_END })],
    },
    schedule: null,
    current_period_end: SUBSCRIPTION_PERIOD_END,
    ...overrides,
  } as unknown as SubscriptionWithPeriod;
}

function makeSchedule(status: string, phase2PriceId = 'price_year') {
  return {
    status,
    phases: [
      { items: [{ price: 'price_month' }] },
      { items: [{ price: phase2PriceId }], start_date: ITEM_PERIOD_END },
    ],
  } as unknown as NonNullable<SubscriptionWithPeriod['schedule']>;
}

describe('deriveSubscriptionBillingState', () => {
  it('treats cancel_at as a pending cancellation even without cancel_at_period_end', () => {
    const cancelAt = makeSubscription({ cancel_at: ITEM_PERIOD_END, cancel_at_period_end: false });
    const state = deriveSubscriptionBillingState(cancelAt, 'owner');

    expect(state.willCancelAtPeriodEnd).toBe(true);
    expect(state.canCancelSubscription).toBe(false);
    expect(state.canStopCancellation).toBe(true);
    expect(state.canChangeBillingCycle).toBe(false);
  });

  it('treats cancel_at_period_end as a pending cancellation', () => {
    const state = deriveSubscriptionBillingState(
      makeSubscription({ cancel_at_period_end: true }),
      'owner'
    );

    expect(state.willCancelAtPeriodEnd).toBe(true);
    expect(state.canCancelSubscription).toBe(false);
    expect(state.canStopCancellation).toBe(true);
  });

  it('allows billing actions when no cancellation is scheduled', () => {
    const state = deriveSubscriptionBillingState(makeSubscription(), 'owner');

    expect(state.willCancelAtPeriodEnd).toBe(false);
    expect(state.canCancelSubscription).toBe(true);
    expect(state.canStopCancellation).toBe(false);
    expect(state.canChangeBillingCycle).toBe(true);
  });

  it('prefers the first subscription item period end and falls back to the subscription', () => {
    const withItemPeriod = deriveSubscriptionBillingState(makeSubscription(), 'owner');
    expect(withItemPeriod.currentPeriodEnd).toBe(ITEM_PERIOD_END);
    expect(withItemPeriod.effectiveDateLabel).toBe(formatDate(ITEM_PERIOD_END));

    const withoutItemPeriod = deriveSubscriptionBillingState(
      makeSubscription({ items: { data: [makeItem()] } as never }),
      'owner'
    );
    expect(withoutItemPeriod.currentPeriodEnd).toBe(SUBSCRIPTION_PERIOD_END);
    expect(withoutItemPeriod.effectiveDateLabel).toBe(formatDate(SUBSCRIPTION_PERIOD_END));
  });

  it('prefers the paid seat item for interval and ignores paid add-ons in the seat count', () => {
    const state = deriveSubscriptionBillingState(
      makeSubscription({
        items: {
          data: [
            makeItem({
              id: 'si_free',
              price: { id: 'price_free', unit_amount: 0, recurring: { interval: 'month' } },
              quantity: 2,
            }),
            makeItem({
              id: 'si_seat',
              price: { id: 'price_year', unit_amount: 10000, recurring: { interval: 'year' } },
              quantity: 3,
            }),
            makeItem({
              id: 'si_addon',
              price: { id: 'price_year_addon', unit_amount: 500, recurring: { interval: 'year' } },
              quantity: 4,
            }),
          ],
        } as never,
      }),
      'owner',
      'si_seat'
    );

    expect(state.currentBillingInterval).toBe('year');
    expect(state.isMonthly).toBe(false);
    expect(state.subscriptionQuantity).toBe(3);
  });

  it.each([null, undefined, 'si_missing'])(
    'does not fall back to a positive-price add-on when paidSeatItemId is %p',
    paidSeatItemId => {
      const state = deriveSubscriptionBillingState(
        makeSubscription({
          items: {
            data: [
              makeItem({
                id: 'si_month',
                price: { id: 'price_month', unit_amount: 0, recurring: { interval: 'month' } },
                quantity: 1,
              }),
              makeItem({
                id: 'si_addon',
                price: { id: 'price_addon', unit_amount: 500, recurring: { interval: 'year' } },
                quantity: 4,
              }),
            ],
          } as never,
        }),
        'owner',
        paidSeatItemId
      );

      expect(state.subscriptionQuantity).toBe(0);
      expect(state.currentBillingInterval).toBe('month');
    }
  );

  it('counts only the seat line item when a paid Kilo Pass item shares the seat quantity', () => {
    const state = deriveSubscriptionBillingState(
      makeSubscription({
        items: {
          data: [
            makeItem({
              id: 'si_seat',
              price: {
                id: 'price_year',
                product: 'prod_seat',
                unit_amount: 10000,
                recurring: { interval: 'year' },
              },
              quantity: 5,
            }),
            makeItem({
              id: 'si_pass',
              price: {
                id: 'price_pass',
                product: 'prod_pass',
                unit_amount: 20000,
                recurring: { interval: 'year' },
              },
              quantity: 5,
            }),
          ],
        } as never,
      }),
      'owner',
      'si_seat'
    );

    expect(state.subscriptionQuantity).toBe(5);
  });

  it('uses the paid seat item id when a paid add-on precedes the seat line item', () => {
    const state = deriveSubscriptionBillingState(
      makeSubscription({
        items: {
          data: [
            makeItem({
              id: 'si_pass',
              price: {
                id: 'price_pass',
                product: 'prod_pass',
                unit_amount: 20000,
                recurring: { interval: 'year' },
              },
              quantity: 5,
            }),
            makeItem({
              id: 'si_seat',
              price: {
                id: 'price_year',
                product: 'prod_seat',
                unit_amount: 10000,
                recurring: { interval: 'year' },
              },
              quantity: 5,
            }),
          ],
        } as never,
      }),
      'owner',
      'si_seat'
    );

    expect(state.subscriptionQuantity).toBe(5);
    expect(state.currentBillingInterval).toBe('year');
  });

  it('falls back to items[0] for interval when no paid seat item exists', () => {
    const state = deriveSubscriptionBillingState(
      makeSubscription({
        items: {
          data: [
            makeItem({
              price: { id: 'price_free', unit_amount: 0, recurring: { interval: 'week' } },
              quantity: 2,
            }),
          ],
        } as never,
      }),
      'owner'
    );

    expect(state.currentBillingInterval).toBe('week');
    expect(state.isMonthly).toBe(false);
    expect(state.subscriptionQuantity).toBe(0);
  });

  it('derives isMonthly strictly from the resolved interval', () => {
    const state = deriveSubscriptionBillingState(makeSubscription(), 'owner');

    expect(state.currentBillingInterval).toBe('month');
    expect(state.isMonthly).toBe(true);
  });

  it('blocks billing cycle changes while an active or not_started schedule exists', () => {
    for (const status of ['active', 'not_started']) {
      const state = deriveSubscriptionBillingState(
        makeSubscription({ schedule: makeSchedule(status) }),
        'owner'
      );
      expect(state.hasActiveSchedule).toBe(true);
      expect(state.canChangeBillingCycle).toBe(false);
    }

    const canceledSchedule = deriveSubscriptionBillingState(
      makeSubscription({ schedule: makeSchedule('canceled') }),
      'owner'
    );
    expect(canceledSchedule.hasActiveSchedule).toBe(false);
    expect(canceledSchedule.canChangeBillingCycle).toBe(true);
  });

  it('requires billing permissions for cancellation and seat actions', () => {
    const memberState = deriveSubscriptionBillingState(makeSubscription(), 'member');
    expect(memberState.billingAccess).toBe(false);
    expect(memberState.canCancelSubscription).toBe(false);
    expect(memberState.canChangeSeatCount).toBe(false);
    expect(memberState.canChangeBillingCycle).toBe(false);

    const ownerState = deriveSubscriptionBillingState(makeSubscription(), 'owner');
    expect(ownerState.billingAccess).toBe(true);
    expect(ownerState.canChangeSeatCount).toBe(true);
  });

  it('reports pending cycle changes only for active schedules with changed prices', () => {
    const subscription = makeSubscription({ schedule: makeSchedule('active') });
    const state = deriveSubscriptionBillingState(subscription, 'owner');

    expect(state.pendingCycleChange).toEqual({
      targetCycleName: 'Annual',
      effectiveDate: formatDate(ITEM_PERIOD_END),
      description: 'No charges or proration until the switch takes effect.',
      targetInterval: 'year',
    });
  });
});

describe('hasActiveSubscriptionSchedule', () => {
  it('matches the router active/not_started guard', () => {
    expect(hasActiveSubscriptionSchedule(null)).toBe(false);
    expect(hasActiveSubscriptionSchedule('sched_1')).toBe(false);
    expect(hasActiveSubscriptionSchedule(makeSchedule('active'))).toBe(true);
    expect(hasActiveSubscriptionSchedule(makeSchedule('not_started'))).toBe(true);
    expect(hasActiveSubscriptionSchedule(makeSchedule('canceled'))).toBe(false);
    expect(hasActiveSubscriptionSchedule(makeSchedule('released'))).toBe(false);
    expect(hasActiveSubscriptionSchedule(makeSchedule('completed'))).toBe(false);
  });
});

describe('detectPendingCycleChange', () => {
  it('ignores schedules that are not active or do not change the price', () => {
    expect(
      detectPendingCycleChange(makeSubscription({ schedule: makeSchedule('canceled') }), 'month')
    ).toBeNull();
    expect(
      detectPendingCycleChange(
        makeSubscription({ schedule: makeSchedule('active', 'price_month') }),
        'month'
      )
    ).toBeNull();
  });

  it('uses the current interval to compute the target cycle', () => {
    const annualToMonthly = detectPendingCycleChange(
      makeSubscription({
        items: {
          data: [
            makeItem({
              price: { id: 'price_year', unit_amount: 10000, recurring: { interval: 'year' } },
            }),
          ],
        } as never,
        schedule: makeSchedule('not_started', 'price_month'),
      }),
      'year'
    );

    expect(annualToMonthly).toEqual({
      targetCycleName: 'Monthly',
      effectiveDate: formatDate(ITEM_PERIOD_END),
      description: null,
      targetInterval: 'month',
    });
  });
});
