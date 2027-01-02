jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('@/lib/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  formatDollars: (value: number) => `$${value}`,
  formatIsoDateString_UsaDateOnlyFormat: (value: string) => `DATE(${value})`,
}));

jest.mock('@/components/subscriptions/helpers', () => ({
  formatKiloPassCadenceLabel: (cadence: string) => (cadence === 'yearly' ? 'Yearly' : 'Monthly'),
}));

import React from 'react';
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

describe('KiloPassRenewInfoRows', () => {
  test("stacked variant renders the date on the first line and 'Adds ... paid + ... free bonus credits' on the second line", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-31T00:00:00.000Z'));

    const html = await renderRenewInfoRows('stacked');

    expect(html).toContain('Renews in 1 day:');
    expect(html).toContain('DATE(2026-02-01T00:00:00.000Z)');
    expect(html).toContain('Adds ');
    expect(html).toContain('$19');
    expect(html).toContain(' paid + ');
    expect(html).toContain('$1.9');
    expect(html).toContain(' free bonus credits');
    expect(html).not.toContain('paid + up to');
    expect(html.indexOf('DATE(2026-02-01T00:00:00.000Z)')).toBeLessThan(html.indexOf('Adds '));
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
    expect(html).toContain('DATE(2026-02-01T00:00:00.000Z)');
    expect(html).not.toContain('Adds ');
    expect(html).not.toContain('free bonus credits');
    expect(html.indexOf('DATE(2026-02-01T00:00:00.000Z)')).toBeGreaterThan(
      html.indexOf('bonus credits')
    );
  });
});
