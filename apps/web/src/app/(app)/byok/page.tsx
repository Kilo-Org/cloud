import { Suspense } from 'react';
import * as Sentry from '@sentry/nextjs';
import { dehydrate, HydrationBoundary, isCancelledError, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { PageLayout } from '@/components/PageLayout';
import { Skeleton } from '@/components/ui/skeleton';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { rootRouter } from '@/routers/root-router';
import { PersonalBYOKPageClient } from './PersonalBYOKPageClient';

/** A slow backend must not hold the page; the client loads what the server did not. */
const BYOK_PAGE_PREFETCH_TIMEOUT_MS = 1500;

type ResolvedAuth = Awaited<ReturnType<typeof getServerComponentUserOrRedirect>>['auth'];

function reportPrefetchError(error: unknown) {
  // Cancellation is expected when the prefetch deadline aborts in-flight queries.
  if (isCancelledError(error)) {
    return;
  }
  // Auth refusals are expected for signed-out requests; the client handles its
  // own sign-in redirect.
  if (error instanceof TRPCError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
    return;
  }
  Sentry.captureException(error);
}

function PersonalBYOKPageLoading() {
  return (
    <PageLayout title="Bring Your Own Key">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6" aria-busy="true">
        <span role="status" className="sr-only">
          Loading Bring Your Own Key…
        </span>
        <div className="space-y-2" aria-hidden="true">
          <Skeleton className="h-8 w-64 max-w-full" />
          <Skeleton className="h-4 w-full max-w-prose" />
          <Skeleton className="h-4 w-2/3" />
        </div>
        <div className="bg-card border-border rounded-xl border p-6" aria-hidden="true">
          <Skeleton className="mb-4 h-5 w-40" />
          <div className="space-y-3">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        </div>
        <div className="bg-card border-border rounded-xl border p-6" aria-hidden="true">
          <Skeleton className="mb-4 h-5 w-48" />
          <Skeleton className="h-16 w-full" />
        </div>
      </div>
    </PageLayout>
  );
}

async function PersonalBYOKPageContent({ auth }: { auth: ResolvedAuth }) {
  // Seed the keys, connections, and fallback queries so the loaded page paints
  // on first render instead of flashing loading skeletons. A failed or slow
  // prefetch is non-fatal: the client queries still fetch and retry.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const deadlineAt = Date.now() + BYOK_PAGE_PREFETCH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let reported = false;
  const reportOnce = (error: unknown) => {
    if (reported) return;
    reported = true;
    reportPrefetchError(error);
  };
  try {
    const prefetch = (async () => {
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (timedOut || Date.now() >= deadlineAt) return;
      const trpc = createTRPCOptionsProxy({ router: rootRouter, ctx, queryClient });
      const personalInput = {};
      const scopedInput = { organizationId: undefined };
      const results = await Promise.allSettled([
        queryClient.query(
          trpc.byok.list.queryOptions(personalInput, { trpc: { abortOnUnmount: true } })
        ),
        queryClient.query(
          trpc.openAiChatGpt.status.queryOptions(personalInput, {
            trpc: { abortOnUnmount: true },
          })
        ),
        queryClient.query(
          trpc.claudeBilling.status.queryOptions(scopedInput, {
            trpc: { abortOnUnmount: true },
          })
        ),
        queryClient.query(
          trpc.byok.getKiloCreditsFallback.queryOptions(scopedInput, {
            trpc: { abortOnUnmount: true },
          })
        ),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') reportPrefetchError(result.reason);
      }
    })();
    // A late context failure after the deadline must not become an unhandled rejection.
    prefetch.catch(error => {
      if (!timedOut) reportOnce(error);
    });
    await Promise.race([
      prefetch,
      new Promise<void>(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          resolve();
        }, BYOK_PAGE_PREFETCH_TIMEOUT_MS);
      }),
    ]);
    if (timedOut) {
      await queryClient.cancelQueries();
    }
  } catch (error) {
    reportOnce(error);
  } finally {
    clearTimeout(timeout);
  }

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <Suspense>
        <PersonalBYOKPageClient />
      </Suspense>
    </HydrationBoundary>
  );
}

export default async function PersonalBYOKPage() {
  const { auth } = await getServerComponentUserOrRedirect();

  return (
    <Suspense fallback={<PersonalBYOKPageLoading />}>
      <PersonalBYOKPageContent auth={auth} />
    </Suspense>
  );
}
