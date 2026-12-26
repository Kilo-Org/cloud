const mockUseQuery = jest.fn();
const mockUseMutation = jest.fn();
const mockUseTRPC = jest.fn();
const mockSubscribeCard = jest.fn((_props: unknown) => null);

jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: (...args: unknown[]) => mockUseMutation(...args),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockUseTRPC(),
}));
jest.mock('@/components/profile/kilo-pass/KiloPassActiveSubscriptionCard', () => ({
  KiloPassActiveSubscriptionCard: () => null,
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
    mockUseQuery.mockReturnValue({
      isPending: false,
      isError: false,
      data: {
        subscription: null,
        isEligibleForFirstMonthPromo: true,
        averageMonthlyUsageUsd: 120,
      },
    });
    mockUseMutation.mockReturnValue({
      isPending: false,
      mutate: jest.fn(),
    });
  });

  test('loads subscription state and recommendation in a single query', async () => {
    const { ProfileKiloPassSection } = await import('./ProfileKiloPassSection');

    renderToStaticMarkup(React.createElement(ProfileKiloPassSection));

    const trpc = mockUseTRPC.mock.results[0]?.value as {
      kiloPass: {
        getState: { queryOptions: jest.Mock };
        getAverageMonthlyUsageLast3Months: { queryOptions: jest.Mock };
      };
    };
    expect(mockUseQuery).toHaveBeenCalledTimes(1);
    expect(trpc.kiloPass.getState.queryOptions).toHaveBeenCalledWith({
      includeAverageMonthlyUsageLast3Months: true,
    });
    expect(trpc.kiloPass.getAverageMonthlyUsageLast3Months.queryOptions).not.toHaveBeenCalled();
    expect(mockSubscribeCard).toHaveBeenCalledWith(
      expect.objectContaining({ recommendedTier: KiloPassTier.Tier199 })
    );
  });
});
