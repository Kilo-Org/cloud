/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import {
  type CodingPlanSubscription,
  type CodingPlanUsage,
  deriveCodingPlanDetailState,
  deriveCodingPlanUsageState,
} from '@/lib/billing/coding-plans';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';

import { CodingPlanDetailView } from './coding-plan-detail-screen';

export type CodingPlanDetailFixtureState = 'happy' | 'empty' | 'loading' | 'error';

const FIXTURE_STATES = ['happy', 'empty', 'loading', 'error'] as const;

export function isCodingPlanDetailFixtureState(
  value: string | undefined
): value is CodingPlanDetailFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_SUBSCRIPTION: CodingPlanSubscription = {
  id: 'coding-plan-detail-fixture-active',
  planId: 'minimax-token-plan-plus',
  planName: 'Token Plan Plus',
  providerName: 'MiniMax',
  providerId: 'minimax',
  routeLabel: 'MiniMax via Kilo Gateway',
  features: [
    'Kilo automatically configures MiniMax in your BYOK settings.',
    '1M context window for long documents and large codebases.',
  ],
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

const FIXTURE_USAGE: CodingPlanUsage = {
  schemaVersion: 1,
  fetchedAt: '2026-01-10T00:00:00.000Z',
  subscription: {
    id: FIXTURE_SUBSCRIPTION.id,
    planId: 'minimax-token-plan-plus',
    planName: FIXTURE_SUBSCRIPTION.planName,
    providerId: 'minimax',
    providerName: FIXTURE_SUBSCRIPTION.providerName,
    windows: [
      {
        id: 'short_term',
        remainingPercent: 82,
        resetsAt: '2026-01-15T12:00:00.000Z',
        period: { unit: 'hour', value: 5 },
      },
      {
        id: 'monthly',
        remainingPercent: 8,
        resetsAt: '2026-02-01T00:00:00.000Z',
        period: { unit: 'month', value: 1 },
      },
    ],
  },
};

function fixtureStates(state: CodingPlanDetailFixtureState) {
  if (state === 'happy') {
    return {
      detail: deriveCodingPlanDetailState({
        isPending: false,
        isError: false,
        data: [FIXTURE_SUBSCRIPTION],
        subscriptionId: FIXTURE_SUBSCRIPTION.id,
      }),
      usage: deriveCodingPlanUsageState({
        canQueryUsage: true,
        isPending: false,
        isError: false,
        data: FIXTURE_USAGE,
      }),
    };
  }
  if (state === 'empty') {
    return {
      detail: deriveCodingPlanDetailState({
        isPending: false,
        isError: false,
        data: [],
        subscriptionId: FIXTURE_SUBSCRIPTION.id,
      }),
      usage: deriveCodingPlanUsageState({
        canQueryUsage: false,
        isPending: false,
        isError: false,
        data: undefined,
      }),
    };
  }
  if (state === 'loading') {
    return {
      detail: deriveCodingPlanDetailState({
        isPending: true,
        isError: false,
        data: undefined,
        subscriptionId: FIXTURE_SUBSCRIPTION.id,
      }),
      usage: deriveCodingPlanUsageState({
        canQueryUsage: true,
        isPending: true,
        isError: false,
        data: undefined,
      }),
    };
  }
  return {
    detail: deriveCodingPlanDetailState({
      isPending: false,
      isError: true,
      data: undefined,
      subscriptionId: FIXTURE_SUBSCRIPTION.id,
    }),
    usage: deriveCodingPlanUsageState({
      canQueryUsage: true,
      isPending: false,
      isError: true,
      data: undefined,
    }),
  };
}

const noop = () => undefined;

/**
 * Development-only renderer for the Coding Plan detail screen. The design gate
 * opens `happy`, `empty`, `loading`, and `error` states through
 * `kiloapp:///dev/coding-plan-detail-fixture/<state>`, so every state can be
 * measured without a backend.
 */
export function CodingPlanDetailFixture({
  state,
}: Readonly<{ state: CodingPlanDetailFixtureState }>) {
  const { detail, usage } = fixtureStates(state);
  return (
    <TabBarLabelContext value={null}>
      <CodingPlanDetailView
        state={detail}
        usageState={usage}
        errorVariant="neutral"
        isPermanentError={false}
        isRetrying={false}
        onRetry={noop}
        usageErrorVariant="neutral"
        isUsagePermanentError={false}
        isUsageRetrying={false}
        onRetryUsage={noop}
        refreshing={false}
        onRefresh={noop}
      />
    </TabBarLabelContext>
  );
}
