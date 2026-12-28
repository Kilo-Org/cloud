/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import {
  type CodingPlanBillingHistoryState,
  type CodingPlanDetailState,
  type CodingPlanSubscription,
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

const SUBSCRIPTION: CodingPlanSubscription = {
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
  creditRenewalAt: '2026-02-20T12:00:00.000Z',
  cancelAtPeriodEnd: false,
  paymentGraceExpiresAt: null,
  canceledAt: null,
  cancellationReason: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  costKiloCredits: 20,
};

const HAPPY_USAGE: CodingPlanUsageState = {
  kind: 'ready',
  windows: [
    {
      id: 'five_hour',
      remainingPercent: 64,
      resetsAt: '2026-01-31T18:00:00.000Z',
      startsAt: '2026-01-31T13:00:00.000Z',
      period: { unit: 'hour', value: 5 },
    },
    {
      id: 'weekly',
      remainingPercent: 38,
      resetsAt: '2026-02-02T12:00:00.000Z',
      period: { unit: 'week', value: 1 },
    },
  ],
};

const LOW_QUOTA_USAGE: CodingPlanUsageState = {
  kind: 'ready',
  windows: [
    {
      id: 'five_hour',
      remainingPercent: 10,
      resetsAt: '2026-01-31T18:00:00.000Z',
      period: { unit: 'hour', value: 5 },
    },
    {
      id: 'weekly',
      remainingPercent: 42,
      resetsAt: '2026-02-02T12:00:00.000Z',
      period: { unit: 'week', value: 1 },
    },
  ],
};

const BILLING_HISTORY: CodingPlanBillingHistoryState = {
  kind: 'entries',
  entries: [
    {
      kind: 'credits',
      id: 'coding-plan-billing-fixture-1',
      date: '2026-01-01T12:00:00.000Z',
      amountMicrodollars: 20_000_000,
      description: 'Coding plan: MiniMax Token Plan Plus',
    },
  ],
  hasMore: false,
  loadingMore: false,
  loadMoreError: false,
  retryable: true,
};

const noop = () => undefined;

type CodingPlanDetailFixtureData = {
  detail: CodingPlanDetailState;
  usage: CodingPlanUsageState;
  billing: CodingPlanBillingHistoryState;
};

function fixtureState(state: CodingPlanDetailFixtureState): CodingPlanDetailFixtureData {
  if (state === 'happy') {
    return {
      detail: { kind: 'detail', subscription: SUBSCRIPTION },
      usage: HAPPY_USAGE,
      billing: BILLING_HISTORY,
    };
  }
  if (state === 'low-quota') {
    return {
      detail: { kind: 'detail', subscription: SUBSCRIPTION },
      usage: LOW_QUOTA_USAGE,
      billing: BILLING_HISTORY,
    };
  }
  if (state === 'empty') {
    return {
      detail: { kind: 'empty' },
      usage: { kind: 'ready', windows: [] },
      billing: { kind: 'empty' },
    };
  }
  if (state === 'loading') {
    return {
      detail: { kind: 'loading' },
      usage: { kind: 'loading' },
      billing: { kind: 'loading' },
    };
  }
  return {
    detail: { kind: 'error' },
    usage: { kind: 'loading' },
    billing: { kind: 'loading' },
  };
}

/**
 * Development-only renderer for the Coding Plan detail screen. The design gate
 * opens `happy`, `low-quota`, `empty`, `loading`, and `error` states through
 * `kiloapp:///dev/coding-plan-detail-fixture/<state>` without a backend.
 */
export function CodingPlanDetailFixture({
  state,
}: Readonly<{ state: CodingPlanDetailFixtureState }>) {
  const { detail, usage, billing } = fixtureState(state);
  return (
    <TabBarLabelContext value={null}>
      <CodingPlanDetailView
        state={detail}
        detailErrorVariant="neutral"
        isPermanentDetailError={false}
        isRetryingDetail={false}
        onRetryDetail={noop}
        usage={usage}
        isRetryingUsage={false}
        onRetryUsage={noop}
        billing={billing}
        isRetryingBilling={false}
        onRetryBilling={noop}
        onLoadMoreBilling={noop}
      />
    </TabBarLabelContext>
  );
}
