import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const mockUseQuery = jest.fn();
const mockUseMutation = jest.fn();

jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: (...args: unknown[]) => mockUseMutation(...args),
}));

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams('session_id=cs_test_123'),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    kiloPass: {
      getCheckoutReturnState: {
        queryOptions: (input: unknown) => ({
          queryKey: ['kiloPass.getCheckoutReturnState', input],
        }),
      },
      activateCheckoutHosting: {
        mutationOptions: (options: unknown) => options,
      },
    },
  }),
}));

jest.mock('@/components/BigLoader', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/layouts/PageContainer', () => ({
  PageContainer: ({ children }: { children?: unknown }) => children,
}));

type PollQuery = {
  state: {
    data?: { creditsAwarded?: boolean } | null;
    status: string;
    dataUpdateCount?: number;
  };
};

function makeQuery(overrides: Partial<PollQuery['state']> = {}): PollQuery {
  return {
    state: {
      data: { creditsAwarded: false },
      status: 'success',
      dataUpdateCount: 0,
      ...overrides,
    },
  };
}

describe('KiloPassAwardingCreditsClient polling', () => {
  async function loadClient() {
    const clientModule = await import('./KiloPassAwardingCreditsClient');
    const { KiloPassAwardingCreditsClient, getCheckoutReturnPollInterval } = clientModule;
    mockUseMutation.mockReturnValue({ mutate: jest.fn(), isPending: false });
    mockUseQuery.mockReturnValue({ data: undefined, isError: false });
    return { KiloPassAwardingCreditsClient, getCheckoutReturnPollInterval };
  }

  it('disables background-tab polling on the checkout status query', async () => {
    const { KiloPassAwardingCreditsClient } = await loadClient();

    renderToStaticMarkup(createElement(KiloPassAwardingCreditsClient));

    expect(mockUseQuery).toHaveBeenCalled();
    const queryOptions = mockUseQuery.mock.calls[0][0] as {
      refetchIntervalInBackground?: boolean;
      refetchInterval?: (query: PollQuery) => number | false;
    };
    expect(queryOptions.refetchIntervalInBackground).toBe(false);
    expect(queryOptions.refetchInterval?.(makeQuery({ dataUpdateCount: 0 }))).toBe(1000);
    expect(queryOptions.refetchInterval?.(makeQuery({ dataUpdateCount: 4 }))).toBe(10_000);
  });

  it('applies exponential foreground backoff and caps at 10 seconds', async () => {
    const { getCheckoutReturnPollInterval } = await loadClient();

    const intervals = [0, 1, 2, 3, 4, 5].map(count =>
      getCheckoutReturnPollInterval(makeQuery({ dataUpdateCount: count }), false)
    );

    expect(intervals).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000]);
  });

  it('stops polling when credits are awarded, the timeout elapses, or the query errors', async () => {
    const { getCheckoutReturnPollInterval } = await loadClient();

    expect(
      getCheckoutReturnPollInterval(makeQuery({ data: { creditsAwarded: true } }), false)
    ).toBe(false);
    expect(getCheckoutReturnPollInterval(makeQuery(), true)).toBe(false);
    expect(getCheckoutReturnPollInterval(makeQuery({ status: 'error' }), false)).toBe(false);
  });

  it('bounds total foreground polls across the 90-second timeout window', async () => {
    const { getCheckoutReturnPollInterval } = await loadClient();

    let elapsed = 0;
    let polls = 0;
    let dataUpdateCount = 0;
    while (elapsed < 90_000) {
      const interval = getCheckoutReturnPollInterval(makeQuery({ dataUpdateCount }), false);
      if (interval === false) break;
      elapsed += interval;
      if (elapsed >= 90_000) break;
      polls += 1;
      dataUpdateCount += 1;
    }

    expect(polls).toBeLessThanOrEqual(11);
    expect(polls).toBeGreaterThan(0);
  });
});
