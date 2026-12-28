/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import {
  type CodingPlanBillingHistory,
  type CodingPlanBillingHistoryViewState,
  type CodingPlanDetailState,
  type CodingPlanSubscriptionDetail,
  type CodingPlanUsage,
  type CodingPlanUsageState,
  LOW_QUOTA_REMAINING_PERCENT_THRESHOLD,
} from '@/lib/billing/coding-plans';

import { CodingPlanDetailView } from './coding-plan-detail-screen';

export type CodingPlanDetailFixtureState = 'happy' | 'low-quota' | 'empty' | 'loading' | 'error';

const FIXTURE_STATES = ['happy', 'low-quota', 'empty', 'loading', 'error'] as const;

export function isCodingPlanDetailFixtureState(
  value: string | undefined
): value is CodingPlanDetailFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const SUBSCRIPTION = {
  id: 'coding-plan-detail-fixture-active',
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
} satisfies CodingPlanSubscriptionDetail;

const HAPPY_USAGE: CodingPlanUsage = {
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
        remainingPercent: 45,
        resetsAt: '2026-01-15T17:00:00.000Z',
        period: { unit: 'hour', value: 5 },
      },
      {
        id: 'daily',
        remainingPercent: 72,
        resetsAt: '2026-01-16T00:00:00.000Z',
        period: { unit: 'day', value: 1 },
      },
    ],
  },
};

const EMPTY_USAGE: CodingPlanUsage = {
  schemaVersion: 1,
  fetchedAt: '2026-01-15T12:00:00.000Z',
  subscription: {
    id: SUBSCRIPTION.id,
    planId: 'minimax-token-plan-plus',
    planName: SUBSCRIPTION.planName,
    providerId: 'minimax',
    providerName: SUBSCRIPTION.providerName,
    windows: [],
  },
};

const LOW_QUOTA_USAGE: CodingPlanUsage = {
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
        id: 'weekly',
        remainingPercent: LOW_QUOTA_REMAINING_PERCENT_THRESHOLD - 1,
        resetsAt: '2026-01-19T00:00:00.000Z',
        period: { unit: 'week', value: 1 },
      },
    ],
  },
};

const HAPPY_BILLING_ENTRIES: CodingPlanBillingHistory['entries'] = [
  {
    kind: 'credits',
    id: 'coding-plan-detail-billing-1',
    date: '2026-01-01T12:00:00.000Z',
    amountMicrodollars: 20_000_000,
    description: 'Coding plan: MiniMax Token Plan Plus',
  },
  {
    kind: 'credits',
    id: 'coding-plan-detail-billing-2',
    date: '2025-12-01T12:00:00.000Z',
    amountMicrodollars: 20_000_000,
    description: 'Coding plan: MiniMax Token Plan Plus',
  },
];

function detailStateFor(state: CodingPlanDetailFixtureState): CodingPlanDetailState {
  if (state === 'loading') {
    return { kind: 'loading' };
  }
  if (state === 'error') {
    return { kind: 'error' };
  }
  return { kind: 'ready', subscription: SUBSCRIPTION };
}

function usageStateFor(state: CodingPlanDetailFixtureState): CodingPlanUsageState | null {
  if (state === 'loading' || state === 'error') {
    return null;
  }
  if (state === 'empty') {
    return { kind: 'ready', usage: EMPTY_USAGE };
  }
  if (state === 'low-quota') {
    return { kind: 'ready', usage: LOW_QUOTA_USAGE };
  }
  return { kind: 'ready', usage: HAPPY_USAGE };
}

function billingHistoryStateFor(
  state: CodingPlanDetailFixtureState
): CodingPlanBillingHistoryViewState {
  if (state === 'loading') {
    return { kind: 'loading' };
  }
  if (state === 'error') {
    return { kind: 'error' };
  }
  if (state === 'empty') {
    return { kind: 'empty' };
  }
  return {
    kind: 'rows',
    entries: HAPPY_BILLING_ENTRIES,
    hasMore: true,
    cursor: '1',
    loadingMore: false,
    loadMoreFailed: false,
  };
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
  const usageState = usageStateFor(state);
  return (
    <CodingPlanDetailView
      state={detailStateFor(state)}
      errorVariant="neutral"
      isPermanentError={false}
      isRetrying={false}
      onRetry={noop}
      usage={
        usageState === null
          ? null
          : {
              state: usageState,
              errorVariant: 'neutral',
              isPermanentError: false,
              isRetrying: false,
              onRetry: noop,
            }
      }
      billingHistory={{
        state: billingHistoryStateFor(state),
        errorVariant: 'neutral',
        isPermanentError: false,
        isRetrying: false,
        onRetry: noop,
        onLoadMore: noop,
        onRetryLoadMore: noop,
      }}
    />
  );
}
