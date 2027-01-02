jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('@/lib/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  formatDollars: (value: number) => `$${value}`,
  formatIsoDateString_UsaDateOnlyFormat: (value: string | Date | null) => {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(date);
  },
}));

jest.mock('@/components/subscriptions/helpers', () => ({
  formatKiloPassCadenceLabel: (cadence: string) => (cadence === 'yearly' ? 'Yearly' : 'Monthly'),
}));

import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
  KiloPassCadence,
  KiloPassPaymentProvider,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import type { KiloPassSubscription } from './kiloPassSubscription';
import type * as KiloPassUsageSummaryModule from './KiloPassUsageSummary';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

afterEach(() => {
  jest.useRealTimers();
});

function buildSubscription(): KiloPassSubscription {
  return {
    subscriptionId: 'kps_renew_info',
    stripeSubscriptionId: 'sub_renew_info',
    paymentProvider: KiloPassPaymentProvider.Stripe,
    providerSubscriptionId: 'sub_renew_info',
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Monthly,
    status: 'active',
    cancelAtPeriodEnd: false,
    currentStreakMonths: 1,
    nextYearlyIssueAt: '2026-12-31T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    resumesAt: null,
    nextBonusCreditsUsd: 1.9,
    nextBillingAt: '2026-02-01T00:00:00.000Z',
    isFirstTimeSubscriberEver: false,
    currentPeriodBaseCreditsUsd: 19,
    currentPeriodUsageUsd: 0,
    currentPeriodHostingCostUsd: 0,
    currentPeriodBonusCreditsUsd: null,
    currentPeriodBonus: {
      status: 'available',
      kind: null,
      actualAmountUsd: null,
      projectedAmountUsd: null,
    },
    isBonusUnlocked: false,
    isBonusAvailableToUnlock: false,
    refillAt: '2026-02-01T00:00:00.000Z',
    scheduledChange: null,
  };
}

async function renderRenewInfoRows(variant: 'inline' | 'stacked') {
  const { KiloPassRenewInfoRows } =
    (await import('./KiloPassUsageSummary')) as typeof KiloPassUsageSummaryModule;
  return renderToStaticMarkup(
    React.createElement(KiloPassRenewInfoRows, {
      subscription: buildSubscription(),
      isPendingCancellation: false,
      variant,
    })
  );
}

type BonusClarificationSubscription = Pick<
  KiloPassSubscription,
  | 'cadence'
  | 'status'
  | 'isBonusUnlocked'
  | 'isBonusAvailableToUnlock'
  | 'refillAt'
  | 'nextBillingAt'
>;

function buildBonusSubscription(
  overrides: Partial<BonusClarificationSubscription> = {}
): BonusClarificationSubscription {
  return {
    cadence: KiloPassCadence.Monthly,
    status: 'active',
    isBonusUnlocked: true,
    isBonusAvailableToUnlock: false,
    refillAt: '2026-03-15',
    nextBillingAt: '2026-04-20',
    ...overrides,
  };
}

async function renderBonusClarification(
  subscription: BonusClarificationSubscription,
  props: { isEnded?: boolean; includeWillExpireWithoutDate?: boolean } = {}
) {
  const { KiloPassBonusClarification } =
    (await import('./KiloPassUsageSummary')) as typeof KiloPassUsageSummaryModule;
  return renderToStaticMarkup(
    createElement(KiloPassBonusClarification, {
      subscription,
      isEnded: props.isEnded,
      includeWillExpireWithoutDate: props.includeWillExpireWithoutDate,
    })
  );
}

describe('KiloPassRenewInfoRows', () => {
  test("stacked variant renders the date on the first line and 'Adds ... paid + ... free bonus credits' on the second line", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-31T00:00:00.000Z'));

    const html = await renderRenewInfoRows('stacked');

    expect(html).toContain('Renews in 1 day:');
    expect(html).toContain('Feb 1, 2026');
    expect(html).toContain('Adds ');
    expect(html).toContain('$19');
    expect(html).toContain(' paid + ');
    expect(html).toContain('$1.9');
    expect(html).toContain(' free bonus credits');
    expect(html).not.toContain('paid + up to');
    expect(html.indexOf('Feb 1, 2026')).toBeLessThan(html.indexOf('Adds '));
  });

  test("inline variant renders '<labelPrefix>: <base> paid + up to <bonus> bonus credits' with the date rendered separately", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-31T00:00:00.000Z'));

    const html = await renderRenewInfoRows('inline');

    expect(html).toContain('Renews in 1 day:');
    expect(html).toContain('$19');
    expect(html).toContain(' paid + up to ');
    expect(html).toContain('$1.9');
    expect(html).toContain(' bonus credits');
    expect(html).toContain('Feb 1, 2026');
    expect(html).not.toContain('Adds ');
    expect(html).not.toContain('free bonus credits');
    expect(html.indexOf('Feb 1, 2026')).toBeGreaterThan(html.indexOf('bonus credits'));
  });
});

describe('KiloPassBonusClarification', () => {
  test('prefers refillAt over nextBillingAt', async () => {
    const html = await renderBonusClarification(
      buildBonusSubscription({ refillAt: '2026-03-15', nextBillingAt: '2026-04-20' })
    );

    expect(html).toContain('and will expire on Mar 15, 2026.');
    expect(html).not.toContain('Apr 20, 2026');
  });

  test('falls back to nextBillingAt when refillAt is null', async () => {
    const html = await renderBonusClarification(
      buildBonusSubscription({ refillAt: null, nextBillingAt: '2026-04-20' })
    );

    expect(html).toContain('and will expire on Apr 20, 2026.');
  });

  test('renders without a date by default when both dates are null', async () => {
    const html = await renderBonusClarification(
      buildBonusSubscription({ refillAt: null, nextBillingAt: null })
    );

    expect(html).toContain('do not roll over and will expire.');
    expect(html).not.toContain(' on ');
  });

  test('omits will-expire when includeWillExpireWithoutDate is false and both dates are null', async () => {
    const html = await renderBonusClarification(
      buildBonusSubscription({ refillAt: null, nextBillingAt: null }),
      { includeWillExpireWithoutDate: false }
    );

    expect(html).toContain('do not roll over.');
    expect(html).not.toContain('and will expire');
  });

  test('returns empty markup when the subscription is ended', async () => {
    const html = await renderBonusClarification(buildBonusSubscription(), { isEnded: true });

    expect(html).toBe('');
  });

  test('returns empty markup for yearly cadence', async () => {
    const html = await renderBonusClarification(
      buildBonusSubscription({ cadence: KiloPassCadence.Yearly })
    );

    expect(html).toBe('');
  });

  test('returns empty markup when bonus is neither unlocked nor available', async () => {
    const html = await renderBonusClarification(
      buildBonusSubscription({ isBonusUnlocked: false, isBonusAvailableToUnlock: false })
    );

    expect(html).toBe('');
  });

  test('renders when bonus is available to unlock but not yet unlocked', async () => {
    const html = await renderBonusClarification(
      buildBonusSubscription({ isBonusUnlocked: false, isBonusAvailableToUnlock: true })
    );

    expect(html).toContain('and will expire on Mar 15, 2026.');
  });

  test('renders the paused notice instead of an expiry date when paused', async () => {
    const html = await renderBonusClarification(
      buildBonusSubscription({
        status: 'paused',
        refillAt: '2026-03-15',
        nextBillingAt: '2026-04-20',
      })
    );

    expect(html).toContain('Free bonus credits are not renewed while your subscription is paused');
    expect(html).not.toContain('and will expire');
    expect(html).not.toContain('Mar 15, 2026');
  });
});
