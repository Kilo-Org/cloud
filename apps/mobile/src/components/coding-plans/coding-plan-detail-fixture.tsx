/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import {
  type CodingPlanBillingHistoryEntry,
  type CodingPlanBillingHistoryState,
  type CodingPlanDetail,
  type CodingPlanDetailState,
  type CodingPlanUsage,
  type CodingPlanUsageState,
  deriveCodingPlanBillingHistoryState,
  deriveCodingPlanDetailState,
  deriveCodingPlanUsageState,
} from '@/lib/billing/coding-plans';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';

import { CodingPlanDetailView } from './coding-plan-detail-screen';

export type CodingPlanDetailFixtureState = 'happy' | 'low-quota' | 'empty' | 'loading' | 'error';

const FIXTURE_STATES = ['happy', 'low-quota', 'empty', 'loading', 'error'] as const;

export function isCodingPlanDetailFixtureState(
  value: string | undefined
): value is CodingPlanDetailFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const SUBSCRIPTION: CodingPlanDetail = {
  id: '00000000-0000-4000-8000-000000000001',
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
  creditRenewalAt: '2026-02-20T12:00:00.000Z',
  cancelAtPeriodEnd: false,
  paymentGraceExpiresAt: null,
  canceledAt: null,
  cancellationReason: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  costKiloCredits: 20,
};

function usage(windows: CodingPlanUsage['subscription']['windows']): CodingPlanUsage {
  return {
    schemaVersion: 1,
    fetchedAt: '2026-01-15T12:00:00.000Z',
    subscription: {
      id: SUBSCRIPTION.id,
      planId: 'minimax-token-plan-plus',
      planName: SUBSCRIPTION.planName,
      providerId: 'minimax',
      providerName: SUBSCRIPTION.providerName,
      windows,
    },
  };
}

const HAPPY_USAGE = usage([
  {
    id: 'five_hour',
    remainingPercent: 72,
    resetsAt: '2026-01-15T17:00:00.000Z',
    period: { unit: 'hour', value: 5 },
  },
  {
    id: 'daily',
    remainingPercent: 45,
    resetsAt: '2026-01-16T00:00:00.000Z',
    period: { unit: 'day', value: 1 },
  },
]);

const LOW_QUOTA_USAGE = usage([
  {
    id: 'five_hour',
    remainingPercent: 10,
    resetsAt: '2026-01-15T17:00:00.000Z',
    period: { unit: 'hour', value: 5 },
  },
  {
    id: 'weekly',
    remainingPercent: 35,
    resetsAt: '2026-01-22T00:00:00.000Z',
    period: { unit: 'week', value: 1 },
  },
]);

const EMPTY_USAGE = usage([]);

const BILLING_ENTRIES: readonly CodingPlanBillingHistoryEntry[] = [
  {
    kind: 'credits',
    id: 'billing-fixture-1',
    date: '2026-01-01T00:00:00.000Z',
    amountMicrodollars: 20_000_000,
    description: 'Coding plan: MiniMax Token Plan Plus',
  },
  {
    kind: 'credits',
    id: 'billing-fixture-2',
    date: '2026-01-15T00:00:00.000Z',
    amountMicrodollars: 10_000_000,
    description: 'Coding plan: MiniMax Token Plan Plus renewal',
  },
];

function detailState(state: CodingPlanDetailFixtureState): CodingPlanDetailState {
  if (state === 'loading') {
    return deriveCodingPlanDetailState({ isPending: true, data: undefined });
  }
  if (state === 'error') {
    return { kind: 'error' };
  }
  return deriveCodingPlanDetailState({ isPending: false, data: SUBSCRIPTION });
}

function usageState(state: CodingPlanDetailFixtureState): CodingPlanUsageState {
  if (state === 'loading') {
    return deriveCodingPlanUsageState({
      isPending: true,
      isError: false,
      data: undefined,
    });
  }
  if (state === 'error') {
    return deriveCodingPlanUsageState({ isPending: false, isError: true, data: undefined });
  }
  if (state === 'empty') {
    return deriveCodingPlanUsageState({ isPending: false, isError: false, data: EMPTY_USAGE });
  }
  return deriveCodingPlanUsageState({
    isPending: false,
    isError: false,
    data: state === 'low-quota' ? LOW_QUOTA_USAGE : HAPPY_USAGE,
  });
}

function billingState(state: CodingPlanDetailFixtureState): CodingPlanBillingHistoryState {
  if (state === 'loading') {
    return deriveCodingPlanBillingHistoryState({
      entries: [],
      isPending: true,
      isError: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasMore: false,
    });
  }
  if (state === 'error') {
    return deriveCodingPlanBillingHistoryState({
      entries: [],
      isPending: false,
      isError: true,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasMore: false,
    });
  }
  if (state === 'empty') {
    return deriveCodingPlanBillingHistoryState({
      entries: [],
      isPending: false,
      isError: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasMore: false,
    });
  }
  return deriveCodingPlanBillingHistoryState({
    entries: BILLING_ENTRIES,
    isPending: false,
    isError: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    hasMore: false,
  });
}

const noop = () => undefined;

/**
 * Development-only renderer for the Coding Plan detail screen. The design gate
 * opens `happy`, `low-quota`, `empty`, `loading`, and `error` states through
 * `kiloapp:///dev/coding-plan-detail-fixture/<state>` so every state can be
 * measured without a backend.
 */
export function CodingPlanDetailFixture({
  state,
}: Readonly<{ state: CodingPlanDetailFixtureState }>) {
  return (
    <TabBarLabelContext value={null}>
      <CodingPlanDetailView
        detailState={detailState(state)}
        errorVariant="neutral"
        isPermanentError={false}
        isRetryingDetail={false}
        onRetryDetail={noop}
        usageState={usageState(state)}
        usageRetryable
        isRetryingUsage={false}
        onRetryUsage={noop}
        billingState={billingState(state)}
        billingRetryable
        onRetryBilling={noop}
        onLoadMoreBilling={noop}
      />
    </TabBarLabelContext>
  );
}
