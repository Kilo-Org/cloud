/* eslint-disable no-literal-copy/no-literal-copy, max-lines -- Development-only fixture; its labels never ship. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useMemo, useState } from 'react';

import { CodingPlanUsageView } from '@/components/coding-plans/coding-plan-usage';
import { CodingPlanDetailScreen } from '@/components/coding-plans/coding-plan-detail-screen';
import {
  type CodingPlanBillingHistoryPage,
  type CodingPlanDetail,
  type CodingPlanQuotaWindow,
  type CodingPlansListState,
  type CodingPlanSubscription,
  type CodingPlanUsage,
  type CodingPlanUsageState,
  deriveCodingPlansListState,
} from '@/lib/billing/coding-plans';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';
import { TRPCProvider } from '@/lib/trpc';

import { CodingPlansListView } from './coding-plans-screen';

export type CodingPlansFixtureState = 'happy' | 'empty' | 'loading' | 'error';

const FIXTURE_STATES = ['happy', 'empty', 'loading', 'error'] as const;

export function isCodingPlansFixtureState(
  value: string | undefined
): value is CodingPlansFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

export type CodingPlanDetailFixtureState =
  | 'happy'
  | 'low-quota'
  | 'empty-history'
  | 'loading'
  | 'error'
  | 'history-error';

const DETAIL_FIXTURE_STATES = [
  'happy',
  'low-quota',
  'empty-history',
  'loading',
  'error',
  'history-error',
] as const;

export function isCodingPlanDetailFixtureState(
  value: string | undefined
): value is CodingPlanDetailFixtureState {
  return value !== undefined && DETAIL_FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_SUBSCRIPTION_ID = '00000000-0000-4000-8000-000000000001';

const HAPPY_SUBSCRIPTIONS: readonly CodingPlanSubscription[] = [
  {
    id: 'coding-plan-fixture-active',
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
  },
  {
    id: 'coding-plan-fixture-cancelling',
    planId: 'minimax-token-plan-max',
    planName: 'Token Plan Max',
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
    creditRenewalAt: '2026-02-20T12:00:00.000Z',
    cancelAtPeriodEnd: true,
    paymentGraceExpiresAt: null,
    canceledAt: null,
    cancellationReason: null,
    createdAt: '2025-12-20T00:00:00.000Z',
    costKiloCredits: 50,
  },
  {
    id: 'coding-plan-fixture-past-due',
    planId: 'byteplus-coding-plan-team-lite',
    planName: 'Enterprise Coding Plan Lite',
    providerName: 'BytePlus',
    providerId: 'byteplus-coding',
    routeLabel: 'BytePlus via Kilo Gateway',
    features: [],
    canQueryUsage: true,
    hasInstalledByokKey: false,
    status: 'past_due',
    billingPeriodDays: 30,
    currentPeriodStart: '2026-01-01T00:00:00.000Z',
    currentPeriodEnd: '2026-01-31T00:00:00.000Z',
    creditRenewalAt: '2026-02-20T12:00:00.000Z',
    cancelAtPeriodEnd: false,
    paymentGraceExpiresAt: '2026-01-15T12:00:00.000Z',
    canceledAt: null,
    cancellationReason: null,
    createdAt: '2025-12-15T00:00:00.000Z',
    costKiloCredits: 20,
  },
  {
    id: 'coding-plan-fixture-canceled',
    planId: 'byteplus-coding-plan-team-pro',
    planName: 'Enterprise Coding Plan Pro',
    providerName: 'BytePlus',
    providerId: 'byteplus-coding',
    routeLabel: 'BytePlus via Kilo Gateway',
    features: [],
    canQueryUsage: false,
    hasInstalledByokKey: false,
    status: 'canceled',
    billingPeriodDays: 30,
    currentPeriodStart: '2025-12-01T00:00:00.000Z',
    currentPeriodEnd: '2025-12-31T00:00:00.000Z',
    creditRenewalAt: '2026-02-20T12:00:00.000Z',
    cancelAtPeriodEnd: false,
    paymentGraceExpiresAt: null,
    canceledAt: '2026-01-02T12:00:00.000Z',
    cancellationReason: 'user_canceled',
    createdAt: '2025-11-20T00:00:00.000Z',
    costKiloCredits: 100,
  },
];

const FIXTURE_WINDOWS: readonly CodingPlanQuotaWindow[] = [
  {
    id: 'five_hour',
    remainingPercent: 68,
    resetsAt: '2026-01-15T18:00:00.000Z',
    period: { unit: 'hour', value: 5 },
  },
  {
    id: 'weekly',
    remainingPercent: 42,
    resetsAt: '2026-01-19T00:00:00.000Z',
    period: { unit: 'week', value: 1 },
  },
];

const LOW_QUOTA_WINDOWS: readonly CodingPlanQuotaWindow[] = [
  {
    id: 'five_hour',
    remainingPercent: 6,
    resetsAt: '2026-01-15T18:00:00.000Z',
    period: { unit: 'hour', value: 5 },
  },
  {
    id: 'weekly',
    remainingPercent: 30,
    resetsAt: '2026-01-19T00:00:00.000Z',
    period: { unit: 'week', value: 1 },
  },
];

function fixtureUsage(
  subscription: Pick<
    CodingPlanSubscription,
    'id' | 'planId' | 'planName' | 'providerId' | 'providerName'
  >,
  windows: readonly CodingPlanQuotaWindow[]
): CodingPlanUsage {
  return {
    schemaVersion: 1,
    fetchedAt: '2026-01-15T12:00:00.000Z',
    subscription: {
      id: subscription.id,
      planId: subscription.planId as CodingPlanUsage['subscription']['planId'],
      planName: subscription.planName,
      providerId: subscription.providerId as CodingPlanUsage['subscription']['providerId'],
      providerName: subscription.providerName,
      windows: [...windows],
    },
  };
}

function listUsageState(subscription: CodingPlanSubscription): CodingPlanUsageState {
  if (subscription.status === 'past_due') {
    return { kind: 'error' };
  }
  const windows =
    subscription.cancelAtPeriodEnd || subscription.status === 'canceled'
      ? LOW_QUOTA_WINDOWS
      : FIXTURE_WINDOWS;
  return { kind: 'ready', usage: fixtureUsage(subscription, windows) };
}

const DETAIL_SUBSCRIPTION: CodingPlanDetail = {
  id: FIXTURE_SUBSCRIPTION_ID,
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

const DETAIL_BILLING_HISTORY: CodingPlanBillingHistoryPage = {
  entries: [
    {
      kind: 'credits',
      id: 'coding-plan-fixture-billing-1',
      date: '2026-01-15T12:00:00.000Z',
      amountMicrodollars: 20_000_000,
      description: 'Coding plan: MiniMax Token Plan Plus',
    },
    {
      kind: 'credits',
      id: 'coding-plan-fixture-billing-2',
      date: '2026-01-08T12:00:00.000Z',
      amountMicrodollars: 1_500_000,
      description: 'Coding plan adjustment',
    },
  ],
  hasMore: false,
  cursor: null,
};

function listState(state: CodingPlansFixtureState): CodingPlansListState {
  if (state === 'happy') {
    return deriveCodingPlansListState({
      isPending: false,
      isError: false,
      data: HAPPY_SUBSCRIPTIONS,
    });
  }
  if (state === 'empty') {
    return deriveCodingPlansListState({ isPending: false, isError: false, data: [] });
  }
  if (state === 'loading') {
    return deriveCodingPlansListState({ isPending: true, isError: false, data: undefined });
  }
  return deriveCodingPlansListState({ isPending: false, isError: true, data: undefined });
}

const noop = () => undefined;

/**
 * Development-only renderer for the Coding Plans list. The design gate opens
 * `happy`, `empty`, `loading`, and `error` states through
 * `kiloapp:///dev/coding-plans-fixture?state=<state>` or
 * `kiloapp:///dev/coding-plans-fixture/<state>`, so every state can be measured
 * without a backend.
 */
