/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useMemo, useState } from 'react';

import { TRPCProvider } from '@/lib/trpc';
import { KiloPassSubscriptionScreen } from './kilo-pass-subscription-screen';

export type KiloPassFixtureState = 'active' | 'ended' | 'empty' | 'loading' | 'error';

const FIXTURE_STATES = ['active', 'ended', 'empty', 'loading', 'error'] as const;

export function isKiloPassFixtureState(value: string | undefined): value is KiloPassFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type KiloPassSubscription = NonNullable<RouterOutputs['kiloPass']['getState']['subscription']>;
type CreditHistory = RouterOutputs['kiloPass']['getCreditHistory'];
type BillingHistory = RouterOutputs['kiloPass']['getBillingHistory'];

const ACTIVE_SUBSCRIPTION: KiloPassSubscription = {
  subscriptionId: 'kilo-pass-fixture-subscription-active',
  stripeSubscriptionId: 'sub_fixture_active',
  paymentProvider: 'stripe' as KiloPassSubscription['paymentProvider'],
  providerSubscriptionId: null,
  tier: 'tier_49' as KiloPassSubscription['tier'],
  cadence: 'monthly' as KiloPassSubscription['cadence'],
  status: 'active',
  cancelAtPeriodEnd: false,
  currentStreakMonths: 3,
  nextYearlyIssueAt: null,
  startedAt: '2026-01-01T00:00:00.000Z',
  endedAt: null,
  resumesAt: null,
  nextBonusCreditsUsd: null,
  nextBillingAt: '2027-01-05T12:00:00.000Z',
  isFirstTimeSubscriberEver: false,
  currentPeriodBaseCreditsUsd: 49,
  currentPeriodUsageUsd: 12.5,
  currentPeriodHostingCostUsd: 0,
  currentPeriodBonusCreditsUsd: null,
  currentPeriodBonus: {
    status: 'available',
    kind: null,
    actualAmountUsd: null,
    projectedAmountUsd: 9.8,
  },
  isBonusUnlocked: false,
  isBonusAvailableToUnlock: true,
  refillAt: '2027-01-05T12:00:00.000Z',
  scheduledChange: null,
};

const ENDED_SUBSCRIPTION: KiloPassSubscription = {
  ...ACTIVE_SUBSCRIPTION,
  subscriptionId: 'kilo-pass-fixture-subscription-ended',
  stripeSubscriptionId: 'sub_fixture_ended',
  status: 'canceled',
  endedAt: '2026-11-08T04:05:06.000Z',
  nextBillingAt: null,
  refillAt: null,
};

const EMPTY_STATE: RouterOutputs['kiloPass']['getState'] = {
  subscription: null,
  isEligibleForFirstMonthPromo: true,
};

const ACTIVE_STATE: RouterOutputs['kiloPass']['getState'] = {
  subscription: ACTIVE_SUBSCRIPTION,
  isEligibleForFirstMonthPromo: false,
};

const ENDED_STATE: RouterOutputs['kiloPass']['getState'] = {
  subscription: ENDED_SUBSCRIPTION,
  isEligibleForFirstMonthPromo: false,
};

const CREDIT_HISTORY: CreditHistory = {
  entries: [
    {
      id: 'credit-fixture-1',
      date: '2026-12-05T12:00:00.000Z',
      amountUsd: 49,
      kind: 'base' as CreditHistory['entries'][number]['kind'],
      description: 'Monthly Kilo Pass credits',
      expiryDate: null,
    },
  ],
  hasMore: false,
  cursor: null,
};

const BILLING_HISTORY: BillingHistory = {
  entries: [
    {
      kind: 'stripe',
      id: 'billing-fixture-1',
      date: '2026-12-05T12:00:00.000Z',
      amountCents: 4900,
      currency: 'usd',
      status: 'paid',
      invoiceUrl: null,
      invoicePdfUrl: null,
      description: 'Kilo Pass subscription',
      line: { kind: 'renewal', tier: 'tier_49' },
    },
  ],
  hasMore: false,
  cursor: null,
};

function fixtureResponse(value: unknown): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data: value } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createFixtureClient(state: KiloPassFixtureState) {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://kilo-pass-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error('Kilo Pass fixture does not allow writes');
          }
          if (url.includes('/kiloPass.getState')) {
            if (state === 'loading') {
              return new Promise<Response>(() => {
                // The loading state stays pending while the design gate records the skeleton.
              });
            }
            if (state === 'error') {
              throw new Error('Fixture failure');
            }
            if (state === 'empty') {
              return fixtureResponse(EMPTY_STATE);
            }
            return fixtureResponse(state === 'ended' ? ENDED_STATE : ACTIVE_STATE);
          }
          if (url.includes('/kiloPass.getScheduledChange')) {
            return fixtureResponse({ scheduledChange: null });
          }
          if (url.includes('/kiloPass.getCreditHistory')) {
            return fixtureResponse(CREDIT_HISTORY);
          }
          if (url.includes('/kiloPass.getBillingHistory')) {
            return fixtureResponse(BILLING_HISTORY);
          }
          throw new Error(`Read not provided by Kilo Pass fixture: ${url}`);
        },
      }),
    ],
  });
}

function KiloPassFixtureSession({ state }: { state: KiloPassFixtureState }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const trpcClient = useMemo(() => createFixtureClient(state), [state]);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <KiloPassSubscriptionScreen />
      </TRPCProvider>
    </QueryClientProvider>
  );
}

/**
 * Development-only renderer for the Kilo Pass subscription screen. Each
 * design-gate link selects one state (`active`, `ended`, `empty`, `loading`,
 * `error`) against fixed tRPC answers without touching a backend.
 */
export function KiloPassFixture({ state }: Readonly<{ state: KiloPassFixtureState }>) {
  return <KiloPassFixtureSession key={state} state={state} />;
}
