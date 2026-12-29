import { Suspense } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { SessionsPageContent } from './SessionsPageContent';

/** A slow backend must not hold the page; the client loads what the server did not. */
const SESSIONS_PAGE_PREFETCH_TIMEOUT_MS = 1500;

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'CancelledError';
}

function reportPrefetchError(error: unknown) {
  // Auth refusals are expected for signed-out requests; the client handles its
  // own sign-in redirect.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  if (isAbortError(error)) return;
  Sentry.captureException(error);
}

export default async function SessionsPage() {
  // Seed the personal sessions list so the page paints sessions on first render
  // instead of flashing loading. A failed or slow prefetch is non-fatal: the
  // client query still fetches and retries.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const deadlineAt = Date.now() + SESSIONS_PAGE_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext();
      if (Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const results = await Promise.allSettled([
        queryClient.query(
          trpc.cliSessionsV2.list.queryOptions({
            limit: 50,
            orderBy: 'updated_at',
            organizationId: null,
            createdOnPlatform: undefined,
            includeChildren: false,
            sharedOnly: false,
          })
        ),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') reportPrefetchError(result.reason);
      }
    })();
    void prefetch.catch(() => undefined);
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          resolve();
        }, SESSIONS_PAGE_PREFETCH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    if (!timedOut) reportPrefetchError(error);
  } finally {
    clearTimeout(timeout);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <Suspense
        fallback={<div className="flex h-screen items-center justify-center">Loading...</div>}
      >
        <SessionsPageContent />
      </Suspense>
    </HydrationBoundary>
  );
}
