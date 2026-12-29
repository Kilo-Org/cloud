/* eslint-disable @typescript-eslint/no-require-imports -- Jest mocks must be registered before loading the page. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryResult = {
  data: unknown;
  isPending: boolean;
  isLoading: boolean;
  isError: boolean;
};

let mockQueryKeys: string[] = [];
let mockQueryResults: Record<string, QueryResult> = {};
let mockContentProps: Record<string, unknown> | null = null;

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryKey: readonly unknown[] }) => {
    const key = String(options.queryKey[0]);
    mockQueryKeys.push(key);
    return (
      mockQueryResults[key] ?? {
        data: undefined,
        isPending: false,
        isLoading: false,
        isError: false,
      }
    );
  },
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    kiloPass: {
      getReferralRewardSummary: {
        queryOptions: () => ({ queryKey: ['getReferralRewardSummary'] }),
      },
      getState: {
        queryOptions: () => ({ queryKey: ['getState'] }),
      },
    },
  }),
}));

jest.mock('@/components/referrals/KiloPassReferralPageContent', () => ({
  KiloPassReferralPageContent: (props: Record<string, unknown>) => {
    mockContentProps = props;
    return createElement('div', { 'data-testid': 'referral-content' }, 'referral content');
  },
}));

jest.mock('@/components/referrals/ImpactAdvocateReferralCard', () => ({
  ImpactAdvocateReferralWidget: () => createElement('div', null, 'widget'),
}));

const { KiloPassReferralPageClient: KiloPassReferralPage } =
  require('@/app/(app)/subscriptions/kilo-pass/refer/KiloPassReferralPageClient') as {
    KiloPassReferralPageClient: () => ReactElement;
  };

const summary = {
  subscriptionContext: {
    status: 'active',
    cadence: 'monthly',
    cancelAtPeriodEnd: true,
  },
  totals: {
    totalRewards: 0,
    pendingRewards: 0,
    appliedRewards: 0,
    totalRewardAmountUsd: 0,
    pendingRewardAmountUsd: 0,
    appliedRewardAmountUsd: 0,
  },
  referrerCap: {
    grantedRewards: 0,
    limit: 5,
    reached: false,
  },
  rewards: [],
};

describe('KiloPassReferralPage', () => {
  beforeEach(() => {
    mockQueryKeys = [];
    mockQueryResults = {};
    mockContentProps = null;
  });

  it('queries only the reward summary and passes its subscription context', () => {
    mockQueryResults = {
      getReferralRewardSummary: {
        data: summary,
        isPending: false,
        isLoading: false,
        isError: false,
      },
    };

    renderToStaticMarkup(createElement(KiloPassReferralPage));

    expect(mockQueryKeys).toEqual(['getReferralRewardSummary']);
    expect(mockQueryKeys).not.toContain('getState');
    expect(mockContentProps).toEqual(
      expect.objectContaining({
        summary,
        subscriptionContext: summary.subscriptionContext,
        isSubscriptionContextLoading: false,
        isLoading: false,
        errorMessage: null,
      })
    );
  });

  it('keeps eligibility loading while the reward summary query is pending', () => {
    mockQueryResults = {
      getReferralRewardSummary: {
        data: undefined,
        isPending: true,
        isLoading: true,
        isError: false,
      },
    };

    renderToStaticMarkup(createElement(KiloPassReferralPage));

    expect(mockQueryKeys).toEqual(['getReferralRewardSummary']);
    expect(mockContentProps).toEqual(
      expect.objectContaining({
        summary: null,
        subscriptionContext: null,
        isSubscriptionContextLoading: true,
        isLoading: true,
        errorMessage: null,
      })
    );
  });

  it('passes a null subscription context when the summary has no subscription', () => {
    mockQueryResults = {
      getReferralRewardSummary: {
        data: { ...summary, subscriptionContext: null },
        isPending: false,
        isLoading: false,
        isError: false,
      },
    };

    renderToStaticMarkup(createElement(KiloPassReferralPage));

    expect(mockQueryKeys).not.toContain('getState');
    expect(mockContentProps).toEqual(
      expect.objectContaining({
        subscriptionContext: null,
        isSubscriptionContextLoading: false,
      })
    );
  });
});
