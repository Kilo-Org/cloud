const mockUseQuery = jest.fn();
const mockUseMutation = jest.fn();
const mockUseTRPC = jest.fn();
const mockSubscribeCard = jest.fn((_props: unknown) => null);
const mockActiveSubscriptionCard = jest.fn((_props: unknown) => null);

jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: (...args: unknown[]) => mockUseMutation(...args),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockUseTRPC(),
}));
jest.mock('@/components/profile/kilo-pass/KiloPassActiveSubscriptionCard', () => ({
  KiloPassActiveSubscriptionCard: (props: unknown) => mockActiveSubscriptionCard(props),
}));
jest.mock('@/components/profile/kilo-pass/KiloPassLoadingCard', () => ({
  KiloPassLoadingCard: () => null,
}));
jest.mock('@/components/profile/kilo-pass/KiloPassSubscribeCard', () => ({
  KiloPassSubscribeCard: (props: unknown) => mockSubscribeCard(props),
}));
jest.mock('@/components/referrals/KiloPassReferralButton', () => ({
  KiloPassReferralButton: () => null,
}));
jest.mock('sonner', () => ({ toast: { error: jest.fn() } }));

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryResult = {
  isPending: boolean;
  isError: boolean;
  isSuccess: boolean;
  data?: unknown;
};

let mockStateResult: QueryResult;
let mockUsageResult: QueryResult;

describe('ProfileKiloPassSection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const getStateQueryOptions = jest.fn(() => ({
      queryKey: ['kiloPass', 'getState'],
    }));
    const getAverageUsageQueryOptions = jest.fn(() => ({
      queryKey: ['kiloPass', 'getAverageMonthlyUsageLast3Months'],
    }));
    mockUseTRPC.mockReturnValue({
      kiloPass: {
        getState: { queryOptions: getStateQueryOptions },
        getAverageMonthlyUsageLast3Months: { queryOptions: getAverageUsageQueryOptions },
        createCheckoutSession: { mutationOptions: jest.fn(() => ({})) },
      },
    });
    mockStateResult = {
      isPending: false,
      isError: false,
      isSuccess: true,
      data: {
        subscription: null,
        isEligibleForFirstMonthPromo: true,
      },
    };
    mockUsageResult = {
      isPending: false,
      isError: false,
      isSuccess: true,
      data: { averageMonthlyUsageUsd: 120 },
    };
    mockUseQuery.mockImplementation((options: unknown) => {
      const { queryKey } = options as { queryKey: unknown[] };
      return queryKey[1] === 'getAverageMonthlyUsageLast3Months'
        ? mockUsageResult
        : mockStateResult;
    });
    mockUseMutation.mockReturnValue({
      isPending: false,
      mutate: jest.fn(),
    });
  });

  test('uses the shared state cache key and loads the recommendation separately', async () => {
    const { ProfileKiloPassSection } = await import('./ProfileKiloPassSection');

    renderToStaticMarkup(React.createElement(ProfileKiloPassSection));

    const trpc = mockUseTRPC.mock.results[0]?.value as {
      kiloPass: {
        getState: { queryOptions: jest.Mock };
        getAverageMonthlyUsageLast3Months: { queryOptions: jest.Mock };
      };
    };
    expect(trpc.kiloPass.getState.queryOptions).toHaveBeenCalledWith();
    expect(trpc.kiloPass.getAverageMonthlyUsageLast3Months.queryOptions).toHaveBeenCalledWith();
    expect(mockUseQuery).toHaveBeenCalledTimes(2);
    const queryOptions = mockUseQuery.mock.calls.map(call => call[0]) as Array<{
      queryKey: unknown[];
      enabled?: boolean;
    }>;
    expect(queryOptions.find(options => options.queryKey[1] === 'getState')).toEqual({
      queryKey: ['kiloPass', 'getState'],
    });
    expect(
      queryOptions.find(options => options.queryKey[1] === 'getAverageMonthlyUsageLast3Months')
    ).toEqual({
      queryKey: ['kiloPass', 'getAverageMonthlyUsageLast3Months'],
      enabled: true,
      retry: false,
      refetchOnMount: false,
    });
    expect(mockSubscribeCard).toHaveBeenCalledWith(
      expect.objectContaining({ recommendedTier: KiloPassTier.Tier199 })
    );
  });

  test('does not re-issue the recommendation query when the server marks it unavailable', async () => {
    mockUsageResult = { isPending: true, isError: false, isSuccess: false };
    const { ProfileKiloPassSection } = await import('./ProfileKiloPassSection');

    renderToStaticMarkup(React.createElement(ProfileKiloPassSection, { usageUnavailable: true }));

    const queryOptions = mockUseQuery.mock.calls.map(call => call[0]) as Array<{
      queryKey: unknown[];
      enabled?: boolean;
    }>;
    expect(
      queryOptions.find(options => options.queryKey[1] === 'getAverageMonthlyUsageLast3Months')
        ?.enabled
    ).toBe(false);
    expect(mockSubscribeCard).toHaveBeenCalledWith(
      expect.objectContaining({ recommendedTier: null })
    );
  });

  test('skips the recommendation query for an active subscription', async () => {
    mockStateResult = {
      isPending: false,
      isError: false,
      isSuccess: true,
      data: { subscription: { status: 'active' }, isEligibleForFirstMonthPromo: false },
    };
    mockUsageResult = {
      isPending: false,
      isError: false,
      isSuccess: true,
      data: { averageMonthlyUsageUsd: 120 },
    };
    const { ProfileKiloPassSection } = await import('./ProfileKiloPassSection');

    renderToStaticMarkup(React.createElement(ProfileKiloPassSection));

    const queryOptions = mockUseQuery.mock.calls.map(call => call[0]) as Array<{
      queryKey: unknown[];
      enabled?: boolean;
    }>;
    expect(
      queryOptions.find(options => options.queryKey[1] === 'getAverageMonthlyUsageLast3Months')
        ?.enabled
    ).toBe(false);
    expect(mockSubscribeCard).not.toHaveBeenCalled();
    expect(mockActiveSubscriptionCard).toHaveBeenCalledWith(
      expect.objectContaining({ subscription: { status: 'active' } })
    );
  });

  test.each([
    ['pending', { isPending: true, isError: false, isSuccess: false }],
    ['failed', { isPending: false, isError: true, isSuccess: false }],
  ])(
    'shows the subscribe card without a recommendation when usage is %s',
    async (_label, usage) => {
      mockUsageResult = usage as QueryResult;
      const { ProfileKiloPassSection } = await import('./ProfileKiloPassSection');

      renderToStaticMarkup(React.createElement(ProfileKiloPassSection));

      expect(mockSubscribeCard).toHaveBeenCalledWith(
        expect.objectContaining({ recommendedTier: null })
      );
      expect(mockActiveSubscriptionCard).not.toHaveBeenCalled();
    }
  );
});
