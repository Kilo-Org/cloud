import { describe, expect, it } from 'vitest';

import {
  type CodingPlanSubscription,
  deriveCodingPlanBillingHistoryState,
  deriveCodingPlanDetailState,
  deriveCodingPlanQuotaState,
  getCodingPlanApiKeyRouting,
  parseCodingPlanBillingEntryDescription,
} from './coding-plans';

function subscription(overrides: Partial<CodingPlanSubscription> = {}): CodingPlanSubscription {
  return {
    id: 'sub-active',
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
    creditRenewalAt: '2026-01-31T00:00:00.000Z',
    cancelAtPeriodEnd: false,
    paymentGraceExpiresAt: null,
    canceledAt: null,
    cancellationReason: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    costKiloCredits: 20,
    ...overrides,
  };
}

function usage(remainingPercent = 42) {
  return {
    schemaVersion: 1 as const,
    fetchedAt: '2026-01-15T12:00:00.000Z',
    subscription: {
      id: 'sub-active',
      planId: 'minimax-token-plan-plus' as const,
      planName: 'Token Plan Plus',
      providerId: 'minimax' as const,
      providerName: 'MiniMax',
      windows: [
        {
          id: 'five_hour',
          remainingPercent,
          resetsAt: '2026-01-15T17:00:00.000Z',
          period: { unit: 'hour' as const, value: 5 },
        },
      ],
    },
  };
}

const billingEntry = (id: string) => ({
  kind: 'credits' as const,
  id,
  date: '2026-01-01T00:00:00.000Z',
  amountMicrodollars: 1_000_000,
  description: `Credit ${id}`,
});

describe('parseCodingPlanBillingEntryDescription', () => {
  it('extracts the plan from the generated prefix and leaves other descriptions alone', () => {
    expect(parseCodingPlanBillingEntryDescription('Coding plan: MiniMax Token Plan Plus')).toEqual({
      kind: 'coding-plan',
      plan: 'MiniMax Token Plan Plus',
    });
    expect(parseCodingPlanBillingEntryDescription('Coding plan: ')).toEqual({
      kind: 'text',
      text: 'Coding plan: ',
    });
    expect(parseCodingPlanBillingEntryDescription('Ledger note')).toEqual({
      kind: 'text',
      text: 'Ledger note',
    });
  });
});

describe('API key routing state copy keys', () => {
  it('maps the installed and unmanaged routing states', () => {
    expect(getCodingPlanApiKeyRouting(subscription())).toEqual({
      kind: 'managed',
      setupKey: 'codingPlans.apiKeyInstalled',
      routeLabel: 'MiniMax via Kilo Gateway',
    });
    expect(getCodingPlanApiKeyRouting(subscription({ hasInstalledByokKey: false }))).toEqual({
      kind: 'unmanaged',
      setupKey: 'codingPlans.apiKeyNotInstalled',
      routingKey: 'codingPlans.routingNotConfigured',
    });
  });
});

describe('deriveCodingPlanDetailState', () => {
  it('derives loading, empty, error and stale-happy states', () => {
    const active = subscription();
    const base = { subscriptionId: active.id, isPending: false, isError: false, data: active };
    expect(deriveCodingPlanDetailState({ ...base, subscriptionId: null })).toEqual({
      kind: 'empty',
    });
    expect(deriveCodingPlanDetailState({ ...base, data: undefined, isPending: true })).toEqual({
      kind: 'loading',
    });
    expect(deriveCodingPlanDetailState({ ...base, data: undefined, isError: true })).toEqual({
      kind: 'error',
    });
    expect(deriveCodingPlanDetailState(base)).toEqual({
      kind: 'happy',
      subscription: active,
      stale: false,
    });
    expect(deriveCodingPlanDetailState({ ...base, isError: true })).toEqual({
      kind: 'happy',
      subscription: active,
      stale: true,
    });
  });
});

describe('deriveCodingPlanQuotaState', () => {
  it('derives empty, loading, error and stale-happy quota states', () => {
    const base = { canQueryUsage: true, isPending: false, isError: false, data: undefined };
    expect(deriveCodingPlanQuotaState({ ...base, canQueryUsage: false })).toEqual({
      kind: 'empty',
    });
    expect(deriveCodingPlanQuotaState({ ...base, isPending: true })).toEqual({ kind: 'loading' });
    expect(deriveCodingPlanQuotaState({ ...base, isError: true })).toEqual({ kind: 'error' });
    const data = usage(55);
    expect(deriveCodingPlanQuotaState({ ...base, data })).toEqual({
      kind: 'happy',
      windows: data.subscription.windows,
      stale: false,
    });
    expect(deriveCodingPlanQuotaState({ ...base, data, isError: true })).toEqual({
      kind: 'happy',
      windows: data.subscription.windows,
      stale: true,
    });
    expect(
      deriveCodingPlanQuotaState({
        ...base,
        data: { ...data, subscription: { ...data.subscription, windows: [] } },
      })
    ).toEqual({ kind: 'empty' });
  });
});

describe('deriveCodingPlanBillingHistoryState', () => {
  it('derives paging states and deduplicates entry IDs across pages', () => {
    const first = billingEntry('tx-1');
    const duplicate = billingEntry('tx-1');
    const second = billingEntry('tx-2');
    const emptyPage = [{ entries: [], hasMore: false, cursor: null }];
    expect(
      deriveCodingPlanBillingHistoryState({
        isPending: true,
        isError: false,
        pages: undefined,
        hasMore: false,
      })
    ).toEqual({ kind: 'loading' });
    expect(
      deriveCodingPlanBillingHistoryState({
        isPending: false,
        isError: true,
        pages: undefined,
        hasMore: false,
      })
    ).toEqual({ kind: 'error' });
    expect(
      deriveCodingPlanBillingHistoryState({
        isPending: false,
        isError: false,
        pages: emptyPage,
        hasMore: false,
      })
    ).toEqual({ kind: 'empty', stale: false });
    expect(
      deriveCodingPlanBillingHistoryState({
        isPending: false,
        isError: true,
        pages: emptyPage,
        hasMore: false,
      })
    ).toEqual({ kind: 'empty', stale: true });
    expect(
      deriveCodingPlanBillingHistoryState({
        isPending: false,
        isError: true,
        pages: [
          { entries: [first, duplicate], hasMore: true, cursor: 'c2' },
          { entries: [duplicate, second], hasMore: false, cursor: null },
        ],
        hasMore: true,
      })
    ).toEqual({ kind: 'rows', entries: [first, second], hasMore: true, stale: true });
  });
});
