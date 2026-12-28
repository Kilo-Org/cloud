/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import {
  type CodingPlanBillingHistoryState,
  type CodingPlanDetailState,
  type CodingPlanQuotaState,
  type CodingPlanSubscription,
  deriveCodingPlanBillingHistoryState,
  deriveCodingPlanDetailState,
  deriveCodingPlanQuotaState,
} from '@/lib/billing/coding-plans';

import { CodingPlanDetailView } from './coding-plan-detail-screen';

export type CodingPlanDetailFixtureState = 'happy' | 'low-quota' | 'empty' | 'loading' | 'error';

const FIXTURE_STATES = ['happy', 'low-quota', 'empty', 'loading', 'error'] as const;

export function isCodingPlanDetailFixtureState(
  value: string | undefined
): value is CodingPlanDetailFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const SUBSCRIPTION: CodingPlanSubscription = {
  id: 'coding-plan-detail-fixture',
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

function detailState(state: CodingPlanDetailFixtureState): CodingPlanDetailState {
  const subscription =
    state === 'empty'
      ? { ...SUBSCRIPTION, canQueryUsage: false, hasInstalledByokKey: false }
      : SUBSCRIPTION;
  return deriveCodingPlanDetailState({
    subscriptionId: SUBSCRIPTION.id,
    isPending: state === 'loading',
    isError: state === 'error',
    data: state === 'loading' || state === 'error' ? undefined : subscription,
  });
}

function quotaState(state: CodingPlanDetailFixtureState): CodingPlanQuotaState {
  if (state === 'empty') {
    return deriveCodingPlanQuotaState({
      canQueryUsage: false,
      isPending: false,
      isError: false,
      data: undefined,
    });
  }
  if (state === 'loading') {
    return deriveCodingPlanQuotaState({
      canQueryUsage: true,
      isPending: true,
      isError: false,
      data: undefined,
    });
  }
  if (state === 'error') {
    return deriveCodingPlanQuotaState({
      canQueryUsage: true,
      isPending: false,
      isError: true,
      data: undefined,
    });
  }
  return deriveCodingPlanQuotaState({
    canQueryUsage: true,
    isPending: false,
    isError: false,
    data: {
      schemaVersion: 1,
      fetchedAt: '2026-01-15T12:00:00.000Z',
      subscription: {
        id: SUBSCRIPTION.id,
        planId: 'minimax-token-plan-plus',
        planName: SUBSCRIPTION.planName,
        providerId: 'minimax',
        providerName: SUBSCRIPTION.providerName,
        windows: [
          {
            id: 'five_hour',
            remainingPercent: state === 'low-quota' ? 8 : 68,
            resetsAt: '2026-01-15T17:00:00.000Z',
            period: { unit: 'hour', value: 5 },
          },
          {
            id: 'weekly',
            remainingPercent: state === 'low-quota' ? 10 : 42,
            resetsAt: '2026-01-22T00:00:00.000Z',
            period: { unit: 'week', value: 1 },
          },
        ],
      },
    },
  });
}

function billingState(state: CodingPlanDetailFixtureState): CodingPlanBillingHistoryState {
  if (state === 'loading') {
    return deriveCodingPlanBillingHistoryState({
      isPending: true,
      isError: false,
      pages: undefined,
      hasMore: false,
    });
  }
  if (state === 'error') {
    return deriveCodingPlanBillingHistoryState({
      isPending: false,
      isError: true,
      pages: undefined,
      hasMore: false,
    });
  }
  if (state === 'empty') {
    return deriveCodingPlanBillingHistoryState({
      isPending: false,
      isError: false,
      pages: [{ entries: [], hasMore: false, cursor: null }],
      hasMore: false,
    });
  }
  return deriveCodingPlanBillingHistoryState({
    isPending: false,
    isError: false,
    pages: [
      {
        entries: [
          {
            kind: 'credits',
            id: 'coding-plan-detail-credit-1',
            date: '2026-01-15T12:00:00.000Z',
            amountMicrodollars: 20_000_000,
            description: 'Coding plan: MiniMax Token Plan Plus',
          },
          {
            kind: 'credits',
            id: 'coding-plan-detail-credit-2',
            date: '2026-01-05T12:00:00.000Z',
            amountMicrodollars: 20_000_000,
            description: 'Coding plan: MiniMax Token Plan Plus',
          },
        ],
        hasMore: false,
        cursor: null,
      },
    ],
    hasMore: false,
  });
}

const noop = () => undefined;

/**
 * Development-only renderer for the Coding Plan detail screen. Each design-gate
 * link selects one fixed state (`happy`, `low-quota`, `empty`, `loading`,
 * `error`) without touching a backend.
 */
export function CodingPlanDetailFixture({
  state,
}: Readonly<{ state: CodingPlanDetailFixtureState }>) {
  const control = {
    errorVariant: 'neutral' as const,
    isPermanentError: false,
    isRetrying: false,
    onRetry: noop,
  };
  return (
    <CodingPlanDetailView
      detail={detailState(state)}
      quota={quotaState(state)}
      billing={billingState(state)}
      detailControl={control}
      quotaControl={control}
      billingControl={{
        ...control,
        isLoadingMore: false,
        isNextPageError: false,
        isNextPageRetryable: true,
        onLoadMore: noop,
        onRetryNextPage: noop,
      }}
      refreshing={false}
      onRefresh={noop}
    />
  );
}
