import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const mockUseQuery = jest.fn();
const mockUseMutation = jest.fn();
const mockRouter = { replace: jest.fn() };

jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: (...args: unknown[]) => mockUseMutation(...args),
}));

jest.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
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
    const {
      KiloPassAwardingCreditsClient,
      getCheckoutReturnPollInterval,
      startPollTimeoutController,
    } = clientModule;
    mockRouter.replace.mockClear();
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

  async function withDom(run: (container: HTMLElement) => Promise<void>) {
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
      const container = document.getElementById('root');
      if (!container) throw new Error('Missing root');
      await run(container as HTMLElement);
    } finally {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  }

  it('keeps persistent live regions and announces completion without countdown re-announcements', async () => {
    jest.useFakeTimers();
    try {
      await withDom(async container => {
        const { KiloPassAwardingCreditsClient } = await loadClient();
        const { createRoot } = await import('react-dom/client');
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(createElement(KiloPassAwardingCreditsClient));
          });
          const statusRegion = container.querySelector('[role="status"][aria-live="polite"]');
          const alertRegion = container.querySelector('[role="alert"]');
          expect(statusRegion).not.toBeNull();
          expect(alertRegion).not.toBeNull();
          expect(statusRegion?.getAttribute('aria-atomic')).toBe('true');
          expect(alertRegion?.getAttribute('aria-atomic')).toBe('true');

          mockUseQuery.mockReturnValue({
            data: { creditsAwarded: true },
            isError: false,
            isFetching: false,
            refetch: jest.fn(),
          });
          await act(async () => {
            root.render(createElement(KiloPassAwardingCreditsClient));
          });

          expect(container.querySelector('[role="status"][aria-live="polite"]')).toBe(statusRegion);
          expect(container.querySelector('[role="alert"]')).toBe(alertRegion);
          expect(statusRegion?.textContent).toContain('Credits awarded');
          expect(statusRegion?.textContent).toContain('Redirecting to profile in 5 seconds');
          expect(alertRegion?.textContent).toBe('');

          await act(async () => {
            jest.advanceTimersByTime(1000);
          });
          expect(container.textContent).toContain('Redirecting to profile in 4 seconds');
          expect(statusRegion?.textContent).toContain('Redirecting to profile in 5 seconds');

          mockUseQuery.mockReturnValue({
            data: undefined,
            isError: true,
            isFetching: false,
            refetch: jest.fn(),
          });
          await act(async () => {
            root.render(createElement(KiloPassAwardingCreditsClient));
          });
          expect(container.querySelector('[role="status"][aria-live="polite"]')).toBe(statusRegion);
          expect(container.querySelector('[role="alert"]')).toBe(alertRegion);
          expect(alertRegion?.textContent).toContain('Something went wrong');
          expect(statusRegion?.textContent).toBe('');
        } finally {
          await act(async () => root.unmount());
        }
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('announces the timeout state through the persistent status region', async () => {
    jest.useFakeTimers();
    try {
      await withDom(async container => {
        const { KiloPassAwardingCreditsClient } = await loadClient();
        const { createRoot } = await import('react-dom/client');
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(createElement(KiloPassAwardingCreditsClient));
          });
          const statusRegion = container.querySelector('[role="status"][aria-live="polite"]');
          expect(statusRegion?.textContent).toBe('');

          await act(async () => {
            jest.advanceTimersByTime(90_000);
          });
          expect(container.querySelector('[role="status"][aria-live="polite"]')).toBe(statusRegion);
          expect(statusRegion?.textContent).toContain('Still processing');
          expect(container.textContent).toContain("We haven't finished awarding your credits yet");
        } finally {
          await act(async () => root.unmount());
        }
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('announces KiloClaw activation and recovery through the persistent live regions', async () => {
    jest.useFakeTimers();
    try {
      type ActivationResult = {
        outcome: 'activated' | 'not_requested' | 'failed';
        reason?: 'credits_not_settled';
      };
      await withDom(async container => {
        const { KiloPassAwardingCreditsClient } = await loadClient();
        const mutate = jest.fn();
        let mutationOptions: { onSuccess?: (result: ActivationResult) => void } = {};
        mockUseMutation.mockImplementation(
          (options: { onSuccess?: (result: ActivationResult) => void }) => {
            mutationOptions = options;
            return { mutate, isPending: false };
          }
        );
        const { createRoot } = await import('react-dom/client');
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(createElement(KiloPassAwardingCreditsClient));
          });
          const statusRegion = container.querySelector('[role="status"][aria-live="polite"]');
          const alertRegion = container.querySelector('[role="alert"]');

          mockUseQuery.mockReturnValue({
            data: { creditsAwarded: true, hostingIntent: 'auto' },
            isError: false,
            isFetching: false,
            refetch: jest.fn(),
          });
          await act(async () => {
            root.render(createElement(KiloPassAwardingCreditsClient));
          });
          expect(container.querySelector('[role="status"][aria-live="polite"]')).toBe(statusRegion);
          expect(statusRegion?.textContent).toContain('Setting up your hosting');

          await act(async () => {
            mutationOptions.onSuccess?.({ outcome: 'failed', reason: 'credits_not_settled' });
          });
          expect(container.querySelector('[role="alert"]')).toBe(alertRegion);
          expect(alertRegion?.textContent).toContain('Hosting credits are still processing');
          expect(statusRegion?.textContent).toBe('');

          const retryButton = Array.from(container.querySelectorAll('button')).find(candidate =>
            candidate.textContent?.includes('Retry credit-funded activation')
          );
          if (!retryButton) throw new Error('Retry activation button missing');
          await act(async () => {
            (retryButton as HTMLButtonElement).click();
          });
          expect(mutate).toHaveBeenCalledTimes(2);
          expect(alertRegion?.textContent).toBe('');
          expect(statusRegion?.textContent).toContain('Setting up your hosting');

          await act(async () => {
            mutationOptions.onSuccess?.({ outcome: 'activated' });
          });
          expect(container.querySelector('[role="status"][aria-live="polite"]')).toBe(statusRegion);
          expect(statusRegion?.textContent).toContain('Hosting activated');
          expect(statusRegion?.textContent).toContain('Redirecting in 5 seconds');

          await act(async () => {
            jest.advanceTimersByTime(1000);
          });
          expect(container.textContent).toContain('Redirecting in 4 seconds');
          expect(statusRegion?.textContent).toContain('Redirecting in 5 seconds');
        } finally {
          await act(async () => root.unmount());
        }
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('redirects to profile once the countdown finishes for standard checkouts', async () => {
    jest.useFakeTimers();
    try {
      await withDom(async container => {
        const { KiloPassAwardingCreditsClient } = await loadClient();
        mockUseQuery.mockReturnValue({
          data: { creditsAwarded: true },
          isError: false,
          isFetching: false,
          refetch: jest.fn(),
        });
        const { createRoot } = await import('react-dom/client');
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(createElement(KiloPassAwardingCreditsClient));
          });
          await act(async () => {
            jest.advanceTimersByTime(4999);
          });
          expect(mockRouter.replace).not.toHaveBeenCalled();
          await act(async () => {
            jest.advanceTimersByTime(1);
          });
          expect(mockRouter.replace).toHaveBeenCalledTimes(1);
          expect(mockRouter.replace).toHaveBeenCalledWith('/profile');
        } finally {
          await act(async () => root.unmount());
        }
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('waits for hosting activation before redirecting to claw after the countdown', async () => {
    jest.useFakeTimers();
    try {
      type ActivationResult = {
        outcome: 'activated' | 'not_requested' | 'failed';
        reason?: 'credits_not_settled';
      };
      await withDom(async container => {
        const { KiloPassAwardingCreditsClient } = await loadClient();
        let mutationOptions: { onSuccess?: (result: ActivationResult) => void } = {};
        mockUseMutation.mockImplementation(
          (options: { onSuccess?: (result: ActivationResult) => void }) => {
            mutationOptions = options;
            return { mutate: jest.fn(), isPending: false };
          }
        );
        mockUseQuery.mockReturnValue({
          data: { creditsAwarded: true, hostingIntent: 'auto' },
          isError: false,
          isFetching: false,
          refetch: jest.fn(),
        });
        const { createRoot } = await import('react-dom/client');
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(createElement(KiloPassAwardingCreditsClient));
          });
          await act(async () => {
            jest.advanceTimersByTime(10_000);
          });
          expect(mockRouter.replace).not.toHaveBeenCalled();

          await act(async () => {
            mutationOptions.onSuccess?.({ outcome: 'failed', reason: 'credits_not_settled' });
          });
          await act(async () => {
            jest.advanceTimersByTime(10_000);
          });
          expect(mockRouter.replace).not.toHaveBeenCalled();

          await act(async () => {
            mutationOptions.onSuccess?.({ outcome: 'activated' });
          });
          await act(async () => {
            jest.advanceTimersByTime(4999);
          });
          expect(mockRouter.replace).not.toHaveBeenCalled();
          await act(async () => {
            jest.advanceTimersByTime(1);
          });
          expect(mockRouter.replace).toHaveBeenCalledTimes(1);
          expect(mockRouter.replace).toHaveBeenCalledWith('/claw');
        } finally {
          await act(async () => root.unmount());
        }
      });
    } finally {
      jest.useRealTimers();
    }
  });
});
