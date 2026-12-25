import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  getKiloPassHostingRecoveryCopy,
  isKiloPassHostingRecoveryRetryable,
} from '@/lib/kilo-pass/hosting-recovery';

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

describe('Kilo Pass hosting recovery copy', () => {
  it.each([
    ['credits_not_settled', true, null, null],
    ['enrollment_failed', true, '/claw/subscription', 'Choose hosting plan'],
    ['requires_reprovision', false, null, null],
    ['signup_unavailable', false, '/profile', 'Go to profile'],
    ['hosting_ended', false, '/profile', 'Go to profile'],
    ['missing_instance', false, null, null],
    ['destroyed_instance', false, null, null],
    ['stale_intent', false, '/claw/subscription', 'Choose hosting plan'],
    ['invalid_intent', false, '/claw/subscription', 'Choose hosting plan'],
    ['insufficient_credits', false, '/claw/subscription', 'Review hosting options'],
    ['expired_commit', false, '/claw/subscription', 'Choose Standard hosting'],
    ['unexpected_error', false, null, null],
  ] as const)(
    'maps %s to the canonical recovery policy',
    (reason, canRetry, destination, destinationLabel) => {
      const copy = getKiloPassHostingRecoveryCopy(reason);
      expect(copy).toEqual(expect.objectContaining({ canRetry, destination, destinationLabel }));
      expect(copy.canRetry).toBe(isKiloPassHostingRecoveryRetryable(reason));
    }
  );
});

describe('KiloPassAwardingCreditsClient polling', () => {
  async function loadClient() {
    const clientModule = await import('./KiloPassAwardingCreditsClient');
    const {
      KiloPassAwardingCreditsClient,
      getCheckoutReturnPollInterval,
      startPollTimeoutController,
    } = clientModule;
    mockUseMutation.mockReturnValue({ mutate: jest.fn(), isPending: false });
    mockUseQuery.mockReturnValue({
      data: undefined,
      isError: false,
      isFetching: false,
      refetch: jest.fn(),
    });
    return {
      KiloPassAwardingCreditsClient,
      getCheckoutReturnPollInterval,
      startPollTimeoutController,
    };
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

  it('pauses the foreground timeout while hidden and resumes with the remaining time', async () => {
    const { startPollTimeoutController } = await loadClient();
    let visible = true;
    let now = 0;
    const visibilityListeners: (() => void)[] = [];
    const notifyVisibilityChange = () => {
      for (const listener of [...visibilityListeners]) listener();
    };
    let nextTimerId = 1;
    const timers = new Map<number, { callback: () => void; dueAt: number }>();
    const onTimeout = jest.fn();

    const stop = startPollTimeoutController({
      timeoutMs: 90_000,
      onTimeout,
      isHidden: () => !visible,
      subscribeVisibilityChange: listener => {
        visibilityListeners.push(listener);
        return () => {
          const index = visibilityListeners.indexOf(listener);
          if (index !== -1) visibilityListeners.splice(index, 1);
        };
      },
      now: () => now,
      setTimer: (callback, delayMs) => {
        const timerId = nextTimerId++;
        timers.set(timerId, { callback, dueAt: now + delayMs });
        return timerId;
      },
      clearTimer: handle => {
        timers.delete(handle as number);
      },
    });

    expect([...timers.values()].map(timer => timer.dueAt)).toEqual([90_000]);

    now = 10_000;
    visible = false;
    notifyVisibilityChange();
    expect(timers.size).toBe(0);

    // Long background time must not consume the foreground timeout.
    now = 300_000;
    expect(onTimeout).not.toHaveBeenCalled();

    visible = true;
    notifyVisibilityChange();
    expect([...timers.values()].map(timer => timer.dueAt)).toEqual([380_000]);

    now = 380_000;
    for (const [timerId, timer] of [...timers]) {
      timers.delete(timerId);
      timer.callback();
    }
    expect(onTimeout).toHaveBeenCalledTimes(1);

    stop();
  });

  it('offers a retry action that refetches after a query error', async () => {
    const { KiloPassAwardingCreditsClient } = await loadClient();
    const refetch = jest.fn();
    mockUseQuery.mockReturnValue({
      data: undefined,
      isError: true,
      isFetching: false,
      refetch,
    });

    const requireHere = createRequire(__filename);
    const requireNext = createRequire(requireHere.resolve('next/package.json'));
    const { parseHTML } = requireNext('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');

    const globals = {
      window,
      document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map<string, PropertyDescriptor | undefined>();
    for (const [name, value] of Object.entries(globals)) {
      previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    }

    try {
      const { createRoot } = await import('react-dom/client');
      const container = document.getElementById('root');
      if (!container) throw new Error('Missing root');

      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(createElement(KiloPassAwardingCreditsClient));
        });
        const button = Array.from(container.querySelectorAll('button')).find(candidate =>
          candidate.textContent?.includes('Try again')
        );
        if (!button) throw new Error('Try again button missing');

        await act(async () => {
          (button as HTMLButtonElement).click();
          await Promise.resolve();
        });
      } finally {
        await act(async () => root.unmount());
      }
    } finally {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }

    expect(refetch).toHaveBeenCalledTimes(1);
  });
});
