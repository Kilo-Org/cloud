import * as Sentry from '@sentry/nextjs';
import { isCancelledError, type QueryClient } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';

/** A slow backend must not hold the page; the client loads what the server did not. */
export const DEFAULT_SERVER_PREFETCH_TIMEOUT_MS = 1500;

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { name?: unknown; message?: unknown };
  return (
    candidate.name === 'AbortError' ||
    candidate.name === 'CancelledError' ||
    candidate.message === 'CancelledError'
  );
}

export function reportServerPrefetchError(error: unknown) {
  // Timeout cancellations are expected; only genuine prefetch failures are useful.
  if (isCancelledError(error) || isAbortError(error)) return;
  // Auth refusals are expected for signed-out requests; the client handles its
  // own sign-in redirect. TIMEOUT is an expected bounded-read refusal.
  if (
    error instanceof TRPCError &&
    (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN' || error.code === 'TIMEOUT')
  ) {
    return;
  }
  Sentry.captureException(error);
}

export interface ServerPrefetchControl {
  isTimedOut: () => boolean;
  deadlineAt: number;
}

export interface RunBoundedServerPrefetchOptions {
  queryClient: QueryClient;
  prefetch: (control: ServerPrefetchControl) => Promise<void>;
  timeoutMs?: number;
  cancelOnTimeout?: boolean;
  reportErrorsAfterTimeout?: boolean;
  reportError?: (error: unknown) => void;
}

export async function runBoundedServerPrefetch({
  queryClient,
  prefetch: runPrefetch,
  timeoutMs = DEFAULT_SERVER_PREFETCH_TIMEOUT_MS,
  cancelOnTimeout = true,
  reportErrorsAfterTimeout = false,
  reportError = reportServerPrefetchError,
}: RunBoundedServerPrefetchOptions): Promise<void> {
  const deadlineAt = Date.now() + timeoutMs;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const prefetch = runPrefetch({ isTimedOut: () => timedOut, deadlineAt });
    // Once the race settles on timeout, a late rejection from this promise must
    // not surface as an unhandled rejection.
    void prefetch.catch(error => {
      if (timedOut && reportErrorsAfterTimeout) reportError(error);
    });
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
      }),
    ]);
    if (timedOut && cancelOnTimeout) {
      // Abort in-flight prefetches so they do not duplicate the client's refetches.
      await queryClient.cancelQueries();
    }
  } catch (error) {
    if (!timedOut || reportErrorsAfterTimeout) reportError(error);
  } finally {
    clearTimeout(timeout);
  }
}
