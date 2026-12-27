/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import {
  type CodingPlanBillingEntry,
  type CodingPlanBillingHistoryState,
  type CodingPlanDetail,
  type CodingPlanDetailState,
  type CodingPlanQuotaWindow,
  type CodingPlanUsageState,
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

const DETAIL_SUBSCRIPTION: CodingPlanDetail = {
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
};

const HAPPY_WINDOWS: readonly CodingPlanQuotaWindow[] = [
  {
    id: 'five_hour',
    remainingPercent: 82,
    resetsAt: '2026-02-01T17:00:00.000Z',
    period: { unit: 'hour', value: 5 },
  },
  {
    id: 'weekly',
    remainingPercent: 64,
    resetsAt: '2026-02-05T00:00:00.000Z',
    period: { unit: 'week', value: 1 },
  },
];

const LOW_QUOTA_WINDOWS: readonly CodingPlanQuotaWindow[] = [
  {
    id: 'five_hour',
    remainingPercent: 10,
    resetsAt: '2026-02-01T17:00:00.000Z',
    period: { unit: 'hour', value: 5 },
  },
  {
    id: 'weekly',
    remainingPercent: 4,
    resetsAt: '2026-02-05T00:00:00.000Z',
    period: { unit: 'week', value: 1 },
  },
];

const BILLING_ENTRIES: readonly CodingPlanBillingEntry[] = [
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
    date: '2025-12-01T00:00:00.000Z',
    amountMicrodollars: 20_000_000,
    description: 'Coding plan: MiniMax Token Plan Plus',
  },
];

function detailState(state: CodingPlanDetailFixtureState): CodingPlanDetailState {
  if (state === 'loading') {
    return { kind: 'loading' };
  }
  if (state === 'error') {
    return { kind: 'error' };
  }
  return { kind: 'ready', subscription: DETAIL_SUBSCRIPTION, stale: false };
}

function usageState(state: CodingPlanDetailFixtureState): CodingPlanUsageState {
  if (state === 'loading') {
    return { kind: 'loading' };
  }
  if (state === 'error') {
    return { kind: 'error' };
  }
  if (state === 'empty') {
    return { kind: 'empty', stale: false };
  }
  return {
    kind: 'windows',
    windows: state === 'low-quota' ? LOW_QUOTA_WINDOWS : HAPPY_WINDOWS,
    fetchedAt: '2026-02-01T12:00:00.000Z',
    stale: false,
  };
}

function billingState(state: CodingPlanDetailFixtureState): CodingPlanBillingHistoryState {
  if (state === 'loading') {
    return { kind: 'loading' };
  }
  if (state === 'error') {
    return { kind: 'error' };
  }
  if (state === 'empty') {
    return { kind: 'empty', stale: false };
  }
  return { kind: 'entries', entries: BILLING_ENTRIES, hasMore: state === 'happy', stale: false };
}

const noop = () => undefined;

/**
 * Development-only renderer for the Coding Plan detail screen. The design gate
 * opens `happy`, `low-quota`, `empty`, `loading`, and `error` states through
 * `kiloapp:///dev/coding-plan-detail-fixture/<state>`, so every state can be
 * measured without a backend.
 */
export function CodingPlanDetailFixture({
  state,
}: Readonly<{ state: CodingPlanDetailFixtureState }>) {
  return (
    <TabBarLabelContext value={null}>
      <CodingPlanDetailView
        state={detailState(state)}
        errorVariant="neutral"
        isPermanentError={false}
        isRetrying={false}
        onRetry={noop}
        usageState={usageState(state)}
        usageErrorVariant="neutral"
        isRetryingUsage={false}
        onRetryUsage={noop}
        billingState={billingState(state)}
        billingErrorVariant="neutral"
        isRetryingBilling={false}
        onRetryBilling={noop}
        onLoadMoreBilling={noop}
        isLoadingMoreBilling={false}
      />
    </TabBarLabelContext>
  );
}