export function CodingPlansFixture({ state }: Readonly<{ state: CodingPlansFixtureState }>) {
  return (
    <TabBarLabelContext value={null}>
      <CodingPlansListView
        state={listState(state)}
        errorVariant="neutral"
        isPermanentError={false}
        isRetrying={false}
        onRetry={noop}
        refreshing={false}
        onRefresh={noop}
        renderUsage={subscription => (
          <CodingPlanUsageView state={listUsageState(subscription)} variant="compact" />
        )}
      />
    </TabBarLabelContext>
  );
}

function fixtureResponse(value: unknown): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data: value } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function pendingResponse(): Promise<Response> {
  return new Promise<Response>(() => {
    // Keeps the loading fixture pending while the design gate records the skeleton.
  });
}

type DetailRouterOutputs = inferRouterOutputs<MobileRouter>;

function createFixtureClient(state: CodingPlanDetailFixtureState) {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://coding-plan-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error('Coding Plan fixture does not allow writes');
          }
          if (url.includes('/codingPlans.getSubscriptionDetail')) {
            if (state === 'loading') {
              return pendingResponse();
            }
            if (state === 'error') {
              throw new Error('Fixture failure');
            }
            const detail: DetailRouterOutputs['codingPlans']['getSubscriptionDetail'] =
              DETAIL_SUBSCRIPTION;
            return fixtureResponse(detail);
          }
          if (url.includes('/codingPlans.getUsage')) {
            if (state === 'loading') {
              return pendingResponse();
            }
            if (state === 'error') {
              throw new Error('Fixture failure');
            }
            const windows = state === 'low-quota' ? LOW_QUOTA_WINDOWS : FIXTURE_WINDOWS;
            const usage: DetailRouterOutputs['codingPlans']['getUsage'] = fixtureUsage(
              DETAIL_SUBSCRIPTION,
              windows
            );
            return fixtureResponse(usage);
          }
          if (url.includes('/codingPlans.getBillingHistory')) {
            if (state === 'loading') {
              return pendingResponse();
            }
            if (state === 'error' || state === 'history-error') {
              throw new Error('Fixture failure');
            }
            if (state === 'empty-history') {
              const empty: DetailRouterOutputs['codingPlans']['getBillingHistory'] = {
                entries: [],
                hasMore: false,
                cursor: null,
              };
              return fixtureResponse(empty);
            }
            return fixtureResponse(DETAIL_BILLING_HISTORY);
          }
          throw new Error(`Read not provided by Coding Plan fixture: ${url}`);
        },
      }),
    ],
  });
}

function CodingPlanDetailFixtureSession({
  state,
}: Readonly<{ state: CodingPlanDetailFixtureState }>) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const trpcClient = useMemo(() => createFixtureClient(state), [state]);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <CodingPlanDetailScreen subscriptionId={FIXTURE_SUBSCRIPTION_ID} />
      </TRPCProvider>
    </QueryClientProvider>
  );
}

/**
 * Development-only renderer for the Coding Plan detail screen. Each design-gate
 * link selects one state (`happy`, `low-quota`, `empty-history`, `loading`,
 * `error`, `history-error`) against fixed tRPC answers without touching a
 * backend.
 */
export function CodingPlanDetailFixture({
  state,
}: Readonly<{ state: CodingPlanDetailFixtureState }>) {
  return <CodingPlanDetailFixtureSession key={state} state={state} />;
}
