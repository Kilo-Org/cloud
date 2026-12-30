import { Suspense } from 'react';
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { PageLayout } from '@/components/PageLayout';
import { Skeleton } from '@/components/ui/skeleton';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { reportServerPrefetchError, runBoundedServerPrefetch } from '@/lib/trpc/server-prefetch';
import { rootRouter } from '@/routers/root-router';
import { PersonalBYOKPageClient } from './PersonalBYOKPageClient';

type ResolvedAuth = Awaited<ReturnType<typeof getServerComponentUserOrRedirect>>['auth'];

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
  await runBoundedServerPrefetch({
    queryClient,
    prefetch: async ({ isTimedOut, deadlineAt }) => {
      const ctx = await createTRPCContext({ resolvedAuth: auth });
      if (isTimedOut() || Date.now() >= deadlineAt) return;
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
        if (result.status === 'rejected') reportServerPrefetchError(result.reason);
      }
    },
  });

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
