import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, jest, test } from '@jest/globals';

import { KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';

const mockUseQuery = jest.fn();
const mockUseMutation = jest.fn();
const mockGetStateQueryOptions = jest.fn();
const mockGetAverageMonthlyUsageQueryOptions = jest.fn();
const mockSubscribeCard = jest.fn();

jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: (...args: unknown[]) => mockUseMutation(...args),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    kiloPass: {
      getState: {
        queryOptions: (...args: unknown[]) => mockGetStateQueryOptions(...args),
      },
      getAverageMonthlyUsageLast3Months: {
        queryOptions: (...args: unknown[]) => {
          mockGetAverageMonthlyUsageQueryOptions(...args);
          throw new Error('ProfileKiloPassSection must not query monthly usage separately');
        },
      },
      createCheckoutSession: {
        mutationOptions: () => ({}),
      },
    },
  }),
}));

jest.mock('@/components/profile/kilo-pass/KiloPassActiveSubscriptionCard', () => ({
  KiloPassActiveSubscriptionCard: () => null,
}));
jest.mock('@/components/profile/kilo-pass/KiloPassLoadingCard', () => ({
  KiloPassLoadingCard: () => null,
}));
jest.mock('@/components/profile/kilo-pass/KiloPassSubscribeCard', () => ({
  KiloPassSubscribeCard: (props: unknown) => {
    mockSubscribeCard(props);
    return null;
  },
}));
jest.mock('@/components/referrals/KiloPassReferralButton', () => ({
  KiloPassReferralButton: () => null,
}));
jest.mock('sonner', () => ({
  toast: { error: jest.fn() },
}));

(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe('ProfileKiloPassSection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseMutation.mockReturnValue({ mutate: jest.fn(), isPending: false });
    mockUseQuery.mockReturnValue({
      data: {
        subscription: null,
        isEligibleForFirstMonthPromo: true,
        averageMonthlyUsageUsd: 10,
      },
      isPending: false,
      isError: false,
      isSuccess: true,
    });
  });

  test('reads subscription state and the usage recommendation from one query', async () => {
    const { ProfileKiloPassSection } = await import('./ProfileKiloPassSection');
    renderToStaticMarkup(createElement(ProfileKiloPassSection));

    expect(mockGetStateQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockGetStateQueryOptions).toHaveBeenCalledWith({
      includeAverageMonthlyUsage: true,
    });
    expect(mockGetAverageMonthlyUsageQueryOptions).not.toHaveBeenCalled();
    expect(mockUseQuery).toHaveBeenCalledTimes(1);
    expect(mockSubscribeCard).toHaveBeenCalledWith(
      expect.objectContaining({ recommendedTier: KiloPassTier.Tier19 })
    );
  });
});
