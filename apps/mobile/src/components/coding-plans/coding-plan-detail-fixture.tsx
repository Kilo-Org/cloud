/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useMemo, useState } from 'react';

import { TRPCProvider } from '@/lib/trpc';

import { CodingPlanDetailScreen } from './coding-plan-detail-screen';

export type CodingPlanDetailFixtureState = 'happy' | 'low-quota' | 'empty' | 'loading' | 'error';

const FIXTURE_STATES = ['happy', 'low-quota', 'empty', 'loading', 'error'] as const;

export function isCodingPlanDetailFixtureState(
  value: string | undefined
): value is CodingPlanDetailFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type Subscription = RouterOutputs['codingPlans']['getSubscriptionDetail'];
type Usage = RouterOutputs['codingPlans']['getUsage'];
type BillingHistory = RouterOutputs['codingPlans']['getBillingHistory'];

const SUBSCRIPTION_ID = 'coding-plan-fixture-subscription';

const SUBSCRIPTION: Subscription = {
  id: SUBSCRIPTION_ID,
  planId: 'minimax-token-plan-plus',
  planName: 'Token Plan Plus',
  providerName: 'MiniMax',
  providerId: 'minimax',
  routeLabel: 'MiniMax via Kilo Gateway',
  features: [],
  canQueryUsage: true,
  hasInstalledByokKey: true,
  status: 'active',
  billingPeriodDays: 30,
  currentPeriodStart: '2026-01-01T00:00:00.000Z',
  currentPeriodEnd: '2026-01-31T00:00:00.000Z',
  creditRenewalAt: '2026-02-01T12:00:00.000Z',
  cancelAtPeriodEnd: false,
  paymentGraceExpiresAt: null,
  canceledAt: null,
  cancellationReason: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  costKiloCredits: 20,
};

const HAPPY_USAGE: Usage = {
  schemaVersion: 1,
  fetchedAt: '2026-01-01T12:00:00.000Z',
  subscription: {
    id: SUBSCRIPTION_ID,
    planId: 'minimax-token-plan-plus',
    planName: SUBSCRIPTION.planName,
    providerId: 'minimax',
    providerName: SUBSCRIPTION.providerName,
    windows: [
      {
        id: 'five_hour',
        remainingPercent: 82,
        resetsAt: '2026-01-01T17:00:00.000Z',
        period: { unit: 'hour', value: 5 },
      },
      {
        id: 'weekly',
        remainingPercent: 64,
        resetsAt: '2026-01-08T00:00:00.000Z',
        period: { unit: 'week', value: 1 },
      },
    ],
  },
};

const LOW_QUOTA_USAGE: Usage = {
  ...HAPPY_USAGE,
  subscription: {
    ...HAPPY_USAGE.subscription,
    windows: [
      {
        id: 'five_hour',
        remainingPercent: 5,
        resetsAt: '2026-01-01T17:00:00.000Z',
        period: { unit: 'hour', value: 5 },
      },
      {
        id: 'weekly',
        remainingPercent: 10,
        resetsAt: '2026-01-08T00:00:00.000Z',
        period: { unit: 'week', value: 1 },
      },
    ],
  },
};

const EMPTY_SUBSCRIPTION: Subscription = {
  ...SUBSCRIPTION,
  status: 'canceled',
  canQueryUsage: false,
  hasInstalledByokKey: false,
  canceledAt: '2026-01-15T00:00:00.000Z',
  cancellationReason: 'user_canceled',
};

const BILLING_HISTORY: BillingHistory = {
  entries: [
    {
      kind: 'credits',
      id: 'coding-plan-billing-fixture-1',
      date: '2026-01-01T00:00:00.000Z',
      amountMicrodollars: 20_000_000,
      description: 'Coding plan: MiniMax Token Plan Plus',
    },
    {
      kind: 'credits',
      id: 'coding-plan-billing-fixture-2',
      date: '2025-12-01T00:00:00.000Z',
      amountMicrodollars: 20_000_000,
      description: 'Coding plan: MiniMax Token Plan Plus',
    },
  ],
  hasMore: false,
  cursor: null,
};

const EMPTY_BILLING_HISTORY: BillingHistory = {
  entries: [],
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

function createFixtureClient(state: CodingPlanDetailFixtureState) {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://coding-plan-detail-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error('Coding Plan detail fixture does not allow writes');
          }
          if (url.includes('/codingPlans.getSubscriptionDetail')) {
            if (state === 'loading') {
              return new Promise<Response>(() => {
                // The loading state stays pending while the design gate records the skeleton.
              });
            }
            if (state === 'error') {
              throw new Error('Fixture failure');
            }
            return fixtureResponse(state === 'empty' ? EMPTY_SUBSCRIPTION : SUBSCRIPTION);
          }
          if (url.includes('/codingPlans.getUsage')) {
            return fixtureResponse(state === 'low-quota' ? LOW_QUOTA_USAGE : HAPPY_USAGE);
          }
          if (url.includes('/codingPlans.getBillingHistory')) {
            return fixtureResponse(state === 'empty' ? EMPTY_BILLING_HISTORY : BILLING_HISTORY);
          }
          throw new Error(`Read not provided by Coding Plan detail fixture: ${url}`);
        },
      }),
    ],
  });
}

function CodingPlanDetailFixtureSession({ state }: { state: CodingPlanDetailFixtureState }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const trpcClient = useMemo(() => createFixtureClient(state), [state]);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <CodingPlanDetailScreen subscriptionId={SUBSCRIPTION_ID} />
      </TRPCProvider>
    </QueryClientProvider>
  );
}

/**
 * Development-only renderer for the Coding Plan detail screen. Each
 * design-gate link selects one state (`happy`, `low-quota`, `empty`, `loading`,
 * `error`) against fixed tRPC answers without touching a backend.
 */
export function CodingPlanDetailFixture({
  state,
}: Readonly<{ state: CodingPlanDetailFixtureState }>) {
  return <CodingPlanDetailFixtureSession key={state} state={state} />;
}
