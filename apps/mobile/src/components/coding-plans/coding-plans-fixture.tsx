/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import {
  type CodingPlansListState,
  type CodingPlanSubscription,
  deriveCodingPlansListState,
} from '@/lib/billing/coding-plans';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';

import { CodingPlansListView } from './coding-plans-screen';

export type CodingPlansFixtureState = 'happy' | 'empty' | 'loading' | 'error';

const FIXTURE_STATES = ['happy', 'empty', 'loading', 'error'] as const;

export function isCodingPlansFixtureState(
  value: string | undefined
): value is CodingPlansFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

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
        onOpenSubscription={noop}
      />
    </TabBarLabelContext>
  );
}
