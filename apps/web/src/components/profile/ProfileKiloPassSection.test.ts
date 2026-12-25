import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, beforeEach, jest } from '@jest/globals';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { recommendKiloPassTierFromAverageMonthlyUsageUsd } from '@/lib/kilo-pass/recommend-tier';

// Jest compiles JSX with the classic runtime, so expose React for components rendered here.
globalThis.React = React;

const mockUseQuery = jest.fn();
const mockGetStateQueryOptions = jest.fn();
const mockAverageUsageQueryOptions = jest.fn();
const mockSubscribeCard = jest.fn();
const mockActiveSubscriptionCard = jest.fn();
const mockLoadingCard = jest.fn();

jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: () => ({ isPending: false, mutate: jest.fn() }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    kiloPass: {
      getState: {
        queryOptions: (...args: unknown[]) => {
          mockGetStateQueryOptions(...args);
          return { queryKey: ['kiloPass', 'getState', ...args], queryFn: jest.fn() };
        },
      },
      getAverageMonthlyUsageLast3Months: {
        queryOptions: (...args: unknown[]) => {
          mockAverageUsageQueryOptions(...args);
          return { queryKey: ['kiloPass', 'averageUsage', ...args], queryFn: jest.fn() };
        },
      },
      createCheckoutSession: { mutationOptions: () => ({}) },
    },
  }),
}));

jest.mock('@/components/profile/kilo-pass/KiloPassSubscribeCard', () => ({
  KiloPassSubscribeCard: (props: Record<string, unknown>) => {
    mockSubscribeCard(props);
    return null;
  },
}));

jest.mock('@/components/profile/kilo-pass/KiloPassActiveSubscriptionCard', () => ({
  KiloPassActiveSubscriptionCard: (props: Record<string, unknown>) => {
    mockActiveSubscriptionCard(props);
    return null;
  },
}));

jest.mock('@/components/profile/kilo-pass/KiloPassLoadingCard', () => ({
  KiloPassLoadingCard: () => {
    mockLoadingCard();
    return null;
  },
}));

jest.mock('@/components/referrals/KiloPassReferralButton', () => ({
  KiloPassReferralButton: () => null,
}));

describe('ProfileKiloPassSection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseQuery.mockReturnValue({
      isPending: false,
      isError: false,
      data: {
        subscription: null,
        isEligibleForFirstMonthPromo: true,
        averageMonthlyUsageUsd: 12.5,
      },
    });
  });

  it('requests usage with subscription state and recommends a tier from that response', async () => {
    const { ProfileKiloPassSection } = await import('./ProfileKiloPassSection');

    renderToStaticMarkup(React.createElement(ProfileKiloPassSection));

    expect(mockGetStateQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockGetStateQueryOptions).toHaveBeenCalledWith({ includeAverageMonthlyUsage: true });
    expect(mockAverageUsageQueryOptions).not.toHaveBeenCalled();
    expect(mockUseQuery).toHaveBeenCalledTimes(1);
    expect(mockSubscribeCard).toHaveBeenCalledWith(
      expect.objectContaining({
        recommendedTier: recommendKiloPassTierFromAverageMonthlyUsageUsd({
          averageMonthlyUsageUsd: 12.5,
        }),
      })
    );
  });

  it('renders the subscribe card without a recommendation when usage is unavailable', async () => {
    mockUseQuery.mockReturnValue({
      isPending: false,
      isError: false,
      data: {
        subscription: null,
        isEligibleForFirstMonthPromo: true,
        averageMonthlyUsageUsd: null,
      },
    });
    const { ProfileKiloPassSection } = await import('./ProfileKiloPassSection');

    renderToStaticMarkup(React.createElement(ProfileKiloPassSection));

    expect(mockAverageUsageQueryOptions).not.toHaveBeenCalled();
    expect(mockSubscribeCard).toHaveBeenCalledWith(
      expect.objectContaining({
        recommendedTier: null,
        showFirstMonthPromo: true,
      })
    );
  });

  it('renders the active subscription card without querying trailing usage', async () => {
    mockUseQuery.mockReturnValue({
      isPending: false,
      isError: false,
      data: {
        subscription: { status: 'active' },
        isEligibleForFirstMonthPromo: false,
      },
    });
    const { ProfileKiloPassSection } = await import('./ProfileKiloPassSection');

    renderToStaticMarkup(React.createElement(ProfileKiloPassSection));

    expect(mockGetStateQueryOptions).toHaveBeenCalledWith({ includeAverageMonthlyUsage: true });
    expect(mockAverageUsageQueryOptions).not.toHaveBeenCalled();
    expect(mockUseQuery).toHaveBeenCalledTimes(1);
    expect(mockActiveSubscriptionCard).toHaveBeenCalledWith({
      subscription: { status: 'active' },
    });
    expect(mockSubscribeCard).not.toHaveBeenCalled();
  });

  it('keeps the selected cadence available to checkout in the subscribe card', async () => {
    const { ProfileKiloPassSection } = await import('./ProfileKiloPassSection');

    renderToStaticMarkup(React.createElement(ProfileKiloPassSection));

    expect(mockSubscribeCard).toHaveBeenCalledWith(
      expect.objectContaining({
        cadence: KiloPassCadence.Monthly,
        recommendedTier: KiloPassTier.Tier19,
      })
    );
  });
});
