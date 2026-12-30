import { CancelledError, QueryClient } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';

const mockCaptureException = jest.fn();

jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

import {
  DEFAULT_SERVER_PREFETCH_TIMEOUT_MS,
  reportServerPrefetchError,
  runBoundedServerPrefetch,
} from './server-prefetch';

describe('server-prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reports unexpected errors to Sentry and suppresses UNAUTHORIZED, FORBIDDEN, cancelled, and aborted errors', () => {
    const boom = new Error('backend unavailable');
    reportServerPrefetchError(boom);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(boom);

    mockCaptureException.mockClear();
    reportServerPrefetchError(new TRPCError({ code: 'UNAUTHORIZED' }));
    reportServerPrefetchError(new TRPCError({ code: 'FORBIDDEN' }));
    reportServerPrefetchError(new CancelledError());
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    reportServerPrefetchError(abortError);
    expect(mockCaptureException).not.toHaveBeenCalled();

    const serviceUnavailable = new TRPCError({ code: 'SERVICE_UNAVAILABLE' });
    reportServerPrefetchError(serviceUnavailable);
    expect(mockCaptureException).toHaveBeenCalledWith(serviceUnavailable);
  });

  it('reports prefetch failures without throwing to the page', async () => {
    const queryClient = new QueryClient();
    const error = new Error('context unavailable');

    await expect(
      runBoundedServerPrefetch({
        queryClient,
        prefetch: async () => {
          throw error;
        },
      })
    ).resolves.toBeUndefined();

    expect(mockCaptureException).toHaveBeenCalledWith(error);
    queryClient.clear();
  });

  it('does not report UNAUTHORIZED or FORBIDDEN refusals thrown during prefetch', async () => {
    const queryClient = new QueryClient();

    for (const code of ['UNAUTHORIZED', 'FORBIDDEN'] as const) {
      await runBoundedServerPrefetch({
        queryClient,
        prefetch: async () => {
          throw new TRPCError({ code });
        },
      });
    }

    expect(mockCaptureException).not.toHaveBeenCalled();
    queryClient.clear();
  });

  it('cancels in-flight queries and marks control.isTimedOut() when the deadline elapses while keeping resolved queries', async () => {
    jest.useFakeTimers();
    const queryClient = new QueryClient();
    try {
      let signalAborted = false;
      let observedTimedOut = false;

      const run = runBoundedServerPrefetch({
        queryClient,
        prefetch: async control => {
          await Promise.all([
            queryClient.prefetchQuery({
              queryKey: ['fast'],
              queryFn: () => Promise.resolve('cached'),
            }),
            queryClient.prefetchQuery({
              queryKey: ['slow'],
              queryFn: ({ signal }: { signal: AbortSignal }) => {
                const { promise, reject } = Promise.withResolvers<unknown>();
                signal.addEventListener('abort', () => {
                  signalAborted = true;
                  observedTimedOut = control.isTimedOut();
                  reject(new Error('aborted'));
                });
                return promise;
              },
            }),
          ]);
        },
      });

      await jest.advanceTimersByTimeAsync(0);
      expect(signalAborted).toBe(false);

      await jest.advanceTimersByTimeAsync(DEFAULT_SERVER_PREFETCH_TIMEOUT_MS);
      await run;

      expect(signalAborted).toBe(true);
      expect(observedTimedOut).toBe(true);
      expect(queryClient.getQueryData(['fast'])).toBe('cached');
      expect(queryClient.getQueryData(['slow'])).toBeUndefined();
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      queryClient.clear();
      jest.useRealTimers();
    }
  });

  it('swallows late rejections after timeout by default and reports them only when reportErrorsAfterTimeout is set', async () => {
    jest.useFakeTimers();
    const queryClient = new QueryClient();
    try {
      const defaultDeferred = Promise.withResolvers<void>();
      const runDefault = runBoundedServerPrefetch({
        queryClient,
        timeoutMs: 200,
        prefetch: () => defaultDeferred.promise,
      });
      await jest.advanceTimersByTimeAsync(200);
      await runDefault;
      defaultDeferred.reject(new Error('late default error'));
      await jest.advanceTimersByTimeAsync(0);
      expect(mockCaptureException).not.toHaveBeenCalled();

      const reportedDeferred = Promise.withResolvers<void>();
      const lateErr = new Error('late reported error');
      const runReported = runBoundedServerPrefetch({
        queryClient,
        timeoutMs: 200,
        reportErrorsAfterTimeout: true,
        prefetch: () => reportedDeferred.promise,
      });
      await jest.advanceTimersByTimeAsync(200);
      await runReported;
      reportedDeferred.reject(lateErr);
      await jest.advanceTimersByTimeAsync(0);
      expect(mockCaptureException).toHaveBeenCalledWith(lateErr);
    } finally {
      queryClient.clear();
      jest.useRealTimers();
    }
  });

  it('leaves in-flight queries running after timeout when cancelOnTimeout is false', async () => {
    jest.useFakeTimers();
    const queryClient = new QueryClient();
    try {
      let signalAborted = false;
      const pending = Promise.withResolvers<string>();

      const run = runBoundedServerPrefetch({
        queryClient,
        timeoutMs: 200,
        cancelOnTimeout: false,
        prefetch: async () => {
          await queryClient.prefetchQuery({
            queryKey: ['uncancelled'],
            queryFn: ({ signal }: { signal: AbortSignal }) => {
              signal.addEventListener('abort', () => {
                signalAborted = true;
              });
              return pending.promise;
            },
          });
        },
      });

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(200);
      await run;

      expect(signalAborted).toBe(false);
      pending.resolve('late');
      await jest.advanceTimersByTimeAsync(0);
    } finally {
      queryClient.clear();
      jest.useRealTimers();
    }
  });
});
