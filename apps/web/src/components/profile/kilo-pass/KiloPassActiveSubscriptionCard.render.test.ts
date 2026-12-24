jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('@/components/icons/KiloPassIcon', () => ({ KiloPassIcon: () => null }));
jest.mock('@/components/referrals/KiloPassReferralButton', () => ({
  KiloPassReferralButton: () => null,
}));
jest.mock('./KiloPassSubscriptionSettingsModal', () => ({
  KiloPassSubscriptionSettingsModal: () => null,
}));

jest.mock('@/lib/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  formatDollars: (value: number) => `$${value}`,
  formatIsoDateString_UsaDateOnlyFormat: (value: string) => `DATE(${value})`,
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    kiloPass: {
      getScheduledChange: {
        queryOptions: () => ({ queryKey: ['kiloPass', 'getScheduledChange'] }),
      },
    },
  }),
  useRawTRPCClient: () => ({}),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => {
    throw new Error('KiloPassActiveSubscriptionCard must not query getScheduledChange');
  },
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

jest.mock('./useKiloPassSubscriptionInfo', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  const { deriveKiloPassSubscriptionInfoView } = jest.requireActual(
    './kiloPassSubscriptionInfoView'
  ) as typeof KiloPassSubscriptionInfoViewModule;
  const Context = ActualReact.createContext<KiloPassSubscription | null>(null);

  return {
    KiloPassSubscriptionInfoProvider: (props: {
      subscription: KiloPassSubscription;
      children: React.ReactNode;
    }) =>
      ActualReact.createElement(Context.Provider, { value: props.subscription }, props.children),
    useKiloPassSubscriptionInfo: () => {
      const subscription = ActualReact.useContext(Context);
      if (!subscription) {
        throw new Error('Missing subscription in test provider');
      }
      return {
        subscription,
        view: deriveKiloPassSubscriptionInfoView(subscription),
        actions: {},
      };
    },
  };
});

import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, jest, test } from '@jest/globals';

import {
  KiloPassCadence,
  KiloPassPaymentProvider,
  KiloPassScheduledChangeStatus,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import type { KiloPassActiveSubscriptionCard as KiloPassActiveSubscriptionCardComponent } from './KiloPassActiveSubscriptionCard';
import type { KiloPassSubscription } from './kiloPassSubscription';
import type * as KiloPassSubscriptionInfoViewModule from './kiloPassSubscriptionInfoView';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

function buildSubscription(): KiloPassSubscription {
  return {
    subscriptionId: 'kps_scheduled',
    stripeSubscriptionId: 'sub_scheduled',
    paymentProvider: KiloPassPaymentProvider.Stripe,
    providerSubscriptionId: 'sub_scheduled',
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Yearly,
    status: 'active',
    cancelAtPeriodEnd: false,
    currentStreakMonths: 1,
    nextYearlyIssueAt: '2026-12-31T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    resumesAt: null,
    nextBonusCreditsUsd: null,
    nextBillingAt: '2026-12-31T00:00:00.000Z',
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
    refillAt: '2026-12-31T00:00:00.000Z',
    scheduledChange: {
      id: 'sc_scheduled',
      fromTier: KiloPassTier.Tier19,
      fromCadence: KiloPassCadence.Yearly,
      toTier: KiloPassTier.Tier49,
      toCadence: KiloPassCadence.Yearly,
      effectiveAt: '2026-02-01T00:00:00.000Z',
      status: KiloPassScheduledChangeStatus.Active,
    },
  };
}

describe('KiloPassActiveSubscriptionCard', () => {
  test('reads the scheduled change from subscription state without a follow-up query', async () => {
    const { KiloPassActiveSubscriptionCard } =
      (await import('./KiloPassActiveSubscriptionCard')) as {
        KiloPassActiveSubscriptionCard: typeof KiloPassActiveSubscriptionCardComponent;
      };
    const html = renderToStaticMarkup(
      createElement(KiloPassActiveSubscriptionCard, { subscription: buildSubscription() })
    );

    expect(html).toContain('(change to Pro Yearly)');
    expect(html).toContain('DATE(2026-02-01T00:00:00.000Z)');
  });
});
